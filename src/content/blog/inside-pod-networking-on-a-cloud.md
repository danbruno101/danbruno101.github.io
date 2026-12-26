---
title: "Inside pod networking on a cloud"
description: "How pods get addresses a cloud's network can deliver: what CNI is and who calls it, how a Node becomes Ready, where pod CIDRs come from, the three models (cloud routes, an overlay, addresses from the cloud's network), and what to check when a Node stays NotReady or pods cannot reach another node."
pubDate: 2026-12-24T08:00:00Z
updatedDate: 2026-12-26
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

Host-network pods start if they are static pods or tolerate the `not-ready` taint. Everything else stays `Pending`, CoreDNS included. The second failure is quieter: Nodes are `Ready`, two pods on one node reach each other, and a pod on another node times out. The first means the container runtime has no usable CNI config. The second means the cloud's network does not know where the pod addresses live.

[The overview post](/blog/upstream-kubernetes-on-a-cloud/) lists the pod network as the one component no Kubernetes SIG ships. Three readers come to it with different questions:

- **Platform teams** choosing a pod network for each cloud they port to.
- **Neoclouds** deciding whether to reuse an overlay, implement routes, or hand out addresses from their own network.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who need the upstream code path under the model they run.

Everything below was read from CNI spec `1.1.0` (`containernetworking/cni` `v1.3.1`), containerd `v2.4.4`, Kubernetes `v1.38.0`, `k8s.io/cloud-provider` `v0.38.0` and the plugin versions named in each section.

## What Kubernetes asks of the network

