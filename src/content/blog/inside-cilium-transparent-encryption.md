---
title: "Inside Cilium transparent encryption"
description: "How Cilium encrypts pod traffic between nodes: the three modes behind one Helm value, what WireGuard and IPsec cover and what they leave in plain text, where the keys live and how an IPsec key rotates, the bytes each mode takes from the MTU, the commands that turn it on and show it working, and the kernel counters to read when packets drop."
pubDate: 2026-11-23
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 6
---

A cluster's owner turns on Cilium's encryption, and the status command confirms it. Traffic between two pods on the same node is still not encrypted. Neither is traffic from a pod to an address outside the cluster. In the WireGuard and IPsec modes both are by design, and the status output lists neither.

Those modes cover pod traffic between nodes, and only once they are turned on: `encryption.enabled` is `false` in the Helm chart. Until then, a packet capture on a node's `eth0` shows a request as the application sent it. With IPsec on, the Cilium documentation's own capture of a ping between two pods shows this instead:

```text
09:22:16.379908 IP 10.244.2.92 > 10.244.1.148: ESP(spi=0x00000003,seq=0x8), length 120
```

Both addresses belong to the nodes, not to the pods. ESP (Encapsulating Security Payload) is the IPsec packet format, and `spi` tells the receiver which key to use. The pods' addresses and the ICMP payload are inside the packet.

Cilium transparent encryption encrypts pod traffic in the kernel as it leaves a node, and decrypts it on the node that receives it. The application changes nothing. In the WireGuard and IPsec modes the keys belong to nodes: no workload gets an identity. The ztunnel mode, beta at `v1.20.6`, gives each workload a certificate.

Cilium is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam and is on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list). Istio shares its curriculum line and starts from the other end, mutual TLS with an identity per workload ([Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/)). This post follows a pod's packet to the wire, for three readers:

- **Platform teams** who choose a mode, rotate keys and have to explain a drop counter that moves.
- **CKS candidates** who have to turn encryption on and show that it is on, with `docs.cilium.io` open.
- **Application teams** who are told that traffic is encrypted and need to know which traffic.

Everything below was read from Cilium `v1.20.6`, its documentation and its source; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 lists Cilium under Minimize Microservice Vulnerabilities, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Implement Pod-to-Pod encryption (Cilium, Istio)". It names no mode.

[Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed), the page behind the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list), lists `docs.cilium.io`. Transparent encryption has four pages there: an [overview](https://docs.cilium.io/en/v1.20/security/network/encryption/), [WireGuard](https://docs.cilium.io/en/v1.20/security/network/encryption-wireguard/), [IPsec](https://docs.cilium.io/en/v1.20/security/network/encryption-ipsec/) and [ztunnel](https://docs.cilium.io/en/v1.20/security/network/encryption-ztunnel/).

The documentation's checks run inside the Cilium agent pod, through `kubectl exec`. A capture there first needs `apt-get -y install tcpdump`.

## Three modes behind one value

`encryption.enabled` turns encryption on, and one value, `encryption.type`, picks the mode. It is `ipsec` (the default), `wireguard` or `ztunnel` ([`values.yaml`](https://github.com/cilium/cilium/blob/v1.20.6/install/kubernetes/cilium/values.yaml)). The chart turns the pair into one agent option in the `cilium-config` ConfigMap: `enable-ipsec`, `enable-wireguard` or `enable-ztunnel`.

![Where Cilium transparent encryption sits, on two nodes. On node A, pods A1 and A2 talk directly, not encrypted. A packet from pod A1 to a pod on node B reaches cil_to_netdev, an eBPF program on the egress of eth0. WireGuard mode redirects it to cilium_wg0, and IPsec mode marks it for XFRM in the kernel. Between the nodes it is UDP to port 51871 or ESP, with the nodes' addresses outside. Node B decrypts, and pod B1 receives plain text. A box lists what neither mode encrypts: pod to pod on one node, traffic leaving the cluster and, by default, traffic from or to a node.](./images/cilium-enc-where-it-sits.svg)

*WireGuard and IPsec encrypt between two nodes' kernels. The pods see plain text.*

WireGuard and IPsec share one decision point. `cil_to_netdev` is the eBPF program Cilium attaches "as a tc egress filter" to the physical devices it manages ([`bpf_host.c`](https://github.com/cilium/cilium/blob/v1.20.6/bpf/bpf_host.c)). For each packet it looks the destination address up in the map `cilium_ipcache_v2`, the one network policy uses. It encrypts when the destination's entry carries an encryption key and the source belongs to this cluster. By default the source also has to be a pod, not the host (`encrypt_src_matches_policy` in [`encrypt.h`](https://github.com/cilium/cilium/blob/v1.20.6/bpf/lib/encrypt.h)).

- **WireGuard.** The program redirects the packet to the device `cilium_wg0`. The kernel's WireGuard driver encrypts it and sends it as UDP to port `51871` on the other node.
- **IPsec.** The program writes the key ID and the destination node's ID into the packet mark. Then it redirects the packet to `cilium_net` ([`ipsec.h`](https://github.com/cilium/cilium/blob/v1.20.6/bpf/lib/ipsec.h)). XFRM, the kernel's IPsec framework, matches the mark and wraps the packet in ESP, in tunnel mode.
- **ztunnel.** There is no eBPF decision. iptables rules in each enrolled pod's network namespace redirect its TCP traffic to a proxy on the node, which encrypts and authenticates it with mutual TLS.

That proxy is "Istio's purpose-built, per-node proxy", in the words of the chart. [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/#two-data-planes-one-certificate-authority) explains it and its port 15008. In Cilium, the agent on the node is its control plane.

With tunnel routing the packet is encapsulated in VXLAN or Geneve first and encrypted second.

Each mode also needs support in the node's kernel ([system requirements](https://docs.cilium.io/en/v1.20/operations/system_requirements/)).

- **WireGuard** needs `CONFIG_WIREGUARD=m`.
- **IPsec** needs a longer list. For GCM-128-AES, check `CONFIG_XFRM=y`, `CONFIG_INET{,6}_ESP=m` and `CONFIG_CRYPTO_GCM=m` first.
- **ztunnel** needs iptables.

## What is encrypted and what is not

WireGuard and IPsec come first, because both stop at the node's edge.

- **Pod to pod on another node.** Encrypted, in both modes, also behind a ClusterIP Service. For a NodePort Service served by `kube-proxy`, the WireGuard page asks for node-to-node encryption.
- **Pod to pod on the same node.** Not encrypted. Both pages say of such packets: "This behavior is intended."
- **From or to a node.** Not encrypted by default, in both modes. The documentation counts a pod in the host network namespace as a node.
  - WireGuard has `encryption.nodeEncryption=true`, in a section titled "Node-to-Node Encryption (beta)". Nodes with the label `node-role.kubernetes.io/control-plane` opt out of it, so that a worker can always publish a new public key to the API server.
  - IPsec has no such switch: the agent's `encrypt-node` flag says "only supported with WireGuard, beta".
- **Leaving the cluster.** Not encrypted. Neither is a request from a client outside to a node.
- **The first packets to a new endpoint.** They can leave unencrypted. Until a node learns that an address belongs to an endpoint on another node, it "has to assume the destination IP address is outside of the cluster".

The documentation has two workarounds for those first packets. One is an egress policy that denies `reserved:world`, or allows only trusted addresses there. The other is strict mode, which turns plain-text pod traffic into drops. It has two switches.

- **Egress, on the sending node.** `encryption.strictMode.egress.enabled` takes a pod CIDR in `encryption.strictMode.egress.cidr`. It drops unencrypted packets between addresses in that CIDR.
  - It covers IPv4 only. For IPv6, use the egress policy.
  - With tunnel routing (the chart's default), or when node and pod CIDRs overlap, `allowRemoteNodeIdentities` beside it must also be `true`. That setting lets unencrypted traffic from or to a node's address through.
- **Ingress, on the receiving node.** `encryption.strictMode.ingress.enabled` drops pod traffic from the cluster that did not arrive through the WireGuard tunnel. The agent refuses to start with it under IPsec: `IPSec doesnt support strict ingress encryption.`

ztunnel has other rules. A namespace is enrolled with the label `io.cilium/mtls-enabled=true`, and a single pod cannot be. Traffic is encrypted only when both pods are in enrolled namespaces. That includes two pods on one node. Only TCP is redirected.

## Who holds the keys in each mode

In the WireGuard and IPsec modes, nodes hold the keys. A packet that decrypts on node B proves that it came from a node holding the right key. It says nothing about which pod sent it. A WireGuard key pair belongs to a node, and the IPsec secret is one value for the whole cluster.

Cilium's own [Mutual Authentication](https://docs.cilium.io/en/v1.20/network/servicemesh/mutual-authentication/mutual-authentication/) is deprecated: its page opens with "This feature has been deprecated and will be removed in Cilium v1.21." With it, the agents run a TLS handshake for two workloads with identities from SPIRE, outside the workloads' own connections, so it authenticates them and encrypts none of their traffic.

In the ztunnel mode, the proxy gets a certificate for each workload, under a SPIFFE ID ([Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/)) of this form:

```text
spiffe://<trust domain>/ns/<namespace>/sa/<service account>
```

The default certificate authority, `encryption.ztunnel.ca.type=internal`, is "for testing and evaluation only", and the page says the SPIRE integration "is in progress".

## WireGuard: a key pair per node

In WireGuard mode nobody creates a key. Each agent makes its own, and the API carries the public half.

1. The agent reads `cilium_wg0.key` from its state directory, `/var/run/cilium/state`. Only when the file is missing does it generate a private key and write it there, with mode `0600` ([`agent.go`](https://github.com/cilium/cilium/blob/v1.20.6/pkg/wireguard/agent/agent.go)).
2. It creates the device `cilium_wg0`, listening on port `51871`.
3. It publishes the public key in the annotation `network.cilium.io/wg-pub-key` on its own `CiliumNode` object.
4. Every other agent sees that object and adds a WireGuard peer: the public key, the node's address with port `51871`, and a list of allowed IPs.

The kernel uses the allowed IPs to find the peer for an outgoing packet. In native routing the agent fills the list with the addresses of the pods on that node and keeps it current. In tunnel routing the node's own addresses are enough, because what gets encrypted is the VXLAN or Geneve packet between nodes.

Only the public key leaves the node, and the documentation has no rotation procedure. It says a node generates a new key "after a node reboot or node re-provisioning". The other agents notice the changed annotation and replace the peer. WireGuard itself derives new session keys in a handshake that "occurs every few minutes" ([protocol description](https://www.wireguard.com/protocol/)).

## IPsec: one Secret for the cluster

In IPsec mode an administrator creates the key before installing. It is a Secret named `cilium-ipsec-keys` in Cilium's namespace, mounted in each agent pod at `/etc/ipsec`. Its data key has to be named `keys`, because the agent reads the file `/etc/ipsec/keys`. Its one line has this format, quoted from the documentation:

```text
key-id encryption-algorithms PSK-in-hex-format key-size
```

The documentation's example is `3+ rfc4106(gcm(aes))`, then 20 random bytes in hex, then `128`, and "any of the algorithms supported by Linux may be used".

- **The key ID** is a number from 1 to 15. It is also the SPI on the wire: a `3` here is `spi=0x00000003` in the opening capture.
- **The last field** is not a key size. The parser reads it as the length of the integrity check value (ICV) in bits and accepts `96`, `128` or `256`.

No pair of nodes uses the Secret's bytes directly. `computeNodeIPsecKey` in [`ipsec_linux.go`](https://github.com/cilium/cilium/blob/v1.20.6/pkg/datapath/linux/ipsec/ipsec_linux.go) hashes the secret with both nodes' IP addresses and both nodes' boot IDs. The result is the key for one direction between two nodes. A reboot changes a node's boot ID, so its keys change with it.

The addresses and boot IDs are in the `CiliumNode` objects. Whoever can read those and the Secret can compute every pair's key.

The documentation says the `+` after the key ID forces these per-tunnel keys. At `v1.20.6` the parser discards it: every key is derived.

The agent installs each key as an XFRM state: ESP in tunnel mode, with extended sequence numbers and a replay window of 1024. An XFRM policy per node selects the packets that use it.

A catch-all policy behind them blocks every outgoing packet that carries the encrypt mark, so nothing leaves "in plain text" while the agent replaces the others. Two kernel counters tell the drops apart:

- `XfrmOutPolBlock`: no per-node policy matched, and the catch-all dropped the packet.
- `XfrmOutNoStates`: a policy matched, and its state is missing.

### Rotating the key

A rotation replaces the Secret's one line with a new key under the next key ID. This is the [documentation's procedure](https://docs.cilium.io/en/v1.20/security/network/encryption-ipsec/#key-rotation), reflowed:

```bash
# Read the current key ID; 1 follows 15
KEYID=$(kubectl -n kube-system get secret cilium-ipsec-keys \
  -o go-template='{{.data.keys}}' | base64 -d | grep -oP '^\d+')
if [ "$KEYID" -ge 15 ]; then KEYID=0; fi

# Write a new key under the next ID, same algorithm and ICV length
KEY=$(dd if=/dev/urandom count=20 bs=1 2> /dev/null | xxd -p -c 64)
kubectl -n kube-system patch secret cilium-ipsec-keys \
  -p "{\"stringData\":{\"keys\":\"$((KEYID+1))+ rfc4106(gcm(aes)) $KEY 128\"}}"
```

![An IPsec key rotation from key ID 3 to 4 on two nodes, in the five steps listed below. Both agents start on SPI 3. Node A loads key 4, installs states for SPI 4 next to SPI 3 and publishes it; both nodes still send with 3, the smaller ID. Once node B has done the same, both send with 4. 5 to 6 minutes after loading key 4, each agent deletes its SPI 3 states and out policies. A warning box: if one node reaches step five before another reaches step two, XfrmInNoStates rises on the early node.](./images/cilium-enc-ipsec-key-rotation.svg)

*A sender uses the lower key ID until its peer has published the higher one.*

The steps, numbered as in the figure:

1. The Secret is patched. Kubernetes updates the mounted file "using an eventually-consistent approach" ([Secrets](https://v1-37.docs.kubernetes.io/docs/concepts/configuration/secret/)).
2. The agent's key watcher (`encryption.ipsec.keyWatcher`, default `true`) sees the file change. It waits a random time, up to a tenth of the rotation duration. Then it loads the key and installs states for the new key ID for every peer.
3. The agent writes the ID to `spec.encryption.key` of its `CiliumNode` and to the map `cilium_encrypt_state`. The node can now receive with the new key, and it still sends with the old one. A sender picks the smaller of its own key ID and the peer's (`get_min_encrypt_key`), and knows that 1 follows 15.
4. The other agents do the same. Once both ends of a pair have published the new ID, both send with it.
5. A timer runs every minute and deletes the states and outgoing policies of a key replaced more than `encryption.ipsec.keyRotationDuration` ago. The default is `5m`, so a node drops the old key 5 to 6 minutes after it loaded the new one.

A rotation is safe when every node finishes step 3 before the first node reaches step 5. The documentation says agents pick the change up "within 1 minute". It warns against rotating during an upgrade or downgrade. Each agent logs `Loaded IPsec keyfile` with the new SPI. This prints the key ID each node has published:

```bash
kubectl get ciliumnode \
  -o custom-columns=NODE:.metadata.name,KEY:.spec.encryption.key
```

Two things can upset a rotation:

- **A new ID lower than the old one**, except 1 after 15. The agent refuses only an unchanged key ID or a changed key length, so it accepts this one. The smaller ID wins: once one node publishes it, traffic with that node uses it before the other end holds the key.
- **An agent restart.** The cleanup clock is in memory, so its five minutes start again.

## What each mode takes from the MTU

Encryption adds headers, so pods have to send smaller packets. Cilium subtracts a fixed number of bytes per mode from the network's MTU, and the CNI plugin puts the result on the routes inside each pod.

![Bar chart: bytes Cilium v1.20.6 subtracts from a base MTU of 1500 for pod routes, for an IPv4 underlay and an IPsec key with a 128-bit ICV. No encryption: 0 bytes with native routing (route MTU 1500), 50 with VXLAN or Geneve (1450). IPsec: 77 (1423) and 127 (1373). WireGuard: 95 (1405) and 145 (1355).](./images/cilium-enc-mtu-overhead.svg)

*Computed from the constants in `pkg/mtu/mtu.go`. Not measured on a node.*

[`mtu.go`](https://github.com/cilium/cilium/blob/v1.20.6/pkg/mtu/mtu.go) calls each number "an approximation". The IPsec figure moves with the ICV length, the last field of the key line: 73 bytes for `96`, 77 for `128` and 93 for `256`.

## Turning it on

At install, two values turn a mode on. On a running cluster, WireGuard also needs an agent restart.

```bash
# IPsec only, first: the Secret, built as the documentation builds it
# With the Cilium CLI: cilium encrypt create-key --auth-algo rfc4106-gcm-aes
KEY=$(dd if=/dev/urandom count=20 bs=1 2> /dev/null | xxd -p -c 64)
kubectl create -n kube-system secret generic cilium-ipsec-keys \
  --from-literal=keys="3+ rfc4106(gcm(aes)) $KEY 128"

# The documentation's upgrade command with the two values, here for WireGuard
helm upgrade cilium oci://quay.io/cilium/charts/cilium \
  --version <VERSION> --namespace kube-system --reuse-values \
  --set encryption.enabled=true --set encryption.type=wireguard

# WireGuard only: restart the agents
kubectl -n kube-system rollout restart ds/cilium
```

The agent reads its options at start, and the chart's `rollOutCiliumPods` is `false`. A change that only touches the `cilium-config` ConfigMap leaves the running agents as they were. IPsec and ztunnel each add a Secret volume to the pod template, so the DaemonSet rolls by itself. The Secret has to exist first.

A misspelled mode fails without a message. The chart's ConfigMap template has one branch per mode and no `else`: `wiregaurd` sets none of the three options. This shows what the chart wrote:

```bash
kubectl -n kube-system get cm cilium-config -o yaml |
  grep -E 'enable-(ipsec|wireguard|ztunnel)'
```

## Checking that it is on

For WireGuard and IPsec the documentation gives one status command and one capture, run in a shell inside an agent pod. The blocks below are quoted from it, and each answers for one node.

For WireGuard, `cilium-dbg status | grep Encryption`:

```text
Encryption: Wireguard [cilium_wg0 (Pubkey: <..>, Port: 51871, Peers: 2)]
```

`Peers` is the number of nodes minus one. At `v1.20.6` the line also carries `NodeEncryption:` before the device name. An agent that runs without encryption prints the mode `Disabled`.

For IPsec, `cilium-dbg encrypt status`:

```text
Encryption: IPsec
Decryption interface(s): eth0, eth1, eth2
Keys in use: 4
Max Seq. Number: 0x1e3/0xffffffffffffffff
Errors: 0
```

- `Decryption interface(s)` "should have all native devices that may receive pod traffic".
- `Keys in use` "should be 2 per remote node per enabled IP family". It can double during a rotation.
- `Errors` is the sum of the kernel's XFRM error counters. Each nonzero counter is listed under it.

A capture differs per mode.

- **WireGuard.** `tcpdump -n -i cilium_wg0` shows the pods' packets in plain text, because that device is the inside of the tunnel. Seeing them there proves they take it. On the node's own interface the traffic is UDP to port `51871`.
- **IPsec.** `tcpdump -l -n -i eth0 esp` shows ESP between node addresses. Without the filter, the decrypted inner packet appears on the same interface next to the ESP packet. The documentation says this "**does not** indicate that encryption is not functioning correctly".
- **ztunnel.** `tcpdump -i eth0 port 15008` shows the connections between proxies.

## In production

After the install, the work is the firewall between nodes and, with IPsec, the rotation.

**How it is installed.** With the commands under "Turning it on". On a live cluster, strict ingress is a second step: add it once `Peers` is nodes minus one on every agent. Added earlier, it drops the plain-text pod traffic of nodes that still wait for their restart (read from the source, not reproduced).

**Choosing a mode.** WireGuard has no key to manage, and only it has node-to-node encryption and strict ingress. IPsec leaves the algorithm and the rotation to the administrator. The ztunnel mode is beta.

**What the network has to allow.** UDP port `51871` between all nodes for WireGuard, and ESP for IPsec: "AWS Security Groups doesn't allow ESP traffic by default". With the L7 proxy on, IPsec also requires `--dnsproxy-enable-transparent-mode=true`.

**Rotation.** Rotate an IPsec key on every cluster of a Cluster Mesh, and raise `encryption.ipsec.keyRotationDuration` when the change needs more than five minutes to reach all agents.

**What it costs.** MTU bytes and CPU. On the [benchmark page](https://docs.cilium.io/en/v1.20/operations/performance/benchmark/), WireGuard reaches "a higher maximum throughput" than IPsec, and needs more CPU for the same throughput. IPsec decryption "is limited to a single CPU core per IPsec tunnel".

**What it cannot do.** WireGuard and IPsec give no workload an identity and leave traffic on one node in plain text; ztunnel is the exception, for enrolled namespaces. No mode encrypts traffic that leaves the cluster. The pages add:

- **IPsec** is not supported when Cilium is chained on another CNI plugin, with host policies, or beyond 65535 nodes.
- **WireGuard** has to run on every cluster of a Cluster Mesh. Even with node-to-node encryption, north-south load balancer traffic that one node forwards to another stays unencrypted in two cases:
  - under XDP acceleration;
  - under Direct Server Return outside Geneve dispatch mode.
- **The ztunnel mode** breaks L4 network policy except for port 15008, and is not compatible with Cluster Mesh.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Which agent runs on which node
kubectl -n kube-system get pods -l k8s-app=cilium -o wide

# The log lines quoted below, from one agent
kubectl -n kube-system logs <cilium pod> | grep -iE 'ipsec|wireguard'

# A shell in one agent pod
kubectl -n kube-system exec -ti <cilium pod> -- bash

# Inside: the mode, and for IPsec the keys in use and the XFRM errors
cilium-dbg encrypt status

# Inside: the kernel's XFRM counters, every Xfrm... name below
cat /proc/net/xfrm_stat

# Inside: WireGuard peers with their allowed IPs and last handshake
cilium-dbg debuginfo --output json | jq .encryption

# Inside: packets the eBPF programs dropped, with the reason
cilium-dbg monitor --type drop
```

- **IPsec: the agent pods never start.**
  - The Secret is missing or in another namespace, and "None of a Pod's containers will start until all non-optional Secrets are available".
  - The agent never ran: look at the pod's Events, not its log.
- **IPsec: the agent starts and exits.**
  - The Secret's data key is not `keys`.
  - The key line does not parse. The messages name the field, for example `zero is not a valid key ID`.
  - The agent refuses the configuration, for example `IPSec cannot be used with the host firewall.`
- **IPsec: a rotation has no effect.**
  - The agent logs `Failed to load IPsec keyfile` and keeps the old key. Two causes: `changing IPSec keys requires incrementing the key id`, and `key length must not change`, where the length is the last field of the key line.
- **IPsec: `XfrmInStateProtoError` rises.**
  - The kernel's example is "SA key is wrong".
  - One cause is the mistake above: the key changed and the key ID did not. A running agent refuses that line. An agent that starts later has no key to compare with and accepts it.
  - The other cause is two ends that disagree on the anti-replay sequence number.
  - The documentation's fix for both is another rotation, done properly.
- **IPsec: `XfrmInNoStates` rises after a rotation.**
  - The kernel's meaning is "No state is found" ([XFRM proc](https://docs.kernel.org/networking/xfrm/xfrm_proc.html)). An agent removed the old key before another agent had the new one.
  - It also rises for a short time after a node reboots, together with `XfrmOutNoStates`.
- **IPsec: `XfrmOutPolBlock` rises.**
  - The catch-all policy dropped packets "that would have otherwise left the node in plain-text".
- **IPsec: drops with reason `No node ID found`.**
  - A node is new or was deleted, and the `CiliumNode` change has not reached this agent. The drops stop once it does.
- **IPsec: two nodes lose each other for good after a control plane outage.**
  - XFRM states are stale and the anti-replay counters are out of step. The documentation's fix is a key rotation.
- **WireGuard: the status still says `Disabled` after the Helm upgrade.**
  - The agents were not restarted, or `encryption.type` is misspelled.
- **WireGuard: the agent does not start.**
  - The kernel has no WireGuard. The error starts with `WireGuard not supported by the Linux kernel`.
  - Another process holds port `51871`.
- **WireGuard: no traffic between two nodes.**
  - The peer's `public-key` on one node is not the other node's own key, or `allowed-ips` lacks the pod's address.
  - The agent logs `Failed to update WireGuard configuration for peer`.
  - A firewall blocks UDP `51871`.
- **WireGuard: slow traffic under CNI chaining.**
  - Pod routes keep the larger MTU and packets fragment. Set `cni.enableRouteMTUForCNIChaining` to `true`.
- **Strict mode: drops with reason `Traffic is unencrypted`.**
  - On egress, the node had not yet learned the destination pod. On ingress, the sending node does not run WireGuard yet.

## Where each reader goes next

The next step depends on whether nodes or workloads have to prove who they are.

- **Platform teams.** Alert on the `cilium_ipsec_xfrm_error` metric before the first rotation. For identities that belong to workloads, read [Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/).
- **CKS candidates.** Practice both modes on a `kind` cluster with the two documentation pages open: the Secret, the Helm values, the restart, the status command and the capture. Then do the same for the other tool on the curriculum line: [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/).
- **Application teams.** Treat traffic to a pod on the same node as plain text, and keep TLS in the application where the data requires it. For a certificate per workload without changing the application, read what running a mesh takes: [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/#in-production).

The names in this post were checked against Cilium `v1.20.6` (documentation, Helm chart, agent and eBPF sources), the Kubernetes v1.37 documentation, the kernel's XFRM documentation and the WireGuard protocol page on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. Two scripts ran in a Linux container, on source text only. One computed the route MTUs from `pkg/mtu/mtu.go`. The other checked WireGuard and IPsec values against the chart's schema. Every block of command output is quoted from the Cilium documentation. If Cilium behaves differently from what is described, I'd like to hear about it on the Cilium Slack, which the project's README links at `slack.cilium.io`.
