---
title: "Inside Cilium transparent encryption"
description: "How Cilium encrypts pod traffic between nodes: the three modes behind one Helm value, what WireGuard and IPsec cover and what they leave in clear text, where the keys live and how an IPsec key rotates, the bytes each mode takes from the MTU, the commands that show it working, and the kernel counters to read when packets drop."
pubDate: 2026-12-28T14:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 6
---

A packet capture on a node's `eth0` shows what leaves the node. With Cilium's default settings, a request from a pod to a pod on another node is readable there: `encryption.enabled` is `false` in the Helm chart. With IPsec on, the Cilium documentation's own capture of a ping between two pods shows this on the wire:

```text
09:22:16.379908 IP 10.244.2.92 > 10.244.1.148: ESP(spi=0x00000003,seq=0x8), length 120
```

Both addresses are nodes. The pods' addresses and the ICMP payload are inside the ESP packet.

The other case makes no noise. With encryption on, two pods on the same node still exchange clear text, and so does a pod that talks to an address outside the cluster. Both are by design, and the status commands list neither.

Cilium transparent encryption encrypts pod traffic in the kernel as it leaves a node, and decrypts it on the node that receives it. The application changes nothing, and the keys belong to nodes: no workload gets an identity from it.

Cilium is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam, and on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list). [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. Istio shares its curriculum line and does what Cilium leaves out, mutual TLS with an identity per workload ([Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/)). This post follows a pod's packet to the wire, for three readers:

- **Platform teams** who choose a mode, rotate keys and have to explain a drop counter that moves.
- **CKS candidates** who have to turn encryption on and show that it is on, with `docs.cilium.io` open.
- **Application teams** who are told that traffic is encrypted and need to know which traffic.

Everything below was read from Cilium `v1.20.6`, its documentation and its source; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 lists Cilium under Minimize Microservice Vulnerabilities, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Implement Pod-to-Pod encryption (Cilium, Istio)". [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed) lists "Cilium Documentation" at `docs.cilium.io`. Transparent encryption has four pages there: an [overview](https://docs.cilium.io/en/v1.20/security/network/encryption/), [WireGuard](https://docs.cilium.io/en/v1.20/security/network/encryption-wireguard/), [IPsec](https://docs.cilium.io/en/v1.20/security/network/encryption-ipsec/) and [ztunnel](https://docs.cilium.io/en/v1.20/security/network/encryption-ztunnel/). The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that each node is reached with `ssh`, and they list `kubectl`, `yq`, `curl`, `wget` and man pages as installed there. The documentation's own checks run inside the Cilium agent pod, through `kubectl exec`. The curriculum names no mode: WireGuard, IPsec and ztunnel do not appear in it.

## Three modes behind one value

Two Helm values turn encryption on. `encryption.enabled` defaults to `false`. `encryption.type` is `ipsec`, `wireguard` or `ztunnel`, and `ipsec` is the default ([`values.yaml`](https://github.com/cilium/cilium/blob/v1.20.6/install/kubernetes/cilium/values.yaml)). The chart turns the pair into one agent option in the `cilium-config` ConfigMap: `enable-ipsec`, `enable-wireguard` or `enable-ztunnel`.

![Where Cilium transparent encryption sits, on two nodes. On node A, pod A1 and pod A2 talk to each other directly: traffic on one node is not encrypted. A packet from pod A1 to another node reaches cil_to_netdev, an eBPF program on the egress of eth0, which asks whether the destination is a pod on another node. If yes, WireGuard mode redirects the packet to the device cilium_wg0, and IPsec mode sets a packet mark and lets XFRM in the kernel encrypt it. The packet leaves eth0. Between the nodes it is UDP to port 51871 for WireGuard and ESP for IPsec, and the outer addresses are the nodes', not the pods'. On node B, cilium_wg0 decrypts in WireGuard mode; in IPsec mode the ESP packet is marked on eth0 and XFRM decrypts it. Pod B1 receives the pod's packet in clear text. A box lists what neither mode encrypts: pod to pod on one node, traffic to addresses outside the cluster and, by default, traffic from or to a node.](./images/cilium-enc-where-it-sits.svg)

*WireGuard and IPsec encrypt between two nodes' kernels. The pods see clear text.*

WireGuard and IPsec share one decision point. `cil_to_netdev` is the eBPF program Cilium attaches "as a tc egress filter to one or more physical devices managed by Cilium (e.g., eth0)" ([`bpf_host.c`](https://github.com/cilium/cilium/blob/v1.20.6/bpf/bpf_host.c)). For each packet it looks the destination address up in the map `cilium_ipcache_v2`, the one network policy uses. It encrypts when the destination's entry carries an encryption key and the source belongs to this cluster. By default the source also has to be a pod, not the host (`encrypt_src_matches_policy` in [`encrypt.h`](https://github.com/cilium/cilium/blob/v1.20.6/bpf/lib/encrypt.h)). What happens next depends on the mode.

- **WireGuard.** The program redirects the packet to the device `cilium_wg0`. The kernel's WireGuard driver encrypts it and sends it as UDP to port `51871` on the other node.
- **IPsec.** The program writes the key ID and the destination node's ID into the packet mark. Then it redirects the packet to `cilium_net` ([`ipsec.h`](https://github.com/cilium/cilium/blob/v1.20.6/bpf/lib/ipsec.h)). The kernel's XFRM layer matches the mark and wraps the packet in ESP, in tunnel mode.
- **ztunnel.** There is no eBPF decision. iptables rules in each enrolled pod's network namespace redirect its TCP traffic to a proxy on the node, which encrypts and authenticates it with mutual TLS. The page title carries "(Beta)".

With tunnel routing the packet is encapsulated in VXLAN or Geneve first and encrypted second. The WireGuard page says pod to pod traffic is then "encapsulated twice".

Each mode asks something of the node's kernel.

- **WireGuard** needs `CONFIG_WIREGUARD=m` "on Linux 5.6 and newer, or via the out-of-tree WireGuard module on older kernels".
- **IPsec** needs the options in a list of seventeen lines for GCM-128-AES in the [system requirements](https://docs.cilium.io/en/v1.20/operations/system_requirements/), among them `CONFIG_XFRM=y`, `CONFIG_INET{,6}_ESP=m` and `CONFIG_CRYPTO_GCM=m`.
- **ztunnel** "requires iptables support in the kernel".

## What is encrypted and what is not

The documentation states the coverage per mode. WireGuard and IPsec come first, because both stop at the node's edge.

- **Pod to pod on another node.** Encrypted, in both modes. A Service in front of the destination does not change that: the WireGuard page lists "remote Pod via ClusterIP Service" under the default mode.
- **Pod to pod on the same node.** Not encrypted. Both pages say: "Packets are not encrypted when they are destined to the same node from which they were sent. This behavior is intended."
- **From or to a node.** The documentation counts a pod in the host network namespace as a node. WireGuard's default mode does not encrypt this traffic.
  - `encryption.nodeEncryption=true` adds node to node, pod to node and node to pod. The section is titled "Node-to-Node Encryption (beta)".
  - Nodes with the label `node-role.kubernetes.io/control-plane` opt out of it, so that a worker can always reach the API server to publish a new public key. The option is `node-encryption-opt-out-labels`.
  - The agent's `encrypt-node` flag says "only supported with WireGuard, beta".
- **Leaving the cluster.** Not encrypted. For a client outside the cluster, the WireGuard page says: "Request between client and Node is not encrypted."
- **The first packets to a new endpoint.** They can leave unencrypted. Until a node learns that an address belongs to an endpoint on another node, it "has to assume the destination IP address is outside of the cluster".

Strict mode closes that last window by dropping instead. `encryption.strictMode.egress.enabled` takes a pod CIDR in `encryption.strictMode.egress.cidr`. It drops unencrypted packets between addresses in that CIDR, for IPv4 only. `encryption.strictMode.ingress.enabled` drops pod traffic from the cluster that did not arrive through the WireGuard tunnel. The agent refuses to start with it under IPsec: `IPSec doesnt support strict ingress encryption.`

ztunnel has other rules. Traffic is encrypted only when both pods are in enrolled namespaces, and then also between two pods on one node. Only TCP is redirected.

## Nodes hold the keys, not workloads

A packet that decrypts on node B proves that it came from a node holding the right key. It says nothing about which pod sent it. A WireGuard key pair belongs to a node, and the IPsec secret is one value for the whole cluster. Neither mode is the mutual TLS that Istio sets up between workloads.

Cilium has its own [Mutual Authentication](https://docs.cilium.io/en/v1.20/network/servicemesh/mutual-authentication/mutual-authentication/), and at `v1.20.6` it is on its way out. The page is marked beta and opens with: "This feature has been deprecated and will be removed in Cilium v1.21." A policy rule asks for it with `authentication.mode: "required"`. The agents then run a TLS handshake between themselves, outside the connection, with identities from SPIRE. The chart's comment on the feature reads "this is not full mTLS support without also enabling encryption of some form".

The ztunnel mode is where workload identity now appears. The proxy gets a certificate for each workload, under a SPIFFE ID ([Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/)) of this form:

```text
spiffe://<trust_domain>/ns/<namespace>/sa/<service_account>
```

The default certificate authority, `encryption.ztunnel.ca.type=internal`, is "for testing and evaluation only", and the page says the SPIRE integration "is in progress".

## WireGuard: a key pair per node

In WireGuard mode nobody creates a key. Each agent makes its own, and the Kubernetes API carries the public half.

1. The agent reads `cilium_wg0.key` from its state directory, `/var/run/cilium/state`, or generates a private key and writes it there with mode `0600` ([`agent.go`](https://github.com/cilium/cilium/blob/v1.20.6/pkg/wireguard/agent/agent.go)).
2. It creates the device `cilium_wg0`, listening on port `51871`.
3. It publishes the public key in the annotation `network.cilium.io/wg-pub-key` on its own `CiliumNode` object.
4. Every other agent sees that object and adds a WireGuard peer: the public key, the node's address with port `51871`, and a list of allowed IPs.

The kernel uses the allowed IPs to find the peer for an outgoing packet. In native routing the agent fills the list with the addresses of the pods on that node and keeps it current. In tunnel routing the node's own addresses are enough, because what gets encrypted is the VXLAN or Geneve packet between nodes.

Only the public key leaves the node, and the documentation has no rotation procedure. It says a node generates a new key "after a node reboot or node re-provisioning". The other agents notice the changed annotation and replace the peer. WireGuard derives session keys in a handshake that, in the [protocol description](https://www.wireguard.com/protocol/), "occurs every few minutes, in order to provide rotating keys for perfect forward secrecy".

## IPsec: one Secret for the cluster

In IPsec mode an administrator creates the key before installing. It is a Secret named `cilium-ipsec-keys` in Cilium's namespace, mounted in each agent pod as `/etc/ipsec/keys`. Its one line has this format, quoted from the documentation:

```text
key-id encryption-algorithms PSK-in-hex-format key-size
```

The documentation's example is `3+ rfc4106(gcm(aes))`, then 20 random bytes in hex, then `128`. It also gives `cilium encrypt create-key --auth-algo rfc4106-gcm-aes` to create the Secret. The key ID is a number from 1 to 15.

No two pairs of nodes use the Secret's bytes directly. `computeNodeIPsecKey` in [`ipsec_linux.go`](https://github.com/cilium/cilium/blob/v1.20.6/pkg/datapath/linux/ipsec/ipsec_linux.go) hashes the secret with both nodes' IP addresses and both nodes' boot IDs. The result is the key for one direction between two nodes. A reboot changes a node's boot ID, so its keys change with it. The documentation says the `+` after the key ID forces these per-tunnel keys. At `v1.20.6` the parser accepts the `+` and discards it: every key is derived.

The agent installs the keys as XFRM states: ESP in tunnel mode, with extended sequence numbers and a replay window of 1024. It also installs a catch-all XFRM policy that blocks marked packets no state covers, so that traffic is dropped and not sent "in plain text" while states are being replaced.

### Rotating the key

A rotation is a new line in the Secret with the next key ID. The agents do the rest.

![An IPsec key rotation from key ID 3 to 4 on two nodes, in five steps. One: the Secret changes and the kubelet updates the mounted file on every node; both agents hold SPI 3 and send with it. Two: node A's key watcher sees the write, waits a random jitter of up to 30 seconds and loads key 4; A installs XFRM states for SPI 4 next to SPI 3. Three: A publishes SPI 4 in its CiliumNode and in the BPF map cilium_encrypt_state; A sends with the smaller of 4 and 3, which is 3, and so does B. Four: B's watcher does the same after its own jitter; both nodes hold SPI 3 and 4 and send with SPI 4. Five: five minutes after it loaded key 4, each agent deletes its SPI 3 states and holds only SPI 4. A warning box: if step five on one node comes before step two on another, packets still sent with SPI 3 find no state there.](./images/cilium-enc-ipsec-key-rotation.svg)

*Both keys are installed for a while. A sender uses the lower key ID until its peer has published the higher one.*

- **Step 1.** The Secret is patched. Kubernetes updates a mounted Secret "using an eventually-consistent approach" ([Secrets](https://v1-37.docs.kubernetes.io/docs/concepts/configuration/secret/)).
- **Step 2.** The agent's key watcher (`encryption.ipsec.keyWatcher`, default `true`) sees the file change. It waits a random time up to a tenth of the rotation duration, so that a large cluster does not write to the API server all at once, then loads the key.
- **Step 3.** The agent installs states for the new key ID for every peer, then writes the ID to `spec.encryption.key` of its `CiliumNode` and to the map `cilium_encrypt_state`. The receiving side is ready before anyone is told to send.
- **Step 4.** A sender picks the smaller of its own key ID and the peer's (`get_min_encrypt_key`), with the step from 15 back to 1 handled as a special case.
- **Step 5.** A timer runs every minute and deletes states whose key was replaced more than `encryption.ipsec.keyRotationDuration` ago. The default is `5m`.

The documentation says agents pick the change up "within 1 minute", and it warns against rotating during an upgrade or downgrade.

## What each mode takes from the MTU

Encryption adds headers, so pods have to send smaller packets. Cilium subtracts a fixed number of bytes per mode from the network's MTU, and the CNI plugin puts the result on the routes inside each pod.

![Bar chart: bytes Cilium v1.20.6 subtracts from a base MTU of 1500 for pod routes, for an IPv4 underlay and an IPsec key with a 128-bit ICV. No encryption with native routing: 0 bytes, route MTU 1500. No encryption with VXLAN or Geneve: 50 bytes, route MTU 1450. IPsec with native routing: 77 bytes, route MTU 1423. IPsec with VXLAN or Geneve: 127 bytes, route MTU 1373. WireGuard with native routing: 95 bytes, route MTU 1405. WireGuard with VXLAN or Geneve: 145 bytes, route MTU 1355.](./images/cilium-enc-mtu-overhead.svg)

*Computed for this post from the constants in `pkg/mtu/mtu.go`. Not measured on a node.*

The numbers are constants in [`mtu.go`](https://github.com/cilium/cilium/blob/v1.20.6/pkg/mtu/mtu.go), which calls each one "an approximation": 50 bytes for a tunnel over IPv4, 77 for IPsec and 95 for WireGuard. A script read them as text and applied the file's arithmetic to a base MTU of 1500.

The IPsec figure moves with the last field of the key line: 73 bytes for `96`, 77 for `128` and 93 for `256`. The WireGuard figure covers the worst case of padding, and the agent sets the MTU of `cilium_wg0` itself. Its comment says that otherwise "the kernel defaults to 1500 - 80 = 1420, ignoring alignment padding".

## Checking that it is on

The documentation gives one status command and one capture per mode, all run in a shell inside an agent pod. The blocks below are quoted from it.

For WireGuard, `cilium-dbg status | grep Encryption`:

```text
Encryption: Wireguard [cilium_wg0 (Pubkey: <..>, Port: 51871, Peers: 2)]
```

`Peers` is the number of nodes minus one. At `v1.20.6` the formatter in `pkg/client/client.go` also prints `NodeEncryption:` with `Disabled`, `Enabled` or `OptedOut` before the device name, which this sample does not show.

For IPsec, `cilium-dbg encrypt status`:

```text
Encryption: IPsec
Decryption interface(s): eth0, eth1, eth2
Keys in use: 4
Max Seq. Number: 0x1e3/0xffffffffffffffff
Errors: 0
```

`Keys in use` "should be 2 per remote node per enabled IP family", and doubles during a rotation. `Errors` is the sum of the kernel's XFRM error counters, and each counter that is not zero is listed under it.

A capture shows different things per mode.

- **WireGuard.** `tcpdump -n -i cilium_wg0` shows the pods' packets in clear text, because that device is the inside of the tunnel. Seeing them there is the proof that they take the tunnel. On the node's own interface the traffic is UDP to port `51871`.
- **IPsec.** `tcpdump -l -n -i eth0 esp` shows ESP between node addresses. Without the filter, the decrypted inner packet appears on the same interface next to the ESP packet. The documentation says this "**does not** indicate that encryption is not functioning correctly".
- **ztunnel.** `tcpdump -i eth0 port 15008` shows the connections between proxies.

## In production

Turning it on is one Helm upgrade. Running it is a choice of mode and, with IPsec, a rotation schedule.

**How it is installed.** Through the chart's values, at install or with an upgrade. These values passed the chart's `values.schema.json` when checked for this post:

```yaml
encryption:
  enabled: true
  type: wireguard
  nodeEncryption: false
  strictMode:
    ingress:
      enabled: true
```

IPsec needs the Secret first. Without it the documentation's first troubleshooting item applies: the agent pods "fail to start".

**Choosing a mode.** Three facts from the documentation separate them.

- **WireGuard** has no key to manage. It needs UDP port `51871` open between all nodes. It is the only mode with node-to-node encryption and strict ingress.
- **IPsec** lets the administrator choose the algorithm: "any of the algorithms supported by Linux may be used". It needs ESP allowed between nodes, and "AWS Security Groups doesn't allow ESP traffic by default". With the L7 proxy on, it requires `--dnsproxy-enable-transparent-mode=true`.
- **ztunnel** is beta, with a certificate authority that is not for production.

**Rotation.** With IPsec, change the key ID and the key together, on every cluster of a Cluster Mesh, and raise `encryption.ipsec.keyRotationDuration` when the change takes longer than five minutes to reach all agents.

**What it costs.** The MTU bytes above, and CPU. The [benchmark page](https://docs.cilium.io/en/v1.20/operations/performance/benchmark/) reports that "WireGuard is able to achieve a higher maximum throughput" and that it "is less efficient at achieving the same throughput", and offers AES-NI as a possible explanation for IPsec. IPsec decryption "is limited to a single CPU core per IPsec tunnel". ztunnel adds a DaemonSet that requests `200m` CPU and `512Mi` of memory per node.

**What it cannot do.** It gives no workload an identity. It leaves traffic on one node and traffic out of the cluster in clear text. The pages list more:

- **IPsec** is not supported when Cilium is chained on top of another CNI plugin, with host policies, or beyond 65535 nodes.
- **WireGuard** with node-to-node encryption does not encrypt north-south load balancer traffic that one node forwards to another under XDP acceleration, or under Direct Server Return outside Geneve dispatch mode. In a Cluster Mesh every cluster has to enable it.
- **ztunnel** breaks L4 network policy except for port 15008, and is not compatible with Cluster Mesh.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# A shell in one agent pod. For one node, name the cilium pod on that node.
kubectl -n kube-system exec -ti ds/cilium -- bash

# Inside it. The mode, and for IPsec the keys in use and the XFRM errors
cilium-dbg encrypt status

# Inside it. WireGuard peers with their allowed IPs and last handshake
cilium-dbg debuginfo --output json | jq .encryption

# Inside it. Packets the eBPF programs dropped, with the reason
cilium-dbg monitor --type drop

# Inside it. The kernel's XFRM counters, one per line
cat /proc/net/xfrm_stat

# From outside. The annotations of a node, with its WireGuard public key
kubectl get ciliumnode <node> -o jsonpath='{.metadata.annotations}'
```

- **The agent does not start in WireGuard mode.**
  - The kernel has no WireGuard. The error starts with `WireGuard not supported by the Linux kernel`.
  - Another process holds port `51871`.
- **The agent does not start in IPsec mode.**
  - The Secret is missing or in another namespace.
  - The key line does not parse. The messages name the field, for example `zero is not a valid key ID`.
- **`XfrmInNoStates` rises after a rotation.**
  - The kernel's meaning is "No state is found" ([XFRM proc](https://docs.kernel.org/networking/xfrm/xfrm_proc.html)). An agent removed the old key before another agent had the new one.
  - It also rises for a short time after a node reboots, together with `XfrmOutNoStates`.
- **`XfrmInStateProtoError` rises.**
  - The kernel's example is "SA key is wrong". The key was changed without a new key ID, or the two ends disagree on the anti-replay sequence number.
  - The fix for both is another rotation, done properly.
- **A rotation has no effect.**
  - The agent logs `Failed to load IPsec keyfile` and keeps the old key. Two causes: `changing IPSec keys requires incrementing the key id`, and `key length must not change`.
- **`XfrmOutPolBlock` rises.** The catch-all policy dropped packets "that would have otherwise left the node in plain-text".
- **Drops with reason `No node ID found`.** A node is new or was deleted, and the `CiliumNode` change has not reached this agent. The documentation says they stop by themselves.
- **Two nodes lose each other for good after a control plane outage.** XFRM states are stale and the anti-replay counters are out of step. The documentation's fix is a key rotation.
- **WireGuard: no traffic between two nodes.**
  - The peer's `public-key` on one node is not the other node's own key, or `allowed-ips` lacks the pod's address.
  - The agent logs `Failed to update WireGuard configuration for peer`.
  - A firewall blocks UDP `51871`.
- **Slow traffic under CNI chaining with WireGuard.** Pod routes keep the larger MTU and packets fragment. Set `cni.enableRouteMTUForCNIChaining` to `true`.
- **Drops with reason `Traffic is unencrypted`.** Strict mode is on and did what it is for.

## Where each reader goes next

The next step depends on whether nodes or workloads have to prove who they are.

- **Platform teams.** Choose the mode per cluster, open the port or the protocol it needs, and alert on the `cilium_ipsec_xfrm_error` metric before the first rotation. For identities that belong to workloads, read [Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/).
- **CKS candidates.** Practise both modes on a `kind` cluster with the two documentation pages open: the Helm values, the IPsec Secret, then the status command and the capture. Then do the same for the other tool on the curriculum line: [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/).
- **Application teams.** Treat traffic to a pod on the same node as clear text, and keep TLS in the application where the data requires it. For a certificate per workload without changing the application, read what running a mesh takes: [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/#in-production).

The names in this post were checked against Cilium `v1.20.6` (the documentation in the tree, the Helm chart, the agent and the eBPF sources), the Kubernetes v1.37 documentation, the kernel's XFRM documentation and the WireGuard protocol page on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. Two scripts ran in a container, on source text only: one computed the route MTUs from the constants in `pkg/mtu/mtu.go`, the other validated the Helm values against the chart's schema. Every block of command output is quoted from the Cilium documentation. If Cilium behaves differently from what is described, I'd like to hear about it on the Cilium Slack, which the project's README links at `slack.cilium.io`.