Two rules of the Kubernetes [network model](https://kubernetes.io/docs/concepts/services-networking/) matter here. Each pod gets "its own unique cluster-wide IP address". All pods can communicate with all other pods, on the same node or another, "directly, without the use of proxies or address translation (NAT)".

A cloud's network does not provide that by default. It knows the addresses on each VM's network interfaces and nothing else. A packet that leaves node A for a pod on node B carries a destination no VM owns, so the cloud has nowhere to send it.

There are three ways to close the gap, and they differ in what the cloud's network sees on the wire. Model 1 has the cloud controller manager (CCM) add one cloud route per Node. Model 2 hides pod packets inside node-to-node packets. Model 3 gives pods addresses the cloud has attached to the VM.

![Three pod network models in columns. Routes: pods use the Node's pod CIDR and the cloud controller manager adds one cloud route per Node. Overlay: the pod packet travels inside a node-to-node VXLAN packet and the cloud learns nothing about pods. Cloud addresses: each pod gets a subnet address attached to the VM.](./images/pod-network-three-models.svg)

*The same pod-to-pod packet under each model. The addresses are examples.*

## CNI and who calls it

The Container Network Interface (CNI) is a specification with libraries and reference plugins. It is a CNCF project, and neither `containernetworking/cni` nor `containernetworking/plugins` appears in the Kubernetes `sigs.yaml`. The spec defines a config format and a protocol: a runtime executes a plugin binary, passes parameters in environment variables and config on stdin, and reads a JSON result from stdout.

The runtime here is the container runtime. The kubelet has had no CNI code since v1.24, when [its `--cni-bin-dir` and `--network-plugin` flags were removed](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/). It calls `RunPodSandbox` over CRI and containerd does the rest.

![Call path for one pod. The kubelet calls RunPodSandbox over CRI. containerd takes the config it loaded from the first file in /etc/cni/net.d and executes each plugin it names from /opt/cni/bin with CNI_COMMAND=ADD and the pod's name in CNI_ARGS. The plugin delegates address allocation to an IPAM plugin or daemon and returns the address as JSON on stdout.](./images/pod-network-cni-call-path.svg)

*One `ADD`, from the kubelet to the address.*

containerd's CRI plugin has seven CNI settings (`docs/cri/config.md`). These four, shown with their defaults, decide which config is used:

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

Each `type` is the name of a binary in `bin_dirs`. `ptp` creates a veth pair. Its `ipam` block names a second binary that `ptp` runs itself. `host-local` picks a free address in the range and records it under `/var/lib/cni/networks/<name>`, here `k8s-pod-network`. `portmap` maps `hostPort` entries, which its `capabilities` line asks the runtime to pass in. `mtu` is that template's value, not a default: set it to what the node network carries.

The environment variable `CNI_COMMAND` selects the operation. Spec `1.1.0` defines six:

- **`ADD`** attaches a pod's network namespace, in `RunPodSandbox`.
- **`DEL`** detaches it, at sandbox teardown.
- **`STATUS`** asks whether the plugin can serve an `ADD` right now.
- **`CHECK`** asks whether an earlier attachment is still intact.
- **`GC`** lists the attachments that still exist so the plugin can release the rest.
- **`VERSION`** reports the spec versions a plugin supports.

containerd `v2.4.4` sends only `ADD`, `DEL` and `STATUS`. `go-cni` `v1.1.14` has no `GC` method, so a plugin cannot count on `GC` to release leaked addresses. `STATUS` runs inside every CRI `Status` call, once per plugin in the list, when the list's `cniVersion` is `1.1.0` or later, so never for the `1.0.0` config above.

The pod's identity reaches the plugin in `CNI_ARGS`, where containerd sets `K8S_POD_NAMESPACE`, `K8S_POD_NAME` and `K8S_POD_UID`. A cloud's IPAM daemon can use them: the AWS VPC CNI forwards the name and namespace to its daemon with every request.

## Where pod CIDRs come from

Models 1 and 2 give each Node its own range of pod addresses, recorded in `node.spec.podCIDRs` (and the older single-value `spec.podCIDR`). Some model 3 setups do too. In a cluster the kubelet does not choose the range. The node IPAM controller in `kube-controller-manager` does, and it is off by default:

- **`--allocate-node-cidrs`**: default `false`.
- **`--cluster-cidr`**: the range for all pods. Required once the first flag is on.
- **`--node-cidr-mask-size`**: the size of each Node's slice. Default 24 for IPv4 and 64 for IPv6. A dual-stack cluster uses `--node-cidr-mask-size-ipv4` and `--node-cidr-mask-size-ipv6`.
- **`--cidr-allocator-type`**: default `RangeAllocator`.

`kubeadm` sets the first two from `networking.podSubnet` (`kubeadm init --pod-network-cidr`). The two sizes together are a limit on Nodes: `10.244.0.0/16` cut into `/24` slices is 256 of them. The Node after that gets a `CIDRNotAvailable` event and no range.

At v1.38 `RangeAllocator` is the only type `kube-controller-manager` accepts. `CloudAllocator` is still defined, and asking for it fails at startup:

```text
--cidr-allocator-type is set to 'CloudAllocator' but cloud provider is not configured
```

The cloud allocators left with the rest of the cloud code. GCP's CCM registers a `node-ipam-controller`, and its `CloudAllocator` does not choose a range. It reads the alias IP range the VM already has on its network interface and copies it into `spec.podCIDRs`. It finds the VM by `spec.providerID`, so it works only once the kubelet or the CCM's `cloud-node-controller` has [written that field](/blog/inside-the-cloud-controller-manager/). Azure's CCM carries a `node-ipam` controller with both allocator types, started by the CCM's own `--allocate-node-cidrs`.

Not every plugin reads the field. Cilium's default IPAM mode has its operator assign per-Node ranges in `CiliumNode` objects, and the AWS VPC CNI has no per-Node range at all.

## How a Node becomes `Ready`

A Node's `Ready` condition depends on the pod network through one field of one CRI call. The kubelet calls the runtime's `Status` and reads the `NetworkReady` condition from the answer. containerd returns `false` with reason `NetworkPluginNotReady` and the error `cni plugin not initialized` whenever it has no usable config loaded. The kubelet copies the text into the Node's `Ready` condition.

"No usable config" covers more than an empty directory. containerd wants two networks loaded: its built-in `cni-loopback` and one from `conf_dir`. Every load starts from nothing, adds loopback and returns at the first file that fails, so a broken `00-test.conf` blocks a valid `10-flannel.conflist`. The reason stays on the node, in `lastCNILoadStatus` from `crictl info`, which contains one of these:

```text
no network config found in /etc/cni/net.d
failed to load CNI config list file <file>: <parse error>
network type not found in <file>
```

The kubelet polls `Status` every 5 seconds. For its first 120 seconds, while the Node is not yet `Ready`, a second loop polls every 100 ms and patches the Node as soon as the answer turns good. Later, allow up to 5 seconds for the poll and up to 10 more for the node status sync. With a `1.1.0` config every poll runs `STATUS`, so it has to be cheap.

containerd watches `conf_dir` with `fsnotify` and reloads on a write, a rename or a remove, with no restart of anything. It ignores create events, and on Linux a file moved in from another directory arrives as a create alone. So an installer writes the file in place, or writes a temporary name in the same directory and renames it.

Two things can write the file:

- **A DaemonSet.** Flannel's manifest runs an init container, `install-cni`, that installs `10-flannel.conflist` in the host's `/etc/cni/net.d`. The AWS VPC CNI's entrypoint waits for its IPAM daemon to answer, then writes `10-aws.conflist.tmp` and renames it, so the Node is not `Ready` until addresses can be handed out.
- **containerd.** With `conf_template` set, containerd renders the template when the kubelet passes it the Node's pod CIDRs in the CRI call `UpdateRuntimeConfig`, and writes `10-containerd-net.conflist`. It writes nothing when a config is already loaded, so a later pod CIDR change does not rewrite the file. No DaemonSet is involved, which fits model 1.

A DaemonSet that installs the pod network has to start on a Node that is still `NotReady`. It needs `hostNetwork: true`, because the kubelet starts only host-network pods while the network is not ready and holds the rest back with a `NetworkNotReady` event. It also needs tolerations for two `NoSchedule` taints that the DaemonSet controller does not add, which Flannel covers with `operator: Exists` and `effect: NoSchedule`:

```text
node.kubernetes.io/not-ready
node.cloudprovider.kubernetes.io/uninitialized
```

[Running it](/blog/inside-the-cloud-controller-manager/#running-it) in the CCM post says who adds each taint.

## Model 1: routes in the cloud's route table

Under this model pods use addresses from the Node's range with no encapsulation, and the cloud is told which VM sits behind each range. The CCM's `node-route-controller` does the telling through three methods that a CCM provider implements:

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

The route controller starts when `--configure-cloud-routes` is `true` (the default) and the provider's `Routes()` returns `true`. It takes the pod range from `--cluster-cidr`. One pass has four steps:

![One pass of the route controller in four steps, with what a failure leaves behind. ListRoutes: a failure stops the pass and leaves only a CCM log line and the metric's error outcome. Compare the routes with every Node's spec.podCIDRs. DeleteRoute and CreateRoute: a failed delete leaves a log line, a failed create a FailedToCreateRoute event on the Node. Patch NetworkUnavailable.](./images/pod-network-route-pass.svg)

*One pass. Only a create failure is visible on the Node.*

In step 3 the deletes start first, the creates do not wait for them by default, and one limit of 200 calls in flight covers both. A create is retried inside the pass only when `CreateRoute` returns a Kubernetes API conflict error. Any other failure waits for the next pass. Step 4 sets `NetworkUnavailable` to `False` with reason `RouteCreated` when all of a Node's routes exist, and to `True` with reason `NoRouteCreated` when a create failed.

By default a pass runs every `--route-reconciliation-period` (default 10s), and each pass lists every route. [KEP-5237](https://kep.k8s.io/5237) adds a feature gate, beta and off by default in v1.38:

```text
CloudControllerManagerWatchBasedRoutesReconciliation
```

With the gate on, a pass runs when a Node is added or deleted or when its `spec.podCIDRs` or addresses change, at most about once every 10 seconds. The periodic repair becomes the Node informer's resync, 12 to 24 hours by default, so a route deleted out of band can wait that long.

`kube-controller-manager` turns `NetworkUnavailable=True` into the `NoSchedule` taint `node.kubernetes.io/network-unavailable`, and removes the taint once the condition is no longer `True`. The kubelet at v1.38 does not write this condition, and `Ready` does not depend on it. With the gate off, a new Node can be `Ready`, carry no such taint and receive pods up to one period before its route exists. Those pods are unreachable from other Nodes until then. A provider that wants the gap closed sets the condition to `True` at registration, as Azure's `cloud-node-manager` does with `--wait-routes=true` (default `false`).

What `CreateRoute` does is the provider's business:

- **AWS** (`cloud-provider-aws` `v1.38.0`) turns off the instance's source/destination check, then adds a route to the one route table tagged for the cluster, or the one named by `RouteTableID` in the cloud config. The [VPC quota](https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html) is 500 routes per table, adjustable to 1,000. That is the Node ceiling.
- **GCP** inserts a `compute.Route` with the VM as `NextHopInstance` and priority 1000.
- **Azure** (`cloud-provider-azure` `v1.37.7`) writes to the route table named by `routeTableName`. AKS calls the result kubenet and retires it on 31 March 2028. [Its docs](https://learn.microsoft.com/azure/aks/configure-kubenet) give the ceiling: "a maximum of 400 routes in a UDR, so you can't have an AKS cluster larger than 400 nodes".
- **OCI** (`oci-cloud-controller-manager` `v1.36.0`) returns `false` from `Routes()`, so this model is not on offer there.

Put together, a new Node under model 1 comes up like this:

![Sequence for one new Node under the routes model. The kubelet registers it with Ready=False and node IPAM sets spec.podCIDRs. Two branches then run independently. The kubelet passes the pod CIDR to containerd, a conflist appears, the runtime reports NetworkReady=true and the kubelet posts Ready=True. The cloud controller manager creates a route and sets NetworkUnavailable=False.](./images/pod-network-node-ready.svg)

*Steps 3 to 8 do not wait for steps a and b. Under Flannel there is no step a, `flanneld` sets the condition in step b, and step 5 is its init container.*

## Model 2: an overlay

An overlay hides pod addresses from the cloud. The CNI plugin on node A wraps each pod packet in a UDP packet addressed to node B, and node B unwraps it. The cloud sees node-to-node traffic only, so the CCM runs with `--configure-cloud-routes=false`.

Flannel `v0.29.0` is the plain case. `flanneld` runs as a DaemonSet with `--kube-subnet-mgr`, takes its Node's `spec.podCIDR` as its subnet, and learns the other Nodes' ranges and addresses from the API. Without a range it logs `node "<name>" pod cidr not assigned`.

Three details decide whether it works on a given cloud:

- **The port.** Flannel's `vxlan` backend uses VNI 1 and, on Linux, the kernel's default VXLAN port, UDP 8472. Cilium `v1.20` also defaults to VXLAN on 8472/UDP, with Geneve on 6081/UDP as the alternative. The cloud's firewall or security group has to allow the port between Nodes and no further: Flannel's docs say the backend does "not authenticate or encrypt traffic between nodes".
- **The MTU.** VXLAN adds 50 bytes to every packet. Flannel subtracts them from the node interface's MTU and writes the result to `/run/flannel/subnet.env` (`FLANNEL_MTU=1450` on a 1500-byte network). A pod interface that ignores the overhead produces packets too big for the underlay once wrapped.
- **The condition.** Once up, `flanneld` patches `NetworkUnavailable=False` with reason `FlannelIsUp`.

The cost beyond the MTU is reach. The cloud cannot deliver a packet to a pod address, so nothing outside the Nodes talks to a pod directly.

## Model 3: addresses from the cloud's network

Here pods use addresses the cloud has attached to the VM. The cloud's network delivers pod traffic like any other, with no route to add and no tunnel.

On **AWS** pods use secondary IPs on extra elastic network interfaces (ENIs). The VPC CNI (`aws/amazon-vpc-cni-k8s` `v1.23.4`) is a CNI plugin and a per-node daemon, `ipamd`. The daemon attaches the ENIs and keeps their addresses in a warm pool: `WARM_ENI_TARGET`, default `1`, keeps one spare ENI's worth. On `ADD` the plugin asks `ipamd` over gRPC on a Unix socket, so a pod start does not wait on the EC2 API.

- **Pods per Node.** An instance type allows a fixed number of ENIs and of addresses on each. The repo's `misc/eni-max-pods.txt` gives the formula `# of ENI * (# of IPv4 per ENI - 1) + 2`. An `m5.large` has 3 ENIs with 10 addresses each, which makes 29. The kubelet's default `maxPods` is 110, so it has to be given the lower number.
- **Prefix delegation.** `ENABLE_PREFIX_DELEGATION` (default `false`) assigns `/28` prefixes in place of single addresses, so each ENI holds 16 times as many and the per-Node number goes up. A prefix goes back to the VPC only when all 16 of its addresses are free.
- **The subnet.** Every pod uses a VPC address. When EC2 answers `InsufficientFreeAddressesInSubnet`, `ipamd` waits 120 seconds before it asks again.

On **Azure** pods use secondary IP addresses on the VM's network interface. The plugins come from `Azure/azure-container-networking` (`v1.9.8`): `azure-vnet` with the IPAM plugin `azure-vnet-ipam`. Per the repo's docs the addresses "need to be pre-allocated from Azure VNET to each container host's network interface", so the number pre-allocated is the cap.

On **GCP** the pod range is an alias IP range on the VM's interface, so it is model 3 with a per-Node range, and the size of the range is the cap. The CCM copies it into `spec.podCIDRs`, and the condition it sets says what the alias replaces: `NetworkUnavailable=False`, message `NodeController create implicit route`. A CNI config rendered from that range cannot exist before the CCM has run, so [GCP's CCM manifest](/blog/inside-the-cloud-controller-manager/#running-it) tolerates `not-ready`.

AKS's Azure CNI Overlay fits none of the three models. Each node gets a `/24` from a private range that Azure's network routes itself, with no encapsulation. That is model 1's addressing without the route table and its 400-route ceiling: [the AKS docs](https://learn.microsoft.com/azure/aks/concepts-network-azure-cni-overlay) give 5,000 nodes. It keeps model 2's limit on reach: "Endpoints outside the cluster can't connect to a pod directly."

## What the choice changes elsewhere

The model shows up in five other posts of this series:

- **Machines.** `kubeadm` installs no pod network: [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/).
- **The CCM.** The route controller is one of [the CCM's four controllers](/blog/inside-the-cloud-controller-manager/).
- **Load balancers.** By default the CCM's `service-lb-controller` puts Nodes behind the load balancer under all four providers, which works under every model. Pod backends need model 3: [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/).
- **Control plane to pods.** Under an overlay, a `kube-apiserver` outside the node network cannot call a webhook served from a pod without [the API server network proxy](/blog/inside-the-apiserver-network-proxy/).
- **Capacity.** A new Node needs a free slice of `--cluster-cidr` and a free route under model 1, and free subnet addresses under model 3. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) says whether either autoscaler knows about those limits.

`NetworkPolicy` and `kube-proxy` replacement often ship in the same DaemonSet as the pod network. They are separate jobs and this post does not cover them.

## What a cloud has to write

A neocloud picks one of the three models for its offering, and the amount of code differs a lot.

- **Nothing.** An overlay plugin runs unchanged on any network that carries UDP between VMs. Open the tunnel port, set `--configure-cloud-routes=false`, and turn on `--allocate-node-cidrs` if the plugin reads `spec.podCIDRs`.
- **An IPAM daemon.** The VPC CNI is the shape to copy. A daemon per node holds a warm pool from the cloud's API, and a small plugin asks it. No `GC` arrives, so the daemon has to compare its reservations with the running sandboxes itself. Publish the per-VM pod limit, because the kubelet needs it.
- **`Routes`.** Three methods, for a network whose route API accepts a VM as next hop. The route controller's reconcile function is the contract:
  - **`ListRoutes` returns this cluster's routes only, with `TargetNode` set to the Node's name.** The controller deletes any route inside `--cluster-cidr` that is `Blackhole`, has no `TargetNode`, or matches no Node name and pod CIDR. A CCM provider that puts a VM ID in `TargetNode` has every route deleted and created again on each pass. GCP filters on a name prefix, the network and the description `k8s-node-route`.
  - **`CreateRoute` can arrive twice.** The next pass repeats a create whose route is not in the list yet. GCP treats HTTP 409 as success. AWS first deletes a blackhole route for the same destination.
  - **`nameHint` is the Node's UID, the same for every CIDR of that Node.** GCP's route name is the cluster name plus the hint, which cannot name two CIDRs for one Node. A dual-stack provider has to generate its own names.
  - **`EnableNodeAddresses` on the first listed route changes the order.** The controller then finishes every delete before it creates.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# What the kubelet says about the network
kubectl get node <node> \
  -o jsonpath='{.status.conditions[?(@.type=="Ready")].message}'

# Which Nodes have a pod CIDR
kubectl get nodes -o custom-columns='NAME:.metadata.name,CIDRS:.spec.podCIDRs'

# NetworkUnavailable and the reason it carries
kubectl get node <node> \
  -o jsonpath='{.status.conditions[?(@.type=="NetworkUnavailable")]}'

# Events about one Node, FailedToCreateRoute and CIDRNotAvailable included
kubectl get events -A \
  --field-selector involvedObject.kind=Node,involvedObject.name=<node>

# On the node: the last CNI config load, and the networks containerd holds
crictl info | jq '{lastCNILoadStatus, networks: [.cniconfig.Networks[]?
  | {name: .Config.Name, cniVersion: .Config.CNIVersion}]}'
```

- **Every Node `NotReady`, `cni plugin not initialized`.** On the node the last command shows why: `lastCNILoadStatus` is not `OK` and `networks` holds only `cni-loopback`. `no network config found` means the DaemonSet that writes the file is not running. Check its tolerations and `hostNetwork`. `failed to load CNI config` names a file that does not parse.
- **A Node `NotReady` with another error after `Network plugin returns error:`.** The config is `1.1.0` or later and `STATUS` failed: a plugin reported an error, or its binary is missing (`failed to find plugin "<type>"`).
- **Pods stuck in `ContainerCreating` with `FailedCreatePodSandBox`.** The config loaded and `ADD` failed. The event carries the plugin's error after containerd's `failed to setup network for sandbox`. A sandbox image in a private registry gives the same event reason: [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/).
  - **Any config older than `1.1.0`**: `failed to find plugin "<type>"`. The binary is missing from `bin_dirs`, which is not a load error, so the Node went `Ready` without it. A `1.1.0` config keeps it `NotReady` (second bullet).
  - **`host-local`**: `no IP addresses available in range set`. The Node's range is used up. Each reservation is a file named for the address under `/var/lib/cni/networks/<name>`. More address files than running sandboxes means leaked reservations.
  - **Flannel**: `failed to load flannel 'subnet.env' file`. An init container installs the conflist, so the Node can be `Ready` before `flanneld` has written `/run/flannel/subnet.env`.
  - **VPC CNI**: `failed to assign an IP address`. `ipamd` returned no address. Its log on the node is `/var/log/aws-routed-eni/ipamd.log`.
- **Nodes without `spec.podCIDRs`.** `--allocate-node-cidrs` is off, or the range is spent and the Node has a `CIDRNotAvailable` event.
- **Nodes `Ready`, cross-node pod traffic fails, model 1.** A `FailedToCreateRoute` event and `NetworkUnavailable=True` with reason `NoRouteCreated` mean `CreateRoute` failed, and the event message ends with the CCM provider's error. Nothing on the Node means `ListRoutes` is failing and the pass stops before it touches a Node. The CCM logs one line, `Couldn't reconcile node routes` and then `error listing routes`. On AWS one cause is zero or several route tables carrying the cluster tag. `Will not configure cloud provider routes` in the CCM log means the controller is off.
- **The same, model 2.** The tunnel port is blocked between Nodes, or the pod MTU ignores the overhead. For the MTU, Flannel's troubleshooting doc compares the interface flannel uses, `FLANNEL_MTU` in `subnet.env` and the pod's veth.
- **A CCM that exits at start with `Error starting "node-route-controller"` and `invalid CIDR[0]`.** The route controller is on by default and parses `--cluster-cidr` whatever `--allocate-node-cidrs` says. Set the range or turn the controller off.

The route controller counts its passes in one alpha metric, `route_controller_route_sync_total`, with the labels `trigger` (`periodic` or `node_change`) and `outcome` (`changed`, `noop` or `error`). `outcome="error"` counts list failures only, because a pass with a failed create returns no error. Alert on it and on `FailedToCreateRoute` events.

## Where each reader goes next

What to do next depends on whether the reader is choosing a model, building one or operating one.

- **Platform teams.** Write down, per cloud, which model runs, where `--cluster-cidr` and the per-Node mask are set, and the pod limit per VM type. Under an overlay, check where `kube-apiserver` runs: the next post is [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/).
- **Neoclouds.** Start with an overlay. Implement `Routes` when customers need pod addresses the rest of the network can reach. It goes in the same provider package as the rest of [the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Hyperscaler engineers.** The shared code under every model is the kubelet's `Status` poll, the runtime's CNI loader and, for routes, one controller in `k8s.io/cloud-provider`. KEP-5237 changes that controller's trigger, so check the gate at the next dependency bump. The model also decides what a load balancer can target: [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/).

The names in this post were checked against `containernetworking/cni` `v1.3.1`, `containernetworking/plugins` `v1.10.0`, containerd `v2.4.4`, `go-cni` `v1.1.14`, `fsnotify` `v1.10.1`, `cri-tools` `v1.38.0`, Kubernetes `v1.38.0`, `k8s.io/cloud-provider` `v0.38.0`, `k8s.io/controller-manager` `v0.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904`, `oci-cloud-controller-manager` `v1.36.0`, Flannel `v0.29.0`, `flannel-io/cni-plugin` `v1.10.0-flannel1`, Cilium `v1.20.6`, `amazon-vpc-cni-k8s` `v1.23.4` and `azure-container-networking` `v1.9.8` on 2026-12-26. Nothing here was run on a live cluster for this post. If a CNI plugin or a provider's route code behaves differently from what is described, I'd like to hear about it on Kubernetes Slack: `#sig-network` for a CNI plugin, `#sig-cloud-provider` for route code.
