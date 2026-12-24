---
title: "Inside pod networking on a cloud"
description: "How pods get addresses a cloud's network can deliver: what CNI is and who calls it, how a Node becomes Ready, where pod CIDRs come from, the three models (cloud routes, an overlay, addresses from the cloud's network), and what to check when a Node stays NotReady or pods cannot reach another node."
pubDate: 2026-12-24T08:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 4
---

A cluster with no pod network shows it on every Node. `kubectl get nodes` reports `NotReady`, and each Node's `Ready` condition carries this:

```yaml
- type: Ready
  status: "False"
  reason: KubeletNotReady
  message: >-
    container runtime network not ready: NetworkReady=false
    reason:NetworkPluginNotReady message:Network plugin returns error:
    cni plugin not initialized
```

Pods on the host network start. Every other pod waits, CoreDNS included. The second failure is quieter: Nodes are `Ready`, two pods on one node reach each other, and a pod on another node times out. The first means no CNI config reached the node. The second means the cloud's network does not know where the pod addresses live.

[The overview post](/blog/upstream-kubernetes-on-a-cloud/) lists the pod network as the one component no Kubernetes SIG ships. This post opens it up, for three readers:

- **Platform teams** choosing a pod network for each cloud they port to, and living with what that choice does to subnet sizing and load balancers.
- **Neoclouds** deciding whether to reuse an overlay, implement routes, or hand out addresses from their own network.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who run one of the three models and need the upstream code path under it.

Everything below was read from CNI spec `1.1.0` (`containernetworking/cni` `v1.3.1`), containerd `v2.4.4`, Kubernetes `v1.38.0`, `k8s.io/cloud-provider` `v0.38.0` and the plugin versions named in each section.

## What Kubernetes asks of the network

