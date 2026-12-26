---
title: "Inside the API server network proxy"
description: "How the API server network proxy (Konnectivity) carries kube-apiserver's connections to nodes on another network: the egress selector, the packet protocol, the address an agent is asked to dial, agent authentication, several servers behind a load balancer, and which hop to check when kubectl logs stops working."
pubDate: 2026-12-24T07:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 5
---

A hosted control plane that cannot open a connection into its nodes' network breaks in a specific way. Pods run and `kubectl get` works. `kubectl logs` and `kubectl exec` fail, every admission webhook served from a pod times out, and `kubectl top` returns an error because the metrics API is an aggregated API. All of those are connections `kube-apiserver` opens toward the cluster, and none of them has a route.

The API server network proxy, also called Konnectivity, carries those connections over a tunnel the nodes open outward. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) shows where it sits among the components a builder adds to upstream Kubernetes. This post follows one connection through it, for three readers:

- **Platform teams** whose control plane and nodes sit on different networks, or will once the cluster spans clouds.
- **Neoclouds** hosting customers' control planes outside the customers' networks.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, where a tunnel like this one sits under every `kubectl logs` a customer runs.

Everything below was read from `apiserver-network-proxy` `v0.37.3`, `konnectivity-client` `v0.37.1`, `k8s.io/apiserver` `v0.38.0`, `k8s.io/kube-aggregator` `v0.38.0` and Kubernetes `v1.38.0`. The timings and counts are upstream's: the proxy's repo ships measured fault scenarios at that tag, in [`examples/kubernetes-troubleshooting`](https://github.com/kubernetes-sigs/apiserver-network-proxy/tree/v0.37.3/examples/kubernetes-troubleshooting).

## Where it came from

[KEP-1281](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/1281-network-proxy) describes the layout as cloud providers running "their API server (control network) and the cluster nodes (cluster network) on isolated networks". Kubernetes used to handle it inside `kube-apiserver` with SSH tunnels, which per the KEP "only functioned on GCE", were deprecated in v1.9 and were removed in v1.22. The replacement moved the tunnel out of `kube-apiserver` into [`kubernetes-sigs/apiserver-network-proxy`](https://github.com/kubernetes-sigs/apiserver-network-proxy), beta since v1.18. The KEP is owned by SIG API Machinery with SIG Cloud Provider participating, and the repo is a SIG Cloud Provider subproject.

There is one implementation for every cloud. Nothing in it calls a cloud API.

## Three parts

The proxy is a client library, a server and an agent. The server and the agent sit on opposite sides of the network boundary, and only the agent opens a connection across it.

![Diagram of the API server network proxy. The Konnectivity agent in the node network dials the Konnectivity server in the control plane network and keeps the connection open. kube-apiserver sends each connection for the cluster to the server, the server forwards it down the agent's connection, and the agent dials the kubelet, pod or Service.](./images/apiserver-network-proxy.svg)

*No connection is opened from the control plane network into the node network.*

- **`konnectivity-client`** is a Go library compiled into `kube-apiserver` (`k8s.io/apiserver` `v0.38.0` requires `v0.37.1`). It replaces the plain TCP dial when `kube-apiserver` speaks gRPC to the server.
- **`proxy-server`** (the Konnectivity server) runs in the control plane network, next to `kube-apiserver`.
- **`proxy-agent`** (the Konnectivity agent) runs in the node network, as pods.

The agent holds a gRPC stream to the server open, and every proxied connection rides inside one. The firewall rule this needs is one direction only: node network to the server's agent port.

The server has up to four listeners, and the [upstream setup task](https://kubernetes.io/docs/tasks/extend-kubernetes/setup-konnectivity/) changes every default:

- **`--server-port`**, for `kube-apiserver`. Default 8090. The setup task sets it to 0 and listens on a Unix socket (`--uds-name`) instead.
- **`--agent-port`**, for agents. Default 8091, 8132 in the setup task.
- **`--health-port`**, serving `/healthz`, `/readyz` and `/metrics`. Default 8092, 8134 in the setup task.
- **`--admin-port`**, for pprof when `--enable-profiling` is set. Default 8095, 8133 in the setup task. It binds `127.0.0.1` by default. The other three bind every interface.

## Telling `kube-apiserver` to use it

`kube-apiserver` takes one flag, `--egress-selector-config-file`, pointing at an `EgressSelectorConfiguration`. It sorts every outbound connection into one of three egress selections:

- **`cluster`**: connections to kubelets (logs, exec, attach, port-forward), the node, pod and Service proxy subresources, webhooks that reference a Service, and aggregated API servers.
- **`controlplane`**: connections that stay in the control plane's network, such as a webhook addressed by URL.
- **`etcd`**: connections to etcd.

Each selection is set to `Direct`, `GRPC` or `HTTPConnect`. With no file, or for a selection the file leaves out, the connection is dialed directly. The setup task sends only `cluster` through the proxy, over a Unix socket shared with the server's static pod:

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

`GRPC` is accepted only over a Unix socket. Validation rejects any other transport with `UDS must be set with GRPC`. A server on another host than `kube-apiserver` therefore means `HTTPConnect` over TCP with mutual TLS. The same selection with that transport, from the fields in `k8s.io/apiserver/pkg/apis/apiserver/v1beta1`:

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

With `HTTPConnect`, `kube-apiserver` does not use `konnectivity-client`. It opens a connection to the server and writes an HTTP `CONNECT` for the address. The server's `--mode` (`grpc` or `http-connect`) has to match `proxyProtocol`.

Who can use the server depends on the transport:

- **Unix socket.** Access to the proxy is whoever can open the socket file. The server creates it under umask `0007`, which closes it to every user outside the server's user and group.
- **TCP.** Access is whoever holds a client certificate signed by the server's `--server-ca-cert`, which the server will not start without. `kube-apiserver` loads `clientCert` and `clientKey` once, at start-up, so rotating them takes a restart.

## One connection, packet by packet

In `grpc` mode both hops speak the same message type. `kube-apiserver` opens a `ProxyService.Proxy` stream to the server, the agent opens an `AgentService.Connect` stream to the server, and both carry a `Packet` of one of seven types:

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
```

A `DIAL_REQ` carries an `address` and a `random` number the caller picked. A `DIAL_RSP` carries either a `connectID` or an `error` string, and the same `random`, which is how the caller matches the answer to its request. A `DIAL_CLS` cancels a dial that has not been answered.

![Sequence diagram of one proxied connection. kube-apiserver sends DIAL_REQ with an address to the proxy server. The server picks an agent and forwards DIAL_REQ. The agent opens a TCP connection to the kubelet and answers DIAL_RSP with a connectID. DATA packets tagged with that connectID carry bytes in both directions. CLOSE_REQ and CLOSE_RSP end the connection.](./images/anp-packet-sequence.svg)

*`kubectl logs` for a pod on the node at `10.0.1.7`, as packets.*

The steps below use the figure's numbers:

- **1 to 3.** `kube-apiserver` sends `DIAL_REQ` with the address it wants. The server picks an agent and forwards the packet down that agent's stream.
- **4 to 6.** The agent opens an ordinary TCP connection to the address, giving up after 5 seconds, and answers `DIAL_RSP` with a `connectID` from its own counter.
- **7 and 8.** Each side sends `DATA` packets tagged with the `connectID`, and the agent copies the bytes to and from its TCP connection.
- **9 and 10.** `CLOSE_REQ` and `CLOSE_RSP` tear it down. The figure shows `kube-apiserver` closing first. When the kubelet closes first, the agent sends `CLOSE_RSP` without waiting for a `CLOSE_REQ`.

Three things follow from that shape:

- **TLS is end to end.** The tunnel carries bytes. `kube-apiserver` still does its TLS handshake with the kubelet inside it, with the same certificates as on a direct connection. The server and the agent see ciphertext.
- **The agent's stream is shared, `kube-apiserver`'s is not.** One agent holds one `Connect` stream per server, and every connection that server sends it rides that stream, keyed by `connectID`. On the other hop `kube-apiserver` v1.38 opens a new connection to the server for every connection it dials, with its own `Proxy` stream or its own `CONNECT`, and closes it when the connection ends.
- **The agent dials, so the agent's network view is what counts.** The address in `DIAL_REQ` has to be reachable from the agent's pod. `kube-apiserver` never needs a route to it.

`DRAIN` is how an agent leaves. The agent sends it on its first `SIGTERM`, stops opening server connections, and keeps running. Only a second signal stops the process. A terminating pod gets one `SIGTERM`, so the agent carries its existing connections until `SIGKILL` at the end of `terminationGracePeriodSeconds` (30 seconds unless the pod sets it). A connection stays on the agent that dialed it for its whole life, so every `kubectl logs -f`, `exec` and `port-forward` through that agent ends with it.

## What address the agent is asked to dial

`kube-apiserver` chooses the address before the proxy sees the connection, and the agent dials it as written, resolving any name with its own pod's resolver. Two cases cover most of the `cluster` selection:

- **Kubelet connections.** The address is the first type in `--kubelet-preferred-address-types` that the `Node` has an address for, on the kubelet's port. The default order is `Hostname`, `InternalDNS`, `InternalIP`, `ExternalDNS`, `ExternalIP`, so by default the `DIAL_REQ` carries the node's hostname. If that name does not resolve from the agent's pod, the dial fails and the `DIAL_RSP` carries a `no such host` error. Putting `InternalIP` first on `kube-apiserver` removes the lookup, and the figure above assumes it.
- **Webhooks that reference a Service, and aggregated APIs.** `kube-apiserver` resolves the Service itself and asks for its ClusterIP and port, or for one endpoint IP when `--enable-aggregator-routing` is set. The agent's pod needs working Service routing on its node for the first and a route to pod IPs for the second. The second depends on the pod network model, which [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers.

## Picking an agent

The server keeps a list of connected agents, which the code calls backends. `--proxy-strategies` decides which one gets a `DIAL_REQ`:

- **`default`**: any agent may be asked to dial any address. In `v0.37.3` the server draws two agents at random and takes the one expected to dial sooner (its recent dial latency times its dials in flight). When neither is twice as slow as the other, the one with the emptier receive channel wins. Upstream measured a CPU-starved agent's share of new dials falling from 35% to 6% with that comparison. A draining agent is used only when no other is connected.
- **`destHost`**: pick an agent that registered the host part of the `DIAL_REQ` address as one of its own. An agent declares what it serves with `--agent-identifiers`, a URL-encoded list such as `host=node1.example.com&ipv4=10.0.1.7`. The match is an exact string lookup, so the identifiers have to be in the form `kube-apiserver` dials: hostnames by default, IPs when `InternalIP` is preferred.
- **`defaultRoute`**: send only to agents that registered `default-route=true`.

The flag takes a list and the server tries each strategy in order, so `destHost,default` means "the agent on that node if there is one, any agent otherwise". A ClusterIP matches no identifier unless an operator registers it, so with `destHost` alone webhooks and aggregated APIs find no agent. Another strategy has to follow it. The help text for `--agent-identifiers` also shows a `cidr=` key, which the agent accepts and no strategy in `v0.37.3` reads.

`default` assumes every agent can reach every node and pod address. On a flat node network that holds, and it is why the setup task notes that not every node needs an agent. Where node pools sit on separate networks it does not hold, and identifiers are how the server learns which agent can reach what. When no agent qualifies, the dial fails with `No agent available`.

## How an agent proves who it is

The agent port is reachable from every node, so the server has to authenticate what connects to it. Left unconfigured, it does not. With neither `--cluster-ca-cert` nor the three token flags below set, the port does TLS with the server's certificate and accepts any client. Whatever reaches it can register as a backend and be handed `kube-apiserver`'s connections. There are two ways to close that. Validation refuses to combine them, and the setup task uses the second.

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

The agent reads the file named by `--service-account-token-path` on every connection attempt, so a rotated token is picked up at the next connect. The server is started with three flags, all or none:

```text
--agent-namespace=kube-system
--agent-service-account=konnectivity-agent
--authentication-audience=system:konnectivity-server
```

The server sends the token in a `TokenReview` that names `--authentication-audience` as the required audience, which is why the server gets a `--kubeconfig` and why the setup task binds its user to `system:auth-delegator`. It then checks that the user `kube-apiserver` returns is the service account the other two flags name. The check runs once, when the stream opens.

The audience matters. A token minted for `system:konnectivity-server` is not valid against `kube-apiserver` itself, so a leaked agent token is not an API credential.

In the other direction the agent validates the server's certificate (`--cluster-cert` and `--cluster-key` on the server) against its `--ca-cert`, for the name in `--proxy-server-host`. The setup task serves `kube-apiserver`'s own `/etc/kubernetes/pki/apiserver.crt` on the agent port, so the address agents dial, a load balancer's included, has to be among that certificate's names. Both binaries take `--enable-tls-certificate-reload` to pick up rotated files without a restart.

## Running more than one server

A control plane with three `kube-apiserver` instances runs three proxy servers, one beside each. A connection arriving at server `b` can only use an agent connected to server `b`. So every agent has to hold a stream to every server.

![Diagram of a three-node control plane. Each node runs kube-apiserver and a proxy server joined by a Unix socket, and each server has its own server ID. A load balancer fronts the agent port. Two agents in the node network each dial the load balancer until they hold one stream per server ID.](./images/anp-ha.svg)

*Agents know one address. The server count tells them when to stop dialing it.*

The agents are given one address, usually a load balancer in front of the agent port. Each agent runs a loop with one connection attempt per `--sync-interval` (default 1 second, backing off toward `--sync-interval-cap`, default 10 seconds, on errors). Each server is started with `--server-count=3` and reports that number, with its own `serverID`, in the response headers of every connection. An attempt that lands on a server the agent already holds is closed as a duplicate. The agent stops dialing once it holds as many distinct servers as the count.

The load balancer picks the server for each attempt, so reaching all N servers takes about N·ln(N) attempts. Upstream measured 36 to 77 seconds for five servers at a 5 second interval, and puts twenty servers at about six minutes. `kube-apiserver` recovers before that, as soon as each server has its first agent. The loop depends on the balancer spreading new connections: an agent whose attempts all land on one server never reaches the others.

Two refinements exist for control planes that change size:

- **`--sync-forever`** on the agent keeps it dialing after it holds every server, so it picks up one added later. Each attempt is a TLS handshake and a `TokenReview`. Upstream counted 36 a minute for three agents at a 5 second interval.
- **Leases.** `--enable-lease-controller` on the server publishes a Lease named `konnectivity-proxy-server-<serverID>` in `kube-system`, labeled `k8s-app=konnectivity-server`, valid for 30 seconds and renewed every 15. `--count-server-leases` on the agent counts the unexpired ones instead of trusting the number the servers send. With it, a `--sync-forever` agent stops dialing while it holds every counted server: the 36 a minute became 0. Both sides need RBAC on Leases that the setup task does not grant.

A server's `/readyz` reports the first strategy in `--proxy-strategies` only. With `default` first, a server with zero agents returns 500 with the text `no connection to any proxy agent`. With `destHost` first, it returns the same 500 until an agent that registered a `host`, `ipv4` or `ipv6` identifier connects, even while dials succeed through `default`.

## Keepalives behind a load balancer or NAT

A load balancer or NAT in front of the agent port can drop a flow without telling both ends. Both binaries default to `--keepalive-time=1h` and `--keepalive-timeout=20s`, so neither side pings an idle stream for an hour. Upstream reproduced three cases:

- **An idle timeout at or below the keepalive time.** The middlebox prunes idle agent streams silently.
- **A reset only the agents see.** The server keeps the dead agent as a backend and sends new dials into it until the kernel gives up on the connection. Such backends stayed registered for 21 to 32 seconds in upstream's run.
- **A reset only the servers see, through a NAT-style address.** The servers drop their backends at once. The agents keep half-open streams, count them as live servers and do not redial for up to an hour. A server can sit at `ready_backends` 0 that long while every agent reports `open_server_connections` equal to the server count.

Upstream's recommendation behind such a path is `--keepalive-time` of 10 to 30 seconds and `--keepalive-timeout` of 5 to 10 seconds on the servers, and `--keepalive-time=30s` with the same timeout on the agents. Thirty seconds is the agent's floor: the server closes the connection of an agent that pings more often. With 10 and 5 seconds on the servers, half-open backends were gone in 12 seconds instead of 28. With 30 and 5 on the agents, every server had an agent back within 33 seconds.

## Running it

The setup task runs the server as a static pod on each control plane node, on the host network, sharing a `hostPath` directory with `kube-apiserver` for the socket. The agents are a DaemonSet in `kube-system`. Three things in the task's manifests need changing or checking:

- **The image tag.** The manifests pin `proxy-server:v0.0.37` and `proxy-agent:v0.0.37`. That is the `0.0.x` line, which the project's README maps to Kubernetes v1.23 through v1.25. It is not `0.37`. Since `0.28.0` the project's minor version follows Kubernetes, so v1.37 goes with `0.37.x`, published under `registry.k8s.io/kas-network-proxy`. No `0.38` tag exists on 2026-12-26.
- **The agent's address and the server count.** `--proxy-server-host` is one control plane IP in the task. From the second server on it is the load balancer, with `--server-count` or the lease flags set.
- **The agent's probes.** The task's agent has only a liveness probe on `/healthz`, which always answers `ok`. The agent's `/readyz` answers 503 and names the failed check, `server-connected`, until one server stream is up. Upstream's HA example, `examples/kind-multinode`, makes it the readiness probe.

**Keep the agents out of reach of webhooks.** Exclude `kube-system`, or at least the agent's pods, from every admission webhook with `failurePolicy: Fail`, using its `namespaceSelector` or `objectSelector`. A webhook served from a pod is reached through the tunnel. If it matches the agent's pods and the agents are down, `kube-apiserver` cannot call it, so the agents' replacement pods are rejected and the tunnel stays down.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

The signature of a broken tunnel is `kubectl logs` failing while `kubectl get` works: `get` is served from etcd, and `logs` needs the `cluster` egress. One dial can fail at four points, and each leaves its own log line and metric label:

![Diagram of one dial from kube-apiserver through the proxy server and a proxy agent to the address. Four numbered failure points each list a log line and a metric label. They are: kube-apiserver cannot reach the server, the server has no agent, the agent's stream closes while the dial is pending, and the agent cannot open the TCP connection.](./images/anp-dial-failures.svg)

*Which hop failed, and what it leaves behind.*

- **1. Every tunnel call from one `kube-apiserver` fails at once.** The socket is missing, its owner is wrong, or with TCP the server is unreachable or its certificate does not verify. `stage="connect"` rises on that replica only. Look at the server beside it.
- **2. `No agent available`**, counted on the server as `reason="no_agent"`. The text reaches the caller as written. No agent is connected to this server, or none matches under `destHost`. With three servers and `--server-count` left at 1, each agent stops after its first connection, so each server holds only some of the agents. Every agent then reports `known_server_count` 1 and `open_server_connections` 1.
- **3. `backend connection closed while dialing`**, counted as `reason="backend_close"`. An agent restarted or a middlebox dropped its stream. When a balancer drops its flows, every agent logs `could not read stream` on all its streams at once and no pod restarts.
- **4. The agent's own error**, such as `i/o timeout` or `no such host`, counted as `reason="error_response"`. The agent logs `error dialing backend` with the `dialAddress` at `-v=1`. Check that address against what the agent's pod can resolve and reach. When only some nodes fail under `default`, one agent cannot reach part of the node network.

In `http-connect` mode the same failures reach `kube-apiserver` as an HTTP status the server picks from the error text: 503 for `No agent available`, 504 for a timeout, 502 for the rest.

The commands, with the setup task's ports:

```bash
# Server: does the first strategy hold an agent? Prints "ok", or
# "no connection to any proxy agent" with status 500.
curl -s http://127.0.0.1:8134/readyz

# Server: agents held per strategy, dials waiting, failures by reason.
curl -s http://127.0.0.1:8134/metrics |
  grep -E 'ready_backends|pending_backend_dials|dial_failure_count'

# kube-apiserver: failures by stage, and the client library's by reason.
kubectl get --raw /metrics |
  grep -E 'egress_dialer_dial_failure_count|proxy_client_dial_failure_total'

# On the node: the proxy's own logs, which kubectl logs cannot fetch
# while the tunnel is down.
crictl logs "$(crictl ps --name konnectivity-agent -q)"
```

A healthy server shows one backend per agent under `ready_backends{proxy_strategy="default"}`. The older `ready_backend_connections` is marked `DEPRECATED` in its help text: every strategy writes the same unlabelled gauge. `kubectl get --raw /metrics` reads whichever `kube-apiserver` replica the load balancer picks, so with three replicas query each one.

Three symptoms are not tied to one point:

- **Agents cannot connect.** Check the path from a node to the agent port, then the name in the server's certificate, then the token. The server logs `Client authentication failed` with the agent's ID and the reason, such as `service account jwt not valid` or a namespace other than the expected one.
- **Calls are slow and nothing fails.** One agent is short of CPU and slows every connection pinned to it. The signal is the server's `dial_duration_seconds` histogram: the tail grows while the median stays flat. Check the agent's CPU request, `50m` in upstream's HA example.
- **A dial hangs until the caller's deadline.** The agent never answered, which is what a half-open stream looks like. The server waits for a `DIAL_RSP` without limit unless `--backend-dial-timeout` is set (default 0). `kube-apiserver` adds a 30 second deadline when the caller has none, and the client library reports `dial timeout, context`.

## What it does not carry

The tunnel carries one thing: connections that `kube-apiserver` opens toward the cluster. The rest of the cluster's networking stays where it was:

- **Node to control plane traffic.** The kubelet, `kube-proxy` and every pod still reach `kube-apiserver` directly. The API endpoint has to be reachable from the node network with or without the proxy.
- **Pod to pod traffic.** That is the CNI plugin's job.

## Where each reader goes next

The proxy has no per-cloud implementation to choose or write, so what each reader decides depends on where the control plane sits relative to the nodes.

- **Platform teams.** A `kubeadm` cluster whose control plane nodes share a network with its workers does not need this. Add it when the control plane moves to a network the nodes can reach but that cannot reach the nodes, and start with the image tag and `--kubelet-preferred-address-types`. How that control plane gets built is in [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/).
- **Neoclouds.** A hosted control plane outside the customer's network needs it from the first cluster. Decide the transport first: a Unix socket beside each `kube-apiserver`, or `HTTPConnect` to a remote server. Then choose leases or a fixed `--server-count`, keepalive values for the address in front of the agent port, and the name in that port's certificate. Customer webhooks must not match the agents. Where the cloud controller manager (CCM) runs in the same layout is in [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Hyperscaler engineers.** AKS, for one, [lists](https://learn.microsoft.com/en-us/azure/aks/core-aks-concepts) `konnectivity-agent` among the pods in `kube-system`. The selection code is `GetRandomBackend` in `pkg/server/backend_manager.go`, the label to alert on is `reason` on the server's `dial_failure_count`, and upstream's scenarios give the numbers to expect for each fault. The next post covers a component that does call the cloud API: [Inside a CSI driver](/blog/inside-a-csi-driver/).

The names in this post were checked against `apiserver-network-proxy` `v0.37.3`, `konnectivity-client` `v0.37.1`, `k8s.io/apiserver` `v0.38.0`, `k8s.io/kube-aggregator` `v0.38.0` and Kubernetes `v1.38.0` on 2026-12-26. Nothing here was run on a live cluster for this post. If the proxy behaves differently from what is described here, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
