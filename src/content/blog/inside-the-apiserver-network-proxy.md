---
title: "Inside the API server network proxy"
description: "How the API server network proxy (Konnectivity) carries kube-apiserver's connections to nodes on another network: the egress selector, the packet protocol, agent authentication, routing strategies, running several servers, and what to check when kubectl logs stops working."
pubDate: 2026-12-24T07:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 5
---

A hosted control plane that cannot open a connection into its nodes' network breaks in a specific way. Pods run and `kubectl get` works. `kubectl logs` and `kubectl exec` fail, every admission webhook served from a pod times out, and `kubectl top` returns an error because the metrics API is an aggregated API. All of those are connections `kube-apiserver` opens toward the cluster, and none of them has a route.

The API server network proxy, also called Konnectivity, carries those connections over a tunnel the nodes open outward. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) places it among the other components a builder adds to upstream Kubernetes. This post opens it up, for three readers:

- **Platform teams** whose control plane and nodes sit on different networks, or will once the cluster spans clouds.
- **Neoclouds** hosting customers' control planes outside the customers' networks.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, where a tunnel like this one sits under every `kubectl logs` a customer runs.

Everything below was read from `apiserver-network-proxy` `v0.37.3`, `konnectivity-client` `v0.37.1` and `k8s.io/apiserver` `v0.38.0`.

## Where it came from