Two rules of the Kubernetes [network model](https://kubernetes.io/docs/concepts/services-networking/) matter here. Each pod gets "its own unique cluster-wide IP address". All pods can communicate with all other pods, on the same node or another, "directly, without the use of proxies or address translation (NAT)".

A cloud's network does not provide that by default. It knows the addresses on each instance's network interfaces and nothing else. A packet that leaves node A for a pod on node B carries a destination no instance owns, so the cloud has nowhere to send it. AWS also has to be told to let the instance take such traffic. A comment in `CreateRoute` in `cloud-provider-aws` reads "On AWS, this requires turning source-dest checks off".

There are three ways to close the gap. They differ in what the cloud's network sees on the wire.

![Three pod network models in columns. Routes: pods use the Node's pod CIDR and the cloud controller manager adds one cloud route per Node. Overlay: the pod packet travels inside a node-to-node VXLAN packet and the cloud learns nothing about pods. Cloud addresses: each pod gets a subnet address attached to the instance.](./images/pod-network-three-models.svg)

*The same pod-to-pod packet under each model. The addresses are examples.*

## CNI and who calls it

The Container Network Interface (CNI) is a specification with libraries and reference plugins. It is a CNCF project, and neither `containernetworking/cni` nor `containernetworking/plugins` appears in the Kubernetes `sigs.yaml`. The spec defines a config format and a protocol: a runtime executes a plugin binary, passes parameters in environment variables and config on stdin, and reads a JSON result from stdout.

The runtime here is the container runtime. The kubelet has had no CNI code since v1.24, when [its `--cni-bin-dir` and `--network-plugin` flags were removed](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/). It calls `RunPodSandbox` over CRI and containerd does the rest.

![Call path for one pod. The kubelet calls RunPodSandbox over CRI. containerd reads the first config file in /etc/cni/net.d and executes the plugin it names from /opt/cni/bin with CNI_COMMAND=ADD. The plugin delegates address allocation to an IPAM plugin or daemon and returns the address as JSON on stdout.](./images/pod-network-cni-call-path.svg)

*One `ADD`, from the kubelet to the address.*

containerd's CRI plugin ships with these defaults (`docs/cri/config.md`):

```text
[plugins.'io.containerd.cri.v1.runtime'.cni]
  bin_dirs = ['/opt/cni/bin']
  conf_dir = '/etc/cni/net.d'
  max_conf_num = 1
  conf_template = ''
```

It reads the files in `conf_dir` that end in `.conf`, `.conflist` or `.json`, sorts them by name, and with `max_conf_num = 1` loads the first. Two plugins that both install a config leave the node on whichever file name sorts first.

This is a complete config for a node whose pod CIDR is `10.244.1.0/24`. It is containerd's `contrib/gce/cni.template` with the range filled in:

```json
{
  "name": "k8s-pod-network",
  "cniVersion": "1.0.0",
  "plugins": [
    {
      "type": "ptp",
      "mtu": 1460,
      "ipam": {
        "type": "host-local",
        "ranges": [[{"subnet": "10.244.1.0/24"}]],
        "routes": [{"dst": "0.0.0.0/0"}]
      }
    },
    {
      "type": "portmap",
      "capabilities": {"portMappings": true}
    }
  ]
}
```

Each `type` is the name of a binary in `bin_dirs`. `ptp` creates a veth pair. Its `ipam` block names a second binary that `ptp` runs itself: `host-local` picks a free address in the range and records it under `/var/lib/cni/networks`. `portmap` maps `hostPort` entries.

The environment variable `CNI_COMMAND` selects the operation. Spec `1.1.0` documents six:

- **`ADD`** and **`DEL`** attach a pod's network namespace and detach it.
- **`CHECK`** asks whether an earlier attachment is still intact.
- **`GC`** carries the list of attachments that still exist, so the plugin can release the rest. The spec's example is IPAM reservations for attachments that are gone.
- **`STATUS`** asks whether the plugin can serve an `ADD` right now.
- **`VERSION`** reports the spec versions the plugin supports.

## How a Node becomes `Ready`

A Node's `Ready` condition depends on the pod network through one field of one CRI call. Every 5 seconds the kubelet calls the runtime's `Status` and reads the `NetworkReady` condition from the answer. containerd returns `false` with reason `NetworkPluginNotReady` while it has no CNI config loaded, and `cni plugin not initialized` is its error for an empty `conf_dir`. The kubelet copies the text into the Node's `Ready` condition.

containerd watches `conf_dir` with `fsnotify` and reloads when a file is written, renamed or removed. The kubelet's next poll picks the change up, with no restart of anything. For a config at `cniVersion` `1.1.0` or later, each check also runs the plugin's `STATUS`, so a plugin can report itself not ready.

![Sequence for one new Node. The kubelet registers it with Ready=False. Node IPAM sets spec.podCIDRs. The cloud controller manager creates a route and sets NetworkUnavailable=False. The kubelet passes the pod CIDR to containerd, a conflist appears in /etc/cni/net.d, the runtime reports NetworkReady=true and the kubelet posts Ready=True.](./images/pod-network-node-ready.svg)

*A Node coming up under the routes model. With a CNI DaemonSet, steps 3 and 4 belong to the plugin, and step 7 is its init container.*

Two things can write the file:

- **A DaemonSet.** Flannel's manifest runs an init container, `install-cni`, that copies `10-flannel.conflist` into the host's `/etc/cni/net.d`. The AWS VPC CNI's entrypoint waits for its IPAM daemon to answer before it copies `10-aws.conflist`, so the Node is not `Ready` until addresses can be handed out.
- **containerd.** With `conf_template` set, containerd renders the template when the kubelet passes it the Node's pod CIDR in the CRI call `UpdateRuntimeConfig`, and writes `10-containerd-net.conflist`. No DaemonSet is involved, which fits the routes model.

A DaemonSet that installs the pod network has to start on a Node that is still `NotReady`. Flannel's sets `hostNetwork: true` and tolerates every `NoSchedule` taint. The kubelet starts host-network pods while the network is not ready and holds the rest back with a `NetworkNotReady` event.

## Where pod CIDRs come from

Two of the three models give each Node its own range of pod addresses, recorded in `node.spec.podCIDRs` (and the older single-value `spec.podCIDR`). In a cluster the kubelet does not choose it. The node IPAM controller in `kube-controller-manager` does, and it is off by default:

- **`--allocate-node-cidrs`**: default `false`.
- **`--cluster-cidr`**: the range for all pods. Required once the first flag is on.
- **`--node-cidr-mask-size`**: the size of each Node's slice. Default 24 for IPv4 and 64 for IPv6. A dual-stack cluster uses `--node-cidr-mask-size-ipv4` and `--node-cidr-mask-size-ipv6`.
- **`--cidr-allocator-type`**: default `RangeAllocator`.

`kubeadm` sets the first two from `networking.podSubnet` (`kubeadm init --pod-network-cidr`). The two sizes together are a limit on Nodes: `10.244.0.0/16` cut into `/24` slices is 256 of them. The Node after that gets a `CIDRNotAvailable` event and no range.

At v1.38 `RangeAllocator` is the only type `kube-controller-manager` accepts. `CloudAllocator` is still defined, and asking for it fails at startup:

```text
--cidr-allocator-type is set to 'CloudAllocator' but cloud provider is not configured
```

The cloud allocators left with the rest of the cloud code. GCP's CCM registers a `node-ipam-controller`, and its `CloudAllocator` does not choose a range. It reads the alias IP range the instance already has on its network interface and copies it into `spec.podCIDRs`. It finds the instance by `spec.providerID`, so it works only after [the CCM's node controller](/blog/inside-the-cloud-controller-manager/) has initialized the Node.

Not every plugin reads the field. Cilium's default IPAM mode has its operator assign per-Node ranges in `CiliumNode` objects, and its docs give the reason: the mode "does not depend on Kubernetes being configured to hand out per-node PodCIDRs". The AWS VPC CNI has no per-Node range at all.

## Model 1: routes in the cloud's route table

Under this model pods use addresses from the Node's range with no encapsulation, and the cloud is told which instance sits behind each range. The CCM's `node-route-controller` does the telling through three provider methods:

```go
type Routes interface {
	ListRoutes(ctx context.Context, clusterName string) ([]*Route, error)
	CreateRoute(ctx context.Context, clusterName string, nameHint string,
		route *Route) error
	DeleteRoute(ctx context.Context, clusterName string, route *Route) error
}

type Route struct {
	Name                string
	TargetNode          types.NodeName
	EnableNodeAddresses bool
	TargetNodeAddresses []v1.NodeAddress
	DestinationCIDR     string
	Blackhole           bool
}
```

The controller starts when `--configure-cloud-routes` is `true` (the default) and the provider's `Routes()` returns `true`. It takes the pod range from `--cluster-cidr`. One pass does this:

1. `ListRoutes`.
2. `CreateRoute` for each CIDR in a Node's `spec.podCIDRs` that has no route, with the Node's UID as `nameHint`. At most 200 route calls are in flight at once.
3. `DeleteRoute` for each route inside the cluster CIDR whose Node or CIDR is gone, and for each one the provider flags `Blackhole`.
4. Patch each Node's `NetworkUnavailable` condition: `False` with reason `RouteCreated` when all its routes exist, `True` with reason `NoRouteCreated` when a create failed.

`kube-controller-manager` turns `NetworkUnavailable=True` into the `NoSchedule` taint `node.kubernetes.io/network-unavailable`. The kubelet at v1.38 does not write this condition, so a new Node has none until the route controller's first pass. A provider that wants new Nodes held back sets it itself, as Azure's `cloud-node-manager` does with `--wait-routes=true`.

By default a pass runs every `--route-reconciliation-period` (default 10s), and each pass lists every route. A feature gate from [KEP-5237](https://kep.k8s.io/5237), beta and off by default in v1.38, swaps the timer for Node events (a Node added or deleted, a change to its `spec.podCIDRs` or addresses):

```text
CloudControllerManagerWatchBasedRoutesReconciliation
```

What `CreateRoute` does is the provider's business:

- **AWS** (`cloud-provider-aws` `v1.38.0`) turns off the instance's source/destination check, then adds a route to the one route table tagged for the cluster, or the one named by `RouteTableID` in the cloud config. The [VPC quota](https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html) is 500 routes per table, adjustable to 1,000. That is the Node ceiling.
- **GCP** inserts a `compute.Route` with the instance as `NextHopInstance` and priority 1000.
- **Azure** (`cloud-provider-azure` `v1.37.7`) writes to the route table named by `routeTableName`. AKS calls the result kubenet and retires it on 31 March 2028. [Its docs](https://learn.microsoft.com/azure/aks/configure-kubenet) give the ceiling: "a maximum of 400 routes in a UDR, so you can't have an AKS cluster larger than 400 nodes".
- **OCI** returns `false` from `Routes()`, so this model is not on offer there.

## Model 2: an overlay

An overlay hides pod addresses from the cloud. The CNI plugin on node A wraps each pod packet in a UDP packet addressed to node B, and node B unwraps it. The cloud sees node-to-node traffic only, so the CCM runs with `--configure-cloud-routes=false`.

Flannel `v0.29.0` is the plain case. `flanneld` runs as a DaemonSet with `--kube-subnet-mgr`, takes its Node's `spec.podCIDR` as its subnet, and learns the other Nodes' ranges and addresses from the API. Without a range it logs `node <NODE_NAME> pod cidr not assigned`. Its ConfigMap sets `"Network": "10.244.0.0/16"` and `"Backend": {"Type": "vxlan"}`.

Four details decide whether it works on a given cloud:

- **The port.** VXLAN on Linux defaults to UDP 8472 and VNI 1. The cloud's firewall or security group has to allow that port between Nodes.
- **The MTU.** VXLAN adds 50 bytes to every packet. Flannel subtracts them from the node interface's MTU and writes the result to `/run/flannel/subnet.env` (`FLANNEL_MTU=1450` on a 1500-byte network). A pod interface that ignores the overhead produces packets too big for the underlay once wrapped.
- **Trust.** Flannel's docs say the `vxlan` backend does "not authenticate or encrypt traffic between nodes", so the same firewall rule keeps other hosts out of the overlay.
- **The condition.** Once up, `flanneld` patches `NetworkUnavailable=False` with reason `FlannelIsUp`.

Cilium `v1.20` also defaults to encapsulation: VXLAN on 8472/UDP, or Geneve on 6081/UDP.

The cost beyond the MTU is reach. The cloud cannot deliver a packet to a pod address, so nothing outside the Nodes talks to a pod directly.

## Model 3: addresses from the cloud's network

Here the plugin asks the cloud for addresses from the instance's own subnet and attaches them to the instance. The cloud's network delivers pod traffic like any other, with no route to add and no tunnel.

The AWS VPC CNI (`aws/amazon-vpc-cni-k8s` `v1.23.4`) is a CNI plugin and a per-node daemon, `ipamd`. The daemon attaches extra elastic network interfaces (ENIs) to the instance and keeps their secondary IPs in a warm pool. `WARM_ENI_TARGET`, default `1`, keeps one spare ENI's worth. On `ADD` the plugin asks `ipamd` for an address over gRPC, so a pod start does not wait on the EC2 API. Three limits follow:

- **Pods per Node.** An instance type allows a fixed number of ENIs and of addresses on each. The repo's `misc/eni-max-pods.txt` gives the formula `# of ENI * (# of IPv4 per ENI - 1) + 2`. An `m5.large` has 3 ENIs with 10 addresses each, which makes 29. The kubelet's default `maxPods` is 110, so the kubelet has to be given the lower number.
- **Prefix delegation.** `ENABLE_PREFIX_DELEGATION` (default `false`) assigns `/28` prefixes in place of single addresses. A prefix goes back to the VPC only when all 16 of its addresses are free.
- **The subnet.** Every pod uses a VPC address. `ipamd` names the EC2 error for a full subnet: `InsufficientFreeAddressesInSubnet`.

Azure's plugins come from `Azure/azure-container-networking` (`v1.9.8`): `azure-vnet` with the IPAM plugin `azure-vnet-ipam`. Per its docs the addresses "need to be pre-allocated from Azure VNET to each container host's network interface". AKS's Azure CNI Overlay is not model 2 despite the name. Each node gets a `/24` from a private range, and [the AKS docs](https://learn.microsoft.com/azure/aks/concepts-network-azure-cni-overlay) say there is "no need to provision custom routes on the cluster subnet or use an encapsulation method". Azure's network does the routing.

On GCP the pod range is an alias IP range on the instance's interface. The CCM's part is the copy described earlier, and the condition it sets says what the alias replaces: `NetworkUnavailable=False`, message `NodeController create implicit route`.

## What the choice changes elsewhere

The pod network model reaches into most of the other components in this series.

- **Machines.** `kubeadm` installs no pod network, and [its docs](https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/) leave the add-on to the operator. [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) covers the rest of the node's bring-up.
- **The CCM.** The route controller is one of [the CCM's four controllers](/blog/inside-the-cloud-controller-manager/). A CNI DaemonSet has to tolerate the CCM's `uninitialized` taint, or the pod network waits for the CCM on every new Node.
- **Load balancers.** Model 3 gives pods addresses the cloud treats like instance addresses, which a load balancer needs before it can use pods as backends. An overlay rules that out. [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/) covers what each provider targets.
- **Control plane to pods.** A `kube-apiserver` outside an overlay has no path to a pod address, so webhooks served from pods time out. [The API server network proxy](/blog/inside-the-apiserver-network-proxy/) dials from an agent inside the node network.
- **Capacity.** A new Node needs a free slice of `--cluster-cidr` and a free route under model 1, and free subnet addresses under model 3. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers how an autoscaler decides what fits.

`NetworkPolicy` and `kube-proxy` replacement often ship in the same DaemonSet as the pod network. They are separate jobs and this post does not cover them.

## What a new cloud has to write

A neocloud picks one of the three models for its offering, and the amount of code differs a lot.

- **Nothing.** An overlay plugin runs unchanged on any network that carries UDP between instances. Open the tunnel port, set `--configure-cloud-routes=false`, and turn on `--allocate-node-cidrs` if the plugin reads `spec.podCIDRs`.
- **`Routes`.** Three methods, for a network whose route API accepts an instance as next hop. `ListRoutes` gets the cluster name so it can filter, because the controller deletes any route inside `--cluster-cidr` that matches no Node. A route whose instance is gone should come back flagged `Blackhole`. Expect a `ListRoutes` call every 10 seconds.
- **An IPAM daemon.** The VPC CNI is the shape to copy: a daemon per node that holds a warm pool from the cloud's API, and a small plugin that asks it. Publish the per-instance pod limit, because the kubelet needs it.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# What does the kubelet say about the network?
kubectl get node <node> \
  -o jsonpath='{.status.conditions[?(@.type=="Ready")].message}'

# Which Nodes have a pod CIDR?
kubectl get nodes -o custom-columns='NAME:.metadata.name,CIDRS:.spec.podCIDRs'

# What is NetworkUnavailable, and which reason does it carry?
kubectl get node <node> \
  -o jsonpath='{.status.conditions[?(@.type=="NetworkUnavailable")]}'

# On the node: which CNI config did containerd load, and did the load fail?
crictl info | grep -E 'lastCNILoadStatus|cniconfig'
```

- **Every Node `NotReady`, `cni plugin not initialized`.** No config file is in `/etc/cni/net.d`. The DaemonSet that writes it is not running: check its tolerations and `hostNetwork`.
- **Pods stuck in `ContainerCreating` with `FailedCreatePodSandBox`.** The config loaded and `ADD` failed. The event carries the plugin's error after containerd's `failed to setup network for sandbox`. From `host-local`, `no IP addresses available in range set` means the Node's range is used up. Its reservations are files under `/var/lib/cni/networks`. From the VPC CNI the error contains `failed to assign an IP address`.
- **Nodes without `spec.podCIDRs`.** `--allocate-node-cidrs` is off, or the range is spent and the Node has a `CIDRNotAvailable` event.
- **Nodes `Ready`, cross-node pod traffic fails, model 1.** Look for `FailedToCreateRoute` events on the Node and `NetworkUnavailable=True` with reason `NoRouteCreated`. If the CCM logs `Will not configure cloud provider routes`, the controller is off.
- **The same, model 2.** The tunnel port is blocked between Nodes, or the pod MTU ignores the overhead.
- **A CCM that fails to start with a `Routes` provider.** `--configure-cloud-routes` defaults to `true` and the controller cannot parse an empty `--cluster-cidr`. Set the range or turn the controller off.

The route controller counts its passes in one alpha metric, with `trigger` and `outcome` labels:

```text
route_controller_route_sync_total
```

## Where each reader goes next

All three models satisfy the same two rules, and what to do next depends on whether the reader is choosing a model, building one or operating one.

- **Platform teams.** Write down, per cloud, which model runs, where `--cluster-cidr` and the per-Node mask are set, and the pod limit per instance type. Then read [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/), because the model decides what a load balancer can target.
- **Neoclouds.** Start with an overlay and `--configure-cloud-routes=false`. Implement `Routes` when customers need pod addresses the rest of the network can reach. It goes in the same provider package as the rest of [the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Hyperscaler engineers.** The shared code under every model is the kubelet's `Status` poll, the runtime's CNI loader and, for routes, one controller in `k8s.io/cloud-provider`. KEP-5237 changes that controller's trigger, so check the gate at the next dependency bump. [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/) covers the other half of reaching pods.

The names in this post were checked against `containernetworking/cni` `v1.3.1`, `containernetworking/plugins` `v1.10.0`, containerd `v2.4.4`, `go-cni` `v1.1.14`, Kubernetes `v1.38.0`, `k8s.io/cloud-provider` `v0.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904`, Flannel `v0.29.0`, Cilium `v1.20.6`, `amazon-vpc-cni-k8s` `v1.23.4` and `azure-container-networking` `v1.9.8` on 2026-12-24. Nothing here was run on a live cluster for this post. If a CNI plugin or a provider's route code behaves differently from what is described, I'd like to hear about it in `#sig-network` on Kubernetes Slack.