[KEP-1281](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/1281-network-proxy) describes the layout as cloud providers running "their API server (control network) and the cluster nodes (cluster network) on isolated networks". Kubernetes used to handle it inside `kube-apiserver` with SSH tunnels, which per the KEP "only functioned on GCE", were deprecated in 1.9 and were removed in 1.22. The replacement moved the tunnel out of `kube-apiserver` into [`kubernetes-sigs/apiserver-network-proxy`](https://github.com/kubernetes-sigs/apiserver-network-proxy), beta since v1.18. The KEP is owned by SIG API Machinery with SIG Cloud Provider participating, and the repo is a SIG Cloud Provider subproject.

There is one implementation for every cloud. Nothing in it calls a cloud API.

## Three parts

The proxy is a client library, a server and an agent. The server and the agent sit on opposite sides of the network boundary, and only the agent opens a connection across it.

![Diagram of the API server network proxy. The Konnectivity agent in the node network dials the Konnectivity server in the control plane network and keeps the connection open. kube-apiserver sends each connection for the cluster to the server, the server forwards it down the agent's connection, and the agent dials the kubelet, pod or Service.](./images/apiserver-network-proxy.svg)

*No connection is opened from the control plane network into the node network.*

- **`konnectivity-client`** is a Go library compiled into `kube-apiserver` (`k8s.io/apiserver` `v0.38.0` requires `v0.37.1`). It replaces the plain TCP dial.
- **`proxy-server`** (the Konnectivity server) runs in the control plane network, next to `kube-apiserver`.
- **`proxy-agent`** (the Konnectivity agent) runs in the node network, as pods.

The agent dials the server and holds a gRPC stream open. Every later connection from `kube-apiserver` to a kubelet, pod or Service rides inside one of those streams. The firewall rule this needs is one direction only: node network to the server's agent port.

The server listens on four ports. The defaults and the values in the [upstream setup task](https://kubernetes.io/docs/tasks/extend-kubernetes/setup-konnectivity/) differ, so check which a given install uses:

- **`--server-port`**, for `kube-apiserver`. Default 8090. The setup task sets it to 0 and uses a Unix socket.
- **`--agent-port`**, for agents. Default 8091, 8132 in the setup task.
- **`--health-port`**, serving `/healthz`, `/readyz` and `/metrics`. Default 8092, 8134 in the setup task.
- **`--admin-port`**, for profiling. Default 8095, 8133 in the setup task.

## Telling `kube-apiserver` to use it

`kube-apiserver` takes one flag, `--egress-selector-config-file`, pointing at an `EgressSelectorConfiguration`. It sorts every outbound connection into one of three egress selections:

- **`cluster`**: connections to kubelets (logs, exec, attach, port-forward), the node, pod and Service proxy subresources, webhooks that reference a Service, and aggregated API servers.
- **`controlplane`**: connections that stay in the control plane's network, such as a webhook addressed by URL.
- **`etcd`**: connections to etcd.

Each selection is set to `Direct`, `GRPC` or `HTTPConnect`. With no file, everything is dialed directly. The setup task sends only `cluster` through the proxy, over a Unix socket shared with the server's static Pod:

```yaml
apiVersion: apiserver.k8s.io/v1beta1
kind: EgressSelectorConfiguration
egressSelections:
- name: cluster
  connection:
    proxyProtocol: GRPC
    transport:
      uds:
        udsName: /etc/kubernetes/konnectivity-server/konnectivity-server.socket
```

A server on another host is reached over TCP with mutual TLS. The fields are in `k8s.io/apiserver/pkg/apis/apiserver/v1beta1`:

```yaml
egressSelections:
- name: cluster
  connection:
    proxyProtocol: HTTPConnect
    transport:
      tcp:
        url: https://konnectivity-server.example.internal:8090
        tlsConfig:
          caBundle: /etc/kubernetes/pki/konnectivity/ca.crt
          clientCert: /etc/kubernetes/pki/konnectivity/client.crt
          clientKey: /etc/kubernetes/pki/konnectivity/client.key
```

The server's `--mode` (`grpc` or `http-connect`) has to match `proxyProtocol`. With a Unix socket, access to the proxy is whoever can open the socket file. With TCP it is whoever holds a client certificate signed by the server's `--server-ca-cert`.

## One connection, packet by packet

In `grpc` mode both hops speak the same message type. `kube-apiserver` opens a `ProxyService.Proxy` stream to the server, the agent opens an `AgentService.Connect` stream to the server, and both carry `Packet`:

```protobuf
enum PacketType {
  DIAL_REQ = 0;
  DIAL_RSP = 1;
  CLOSE_REQ = 2;
  CLOSE_RSP = 3;
  DATA = 4;
  DIAL_CLS = 5;
  DRAIN = 6;
}

message DialRequest {
    // tcp or udp?
    string protocol = 1;
    // node:port
    string address = 2;
    // random id for client, maybe should be longer
    int64 random = 3;
}

message DialResponse {
    string error = 1;
    // connectID indicates the identifier of the connection
    int64 connectID = 2;
    // random copied from DialRequest
    int64 random = 3;
}
```

![Sequence diagram of one proxied connection. kube-apiserver sends DIAL_REQ with an address to the proxy server. The server picks an agent and forwards DIAL_REQ. The agent opens a TCP connection to the kubelet and answers DIAL_RSP with a connectID. DATA packets tagged with that connectID carry bytes in both directions. CLOSE_REQ and CLOSE_RSP end the connection.](./images/anp-packet-sequence.svg)

*`kubectl logs` for a pod on the node at 10.0.1.7, as packets.*

1. `kube-apiserver` sends `DIAL_REQ` with the address it wants and a `random` number it picked.
2. The server picks an agent (the next section covers how) and forwards the `DIAL_REQ` down that agent's stream.
3. The agent opens an ordinary TCP connection to the address and answers `DIAL_RSP` with a `connectID`. The `random` comes back with it, which is how `kube-apiserver` matches the answer to its request.
4. From then on each side sends `DATA` packets tagged with the `connectID`, and the agent copies the bytes to and from its TCP connection.
5. `CLOSE_REQ` and `CLOSE_RSP` tear it down.

Three things follow from that shape:

- **TLS is end to end.** The tunnel carries bytes. `kube-apiserver` still does its TLS handshake with the kubelet inside it, with the same certificates as on a direct connection. The server and the agent see ciphertext.
- **Many connections share one stream.** The `connectID` is the multiplexing key. One agent with one stream to a server carries every connection that server sends it.
- **The agent dials, so the agent's network view is what counts.** The address in `DIAL_REQ` has to be reachable from the agent's pod. `kube-apiserver` never needs a route to it.

`DRAIN` is the agent telling the server it is about to stop. The comment in the proto reads "A Server should prefer non-draining agents for new dials."

## Picking an agent

The server keeps a list of connected agents, which the code calls backends. `--proxy-strategies` decides which one gets a `DIAL_REQ`:

- **`default`**: per the source, "randomly pick a backend from the current healthy backends". Any agent may be asked to dial any address.
- **`destHost`**: pick the agent that registered the request's host as one of its own. An agent declares what it serves with `--agent-identifiers`, a URL-encoded list such as `host=node1.example.com&ipv4=10.0.1.7`.
- **`defaultRoute`**: send only to agents that registered `default-route=true`.

The flag takes a list and the server tries each strategy in order, so `destHost,default` means "the agent on that node if there is one, any agent otherwise".

`default` assumes every agent can reach every node and pod address. On a flat node network that holds, and it is why the setup task notes that not every node needs an agent. Where node pools sit on separate networks it does not hold, and identifiers are how the server learns which agent can reach what.

When no agent qualifies, the dial fails with `No agent available`. That string is the first thing to search for in the server's log.

## How an agent proves who it is

The agent port is reachable from every node, so the server has to authenticate what connects to it. There are two ways, and the setup task uses the second.

**Client certificates.** The server validates the agent's certificate against `--cluster-ca-cert`.

**A service account token.** The agent's pod mounts a projected token for a dedicated audience:

```yaml
volumes:
- name: konnectivity-agent-token
  projected:
    sources:
    - serviceAccountToken:
        path: konnectivity-agent-token
        audience: system:konnectivity-server
```

The agent sends it with `--service-account-token-path`. The server checks it with a `TokenReview` against the API (which is why the server gets a `--kubeconfig`) and compares the result to three flags:

```text
--agent-namespace=kube-system
--agent-service-account=konnectivity-agent
--authentication-audience=system:konnectivity-server
```

The audience matters. A token minted for `system:konnectivity-server` is not valid against the API server itself, so a leaked agent token is not an API credential.

In the other direction the agent validates the server's certificate (`--cluster-cert` and `--cluster-key` on the server) against its `--ca-cert`.

## Running more than one server

A control plane with three `kube-apiserver` instances runs three proxy servers, one beside each. A connection arriving at server `b` can only use an agent connected to server `b`. So every agent has to hold a stream to every server.

![Diagram of a three-node control plane. Each node runs kube-apiserver and a proxy server joined by a Unix socket, and each server has its own server ID. A load balancer fronts the agent port. Two agents in the node network each dial the load balancer until they hold one stream per server ID.](./images/anp-ha.svg)

*Agents know one address. The server count tells them when to stop dialing it.*

The agents are given one address, usually a load balancer in front of the agent port. Each server is started with `--server-count=3` and reports that number, with its own `serverID`, to every agent that connects. The agent keeps dialing the same address. A connection that lands on a server it already has is dropped as a duplicate, and it stops once it holds as many distinct servers as the count.

Two refinements exist for control planes that change size:

- **`--sync-forever`** on the agent keeps it dialing, so it picks up a server added later.
- **Leases.** `--enable-lease-controller` on the server publishes a Lease per server in `kube-system`, labeled `k8s-app=konnectivity-server`. `--count-server-leases` on the agent counts those instead of trusting the number the servers send.

A server with zero agents is not ready. Its `/readyz` returns 500 with the text "no connection to any proxy agent".

## Running it

The setup task runs the server as a static Pod on each control plane node, on the host network, sharing a `hostPath` directory with `kube-apiserver` for the socket:

```yaml
command: ["/proxy-server"]
args: [
  "--uds-name=/etc/kubernetes/konnectivity-server/konnectivity-server.socket",
  "--delete-existing-uds-file",
  "--cluster-cert=/etc/kubernetes/pki/apiserver.crt",
  "--cluster-key=/etc/kubernetes/pki/apiserver.key",
  "--mode=grpc",
  "--server-port=0",
  "--agent-port=8132",
  "--admin-port=8133",
  "--health-port=8134",
  "--agent-namespace=kube-system",
  "--agent-service-account=konnectivity-agent",
  "--kubeconfig=/etc/kubernetes/konnectivity-server.conf",
  "--authentication-audience=system:konnectivity-server"
]
```

The agents are a DaemonSet in `kube-system`:

```yaml
command: ["/proxy-agent"]
args: [
  "--ca-cert=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  "--proxy-server-host=<address of the agent port>",
  "--proxy-server-port=8132",
  "--admin-server-port=8133",
  "--health-server-port=8134",
  "--service-account-token-path=/var/run/secrets/tokens/konnectivity-agent-token"
]
```

The images are published under `registry.k8s.io/kas-network-proxy`. Since `0.28.0` the project's minor version follows Kubernetes: `0.37.x` goes with v1.37.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# Is any agent connected? 500 means none.
curl -s http://127.0.0.1:8134/readyz

# How many agents does this server hold, and are dials failing?
curl -s http://127.0.0.1:8134/metrics | grep -E 'ready_backend_connections|dial_failure_count|pending_backend_dials'

# What does kube-apiserver see?
kubectl get --raw /metrics | grep apiserver_egress_dialer_dial_failure_count
```

- **`kubectl logs` fails, `kubectl get` works.** That split is the signature. `get` is served from etcd. `logs` needs the `cluster` egress.
- **`No agent available` in the server log.** No agent is connected to this server, or none matches under `destHost`. With three servers and `--server-count` left at 1, each agent stops after its first connection, so each server holds only some of the agents.
- **Agents cannot connect.** Check the path from a node to the agent port first, then the token. The server logs `Client authentication failed` with the agent's ID when the token does not pass.
- **A new webhook blocks the cluster.** A webhook served from a pod is reached through the tunnel. If it matches pods in `kube-system` with `failurePolicy: Fail` and the agents are down, the API server cannot call it, so the agents' replacement pods are rejected and the tunnel stays down. Exclude `kube-system` from such webhooks, or at least the agent's pods.
- **Some nodes work and others do not.** Under `default` the server picks a random agent. An agent that cannot reach part of the node network fails a share of the dials.

The metric names carry a prefix per binary: `konnectivity_network_proxy_server_` on the server (`ready_backend_connections`, `dial_failure_count`, `pending_backend_dials`, `established_connections`) and `konnectivity_network_proxy_agent_` on the agent (`open_server_connections`, `known_server_count`, `endpoint_dial_failure_total`).

## What it does not carry

The tunnel carries one thing: connections that `kube-apiserver` opens toward the cluster. The rest of the cluster's networking stays where it was:

- **Node to control plane traffic.** The kubelet, `kube-proxy` and every pod still reach `kube-apiserver` directly. The API endpoint has to be reachable from the node network with or without the proxy.
- **Pod to pod traffic.** That is the CNI plugin's job, which [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers.
- **Anything a cloud API does.** The proxy creates no load balancer and no firewall rule. The address agents dial and the rule that lets them reach it are set up by whoever builds the cluster.

## Where each reader goes next

The proxy is the same pair of binaries on every cloud, so there is no provider to choose or write. What differs per reader is where the control plane sits relative to the nodes.

- **Platform teams.** A `kubeadm` cluster whose control plane nodes share a network with its workers does not need this. Add it when the control plane moves to a network the nodes can reach but that cannot reach the nodes.
- **Neoclouds.** A hosted control plane outside the customer's network needs it from the first cluster. Plan the agent address, `--server-count` and the agent's token audience together, and exclude the agents from customer webhooks.
- **Hyperscaler engineers.** AKS [lists](https://learn.microsoft.com/en-us/azure/aks/core-aks-concepts) `konnectivity-agent` among the pods in `kube-system`. A `kubectl logs` failure with healthy pods on such a cluster starts with the agents, then the server's `ready_backend_connections`.

The other component SIG Cloud Provider sponsors for these clusters is covered in [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/). [The overview post](/blog/upstream-kubernetes-on-a-cloud/) lists all eight. If the proxy behaves differently from what is described here, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
