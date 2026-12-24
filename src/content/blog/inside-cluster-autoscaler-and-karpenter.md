---
title: "Inside Cluster Autoscaler and Karpenter"
description: "How Cluster Autoscaler and Karpenter change the Node count of a cluster: the scale-up loop of each, the taints and conditions each writes when it removes a Node, the provider interface a cloud implements for each, how both depend on providerID, and what to check when pods stay Pending."
pubDate: 2026-12-24T04:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 8
---

A `Deployment` goes from three replicas to thirty. Twenty pods stay `Pending`. `kubectl describe pod` shows a `FailedScheduling` event from the scheduler that starts with `0/3 nodes are available:`, and the cluster still has three Nodes an hour later. On upstream Kubernetes that is the expected result. The scheduler places pods on Nodes that exist, and no upstream binary adds or removes a machine. The reverse failure is quieter: load drops, Nodes sit empty and the bill stays the same.

Two SIG Autoscaling projects do that job: Cluster Autoscaler and Karpenter. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) lists them as the capacity component a builder adds to upstream Kubernetes. This post opens both up, for three readers:

- **Platform teams** running upstream Kubernetes on a cloud, who pick one and read its events when pods stay `Pending`.
- **Neoclouds** building a managed Kubernetes service, who decide which contract to implement: a node group API behind Cluster Autoscaler, or a Karpenter provider.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who run one or both for customers and maintain the provider code.

Everything below was read from Cluster Autoscaler `cluster-autoscaler-1.37.0` with its core module `sigs.k8s.io/cluster-autoscaler` at `v0.0.0-k8s.v1.37.1`, Karpenter `v1.16.0`, `karpenter-provider-aws` `v1.15.5`, `karpenter-provider-azure` `v1.15.2` and `karpenter-provider-cluster-api` `v0.3.0`.

## Two designs for the same job

Both projects start from a pod the scheduler could not place. They differ in what they ask the cloud for.

Cluster Autoscaler changes the target size of a node group the cloud already has: an AWS Auto Scaling group, an Azure virtual machine scale set, a GCE managed instance group or a Cluster API `MachineDeployment`. Its FAQ states the assumption: "Inside a node group, all machines have identical capacity and have the same set of assigned labels." The group, its instance type and its zones are created outside the autoscaler.

Karpenter has no groups. It reads the pending pods, computes a machine that fits them, writes that machine as a `NodeClaim` object and asks the provider to create it. The instance type is chosen per `NodeClaim`, from a catalogue the provider supplies.

![Two columns that both start from a pod marked Unschedulable. Cluster Autoscaler lists unschedulable pods, simulates them against one template Node per node group, picks a group with an expander and calls NodeGroup.IncreaseSize. The cloud adds a VM and the kubelet registers a Node whose spec.providerID equals the instance Id. Karpenter batches pending pods, simulates them against each NodePool, creates a NodeClaim and calls CloudProvider.Create. The cloud creates one VM, and the Node registers and becomes Initialized.](./images/autoscaler-two-loops.svg)

*Scale-up in both projects. Steps 1 to 3 are SIG Autoscaling code. Step 4 is the call into provider code.*

## The Cluster Autoscaler loop

Cluster Autoscaler is one process with one loop. `StaticAutoscaler.RunOnce` runs every `--scan-interval` (default `10s`). Each pass calls `CloudProvider.Refresh`, lists Nodes and pods, and updates its record of every node group.

A pod counts as unschedulable when it has no `spec.nodeName`, no `status.nominatedNodeName`, and a `PodScheduled` condition with status `False` and reason `Unschedulable`.

For each node group the autoscaler builds a template Node. When the group has a ready Node, the template is a copy of that Node with transient taints removed. A taint that an agent removes after boot, a driver installer for example, has to be declared with `--startup-taint`. The autoscaler then leaves it out of the template and treats a Node that still carries it as unready capacity on its way. When the group is empty, the template comes from `NodeGroup.TemplateNodeInfo()`. A provider that returns `ErrNotImplemented` there cannot scale that group from zero. The autoscaler then runs the kube-scheduler's own filter plugins against each template to find the groups that could take the pending pods.

An expander picks among the groups that fit. `--expander` takes a comma-separated chain of `random`, `most-pods`, `least-waste`, `least-nodes`, `price`, `priority` and `grpc`, and defaults to `least-waste`. The autoscaler calls `IncreaseSize` on the chosen group and writes a `TriggeredScaleUp` event on each pod.

The autoscaler's part ends there. Its FAQ says it "is __not__ responsible for behaviour and registration to the cluster of the new nodes it creates". The example it gives is running `kubeadm join` at boot. The autoscaler waits `--max-node-provision-time` (default `15m`) for the instance to appear as a Node. After that it records `ScaleUpTimedOut`, deletes the instance and backs the group off, for five minutes at first and thirty at most.

## How Cluster Autoscaler removes a Node

Scale-down runs in the same loop and waits longer by default. A Node is unneeded when the CPU requests and the memory requests of its pods are each below `--scale-down-utilization-threshold` (default `0.5`) of allocatable, and the simulation finds another Node for every one of those pods. An unneeded Node gets a soft taint, `DeletionCandidateOfClusterAutoscaler` with effect `PreferNoSchedule`, so the scheduler avoids it when another Node fits.

A Node that stays unneeded for `--scale-down-unneeded-time` (default `10m`) is removed, unless a scale-up happened within `--scale-down-delay-after-add` (also `10m`). The autoscaler taints the Node `ToBeDeletedByClusterAutoscaler` with effect `NoSchedule`, cordons it, waits `--node-delete-delay-after-taint` (default `5s`), evicts the pods through the eviction API so every `PodDisruptionBudget` holds, and calls `NodeGroup.DeleteNodes`.

Some pods pin a Node. The FAQ lists pods whose PDB allows no disruption, pods with no controller, pods with local storage and pods that fit nowhere else. A `kube-system` pod that is not on the Node by default and has no PDB also pins it. Two annotations override the calculation, the first on a pod and the second on a Node:

```text
cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
cluster-autoscaler.kubernetes.io/scale-down-disabled: "true"
```

## How Karpenter turns pods into a NodeClaim

Karpenter is also one controller process. Its two main resources are in API group `karpenter.sh`, version `v1`, and both are cluster-scoped. A `NodePool` is policy the platform team writes: which machines are allowed, how many, and how they may be removed. A `NodeClaim` is one requested machine, and Karpenter writes it.

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: default
      requirements:
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand"]
      expireAfter: 720h
  limits:
    cpu: "1000"
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 0s
    budgets:
      - nodes: "10%"
```

`requirements` bounds the machines the pool may create and `limits` caps the pool's total resources. `expireAfter` sits under `spec.template.spec` and is copied onto every `NodeClaim`. Its value here and the three `disruption` values are the API defaults. `nodeClassRef` points at a provider-defined resource that holds the cloud-specific settings: `EC2NodeClass` for AWS, `AKSNodeClass` in group `karpenter.azure.com` for Azure, `ClusterAPINodeClass` for the Cluster API provider.

The provisioner picks up a pod when the scheduler has marked it `Unschedulable` and no `DaemonSet` owns it. A batcher holds the first pod until no new pod has arrived for `BATCH_IDLE_DURATION` (default `1s`), for at most `BATCH_MAX_DURATION` (default `10s`). Karpenter then schedules the whole batch in memory, first against existing Nodes and then against each `NodePool`, using the instance types returned by `CloudProvider.GetInstanceTypes`.

The result is one `NodeClaim` per machine needed. A `NodeClaim` does not name one instance type. It carries a `node.kubernetes.io/instance-type` requirement that lists the types that fit, at most 600, ordered by price. The provider's `Create` chooses among them, so it can move to the next type when the first has no capacity. Each pod gets a `Nominated` event that names its `NodeClaim`.

## From NodeClaim to initialized Node

Three conditions on the `NodeClaim` record the launch, and all three must be `True` before the claim is `Ready`.

- **`Launched`**: `CloudProvider.Create` returned. Karpenter copies `status.providerID`, `status.imageID`, `status.capacity` and `status.allocatable` from the returned object. On `InsufficientCapacityError` Karpenter deletes the `NodeClaim`, and the pods go through the provisioner again.
- **`Registered`**: Karpenter lists Nodes and finds exactly one whose `spec.providerID` equals the claim's `status.providerID`. It copies the pool's labels and taints onto the Node, removes the `karpenter.sh/unregistered` taint and sets the label `karpenter.sh/registered=true`.
- **`Initialized`**: the Node is `Ready`, the pool's `startupTaints` are gone, known ephemeral taints are gone, and every requested extended resource has registered.

The provider has to make the kubelet register with the `karpenter.sh/unregistered` taint (effect `NoExecute`), so that nothing runs on the Node before Karpenter has applied the pool's labels and taints. The AWS provider adds it to the kubelet's `--register-with-taints` flag. When a Node shows up without it, Karpenter records an `UnregisteredTaintMissing` event on the `NodeClaim`.

Two timeouts are constants in the code, not flags: five minutes to launch and fifteen minutes to register. Past either one, Karpenter deletes the `NodeClaim`.

## How Karpenter removes a Node

Karpenter calls removal disruption, and it has more reasons for it than low utilization. The disruption controller polls every ten seconds and tries its methods in a fixed order: emptiness, drift, multi-node consolidation, single-node consolidation. Node repair runs ahead of those when the `NodeRepair` feature gate is on (default off). Expiration is a separate controller that deletes a `NodeClaim` once it is older than `expireAfter`.

Consolidation needs the `Consolidatable` condition, which Karpenter sets on a `NodeClaim` once `consolidateAfter` has passed since the last pod event on its Node. Drift applies when the `NodeClaim` no longer matches its `NodePool`, or when the provider's `GetDriftStatus` reports that the machine no longer matches its `NodeClass`. The entries under `spec.disruption.budgets` cap how many Nodes of a pool are disrupted at once.

![Two columns of six steps. Cluster Autoscaler: an unneeded Node gets the soft taint DeletionCandidateOfClusterAutoscaler, stays unneeded for ten minutes, gets the hard taint ToBeDeletedByClusterAutoscaler and is cordoned, has its pods evicted, and is deleted with NodeGroup.DeleteNodes. Karpenter: a Consolidatable NodeClaim is picked inside the NodePool budgets, its Node is tainted karpenter.sh/disrupted, replacements reach Initialized, the Node is drained and its VolumeAttachments are awaited, and CloudProvider.Delete is called.](./images/autoscaler-scale-down-taints.svg)

*Removing a Node in both projects. The Karpenter column shows the consolidation path.*

The removal itself is a sequence of taints and conditions. Karpenter taints the Node `karpenter.sh/disrupted` with effect `NoSchedule`, creates replacement `NodeClaim`s when the pods need them, and waits until those are `Initialized` before it deletes the old `NodeClaim`. The termination controller then drains the Node, waits for its `VolumeAttachment` objects to be deleted, and calls `CloudProvider.Delete` until the provider answers `NodeClaimNotFoundError`. The annotation `karpenter.sh/do-not-disrupt` on a pod keeps the disruption controller from choosing that pod's Node.

## What a cloud writes for Cluster Autoscaler

The provider contract is two Go interfaces in `pkg/cloudprovider/cloud_provider.go` of the core module. `CloudProvider` answers questions about the whole cloud, and `NodeGroup` is one resizable group. The core module holds the loop, the simulation and the expanders. The provider packages and `main.go` stay in `kubernetes/autoscaler` and import the core.

![Two panels with four layers each. Cluster Autoscaler core, module sigs.k8s.io/cluster-autoscaler, calls the CloudProvider and NodeGroup interfaces. A cloud implements them as a provider package or as a gRPC server for externalgrpc, on top of a node group API. Karpenter core, module sigs.k8s.io/karpenter, calls its own CloudProvider interface. A cloud implements it in a provider binary with a NodeClass API and an instance type catalogue, on top of an instance API.](./images/autoscaler-provider-boundary.svg)

*The provider boundary of each project. Amber is shared code, blue is what a cloud writes.*

The methods the loop cannot work without are these, with their signatures at this version:

```go
// CloudProvider
NodeGroups(context.Context) []NodeGroup
NodeGroupForNode(ctx context.Context, node *apiv1.Node) (NodeGroup, error)
Refresh(context.Context) error

// NodeGroup
MaxSize(context.Context) int
MinSize(context.Context) int
TargetSize(context.Context) (int, error)
IncreaseSize(ctx context.Context, delta int) error
DeleteNodes(context.Context, []*apiv1.Node) error
DecreaseTargetSize(ctx context.Context, delta int) error
Nodes(context.Context) ([]Instance, error)
```

`Nodes` returns the instances the cloud says are in the group, including ones that are not Nodes yet. The core matches them to Node objects by one field. This is `getNotRegisteredNodes` in `pkg/clusterstate/clusterstate.go`:

```go
registered := sets.NewString()
for _, node := range allNodes {
	registered.Insert(node.Spec.ProviderID)
}
notRegistered := make([]UnregisteredNode, 0)
for _, instances := range cloudProviderNodeInstances {
	for _, instance := range instances {
		if !registered.Has(instance.Id) && expectedToRegister(instance) {
```

An instance whose `Id` matches no Node's `spec.providerID` is unregistered. After `--max-node-provision-time` the autoscaler calls `DeleteNodes` on it. The providers use the same field in the other direction: the AWS provider's `NodeGroupForNode` logs `Node %v has no providerId` and returns no group when the field is empty, and the autoscaler then treats that Node as not autoscaled. That makes [the cloud controller manager](/blog/inside-the-cloud-controller-manager/), or a kubelet started with `--provider-id`, a hard dependency of this component.

The default build registers 32 provider packages in `cloudprovider/router/router_all.go`, two of them (`kwok` and `kubemark`) for testing. Two of the rest are not a cloud. `clusterapi` scales any `MachineDeployment`, `MachineSet` or `MachinePool` that carries both of these annotations, so a cloud with [a Cluster API infrastructure provider](/blog/inside-cluster-api-and-kubeadm/) writes no autoscaler code:

```text
cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size
cluster.x-k8s.io/cluster-api-autoscaler-node-group-max-size
```

`externalgrpc` turns the two interfaces into a gRPC service named `CloudProvider` with 15 RPCs, from `NodeGroups` and `NodeGroupForNode` to `NodeGroupIncreaseSize` and `NodeGroupDeleteNodes`. The autoscaler runs with `--cloud-provider=externalgrpc` and a `--cloud-config` file that holds the server's `address` and TLS files. Its README gives the purpose: a provider "without the need to fork this project". The project's `POLICY.md` lists it first for a new integration and says it "may be easier than implementing an in-tree cloudprovider".

## What a cloud writes for Karpenter

Karpenter's contract is one interface, also named `CloudProvider`, in `pkg/cloudprovider/types.go`. At `v1.16.0` it has ten methods:

```go
type CloudProvider interface {
	Create(context.Context, *v1.NodeClaim) (*v1.NodeClaim, error)
	Delete(context.Context, *v1.NodeClaim) error
	Get(context.Context, string) (*v1.NodeClaim, error)
	List(context.Context) ([]*v1.NodeClaim, error)
	GetInstanceTypes(context.Context, *v1.NodePool) ([]*InstanceType, error)
	GetDriftStatus(context.Context, *v1.NodeClaim) (DriftStatus, error)
	Reboot(ctx context.Context, nodeClaim *v1.NodeClaim, operationID string,
		reason v1.DisruptionReason) error
	RepairPolicies() []RepairPolicy
	Name() string
	GetSupportedNodeClasses() []status.Object
}
```

`GetInstanceTypes` is the catalogue. Each `InstanceType` carries its capacity, its overhead and a list of offerings. An offering has its own requirements (the zone and the capacity type), a `Price` and an `Available` flag. `Create` receives the `NodeClaim` with its candidate types and returns it with `status.providerID` set. `List` lets the core garbage-collect a registered `NodeClaim` whose instance is gone.

There is no gRPC option. A provider is its own binary that imports `sigs.k8s.io/karpenter` as a library and passes its `CloudProvider` to the core controllers, so each provider pins a core version. The interface moves between minor versions: `karpenter-provider-aws` `v1.15.5` builds against core `v1.15.3`, where the drift method is still `IsDrifted`.

The core README links implementations for fifteen targets. Two of the repositories sit under `kubernetes-sigs`: the Cluster API provider and the IBM Cloud provider. The AWS and Azure providers live in their vendors' organizations. The Cluster API provider's README at `v0.3.0` calls it "an experimental proof of concept": create and delete are checked off, drift and consolidation are not.

## What both need from the other components

Neither autoscaler produces a working Node alone. Each one starts a machine and then waits for other components in this series to finish the Node.

The machine has to join the cluster without help. With Cluster Autoscaler that is the node group's own template or the Cluster API bootstrap provider. With Karpenter it is the boot configuration the provider builds from the `NodeClass`. [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) covers the join.

The Node needs `spec.providerID` and its zone and instance type labels from [the cloud controller manager](/blog/inside-the-cloud-controller-manager/). Karpenter also treats the cloud provider's `uninitialized` taint as a known ephemeral taint, so a `NodeClaim` stays short of `Initialized` until the CCM removes it.

Both autoscalers hand a draining Node to [the service load balancer controller](/blog/inside-the-service-load-balancer-controller/). That controller drops a Node from load balancer backends when it carries the `ToBeDeletedByClusterAutoscaler` taint, or the label Karpenter sets when it taints a Node:

```text
node.kubernetes.io/exclude-from-external-load-balancers
```

The pod network decides when a new Node counts. Cluster Autoscaler treats a Node with `NetworkUnavailable=True` as not ready, and Karpenter waits for `Ready`. The `pods` capacity in a template or an `InstanceType` also has to match the addresses the network can give that Node. [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers both.

Zonal volumes constrain both simulations. Karpenter adds the node affinity of a pod's `PersistentVolume`, or the `allowedTopologies` of its `StorageClass`, to the pod's requirements. Its `InstanceType` has per-driver `VolumeAttachmentLimits`. The Cluster Autoscaler FAQ's advice is "use separate node groups per zone". The topology keys come from [the CSI driver](/blog/inside-a-csi-driver/).

Neither autoscaler looks at image pulls. A Node that registers without [a kubelet credential provider](/blog/inside-the-kubelet-credential-provider/) takes the pending pods, and those with private images sit in `ImagePullBackOff` on capacity the autoscaler considers delivered.

## Choosing between them

The choice follows from what the cloud offers and who writes the provider code.

Cluster Autoscaler needs a node group API: a group with a target size, a member list and a way to delete one named member. The provider is about ten required methods, a gRPC server, or nothing at all when the cluster already runs Cluster API. The cost moves to the platform team, which maintains one group per machine shape, and per zone when workloads use zonal volumes.

Karpenter needs a single-instance API, an instance type catalogue with prices and per-zone availability, and a boot path that registers the Node with the `karpenter.sh/unregistered` taint. Someone has to write and release a provider binary and a `NodeClass` API, and keep them in step with core releases. In return the instance type is chosen per batch of pods, and consolidation, drift and expiration replace Nodes without a second tool.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
kubectl describe pod <pod>
kubectl -n kube-system get configmap cluster-autoscaler-status -o yaml
kubectl get nodes -o custom-columns=NAME:.metadata.name,ID:.spec.providerID
kubectl get nodepools,nodeclaims
kubectl describe nodeclaim <name>
```

- **Pods stay `Pending` with a `NotTriggerScaleUp` event.** The message starts with `pod didn't trigger scale-up:` and lists each reason with the number of node groups it applies to. `max node group size reached` and `in backoff after failed scale-up` name their own cause. A scheduler predicate message means no group's template fits the pod, which for an empty group points at what `TemplateNodeInfo` returns.
- **Pods stay `Pending` and Cluster Autoscaler writes no pod event.** The autoscaler stops when more than three Nodes and more than 45 percent of Nodes are unready (`--ok-total-unready-count`, `--max-total-unready-percentage`). It records a `ClusterUnhealthy` event on the `cluster-autoscaler-status` ConfigMap, where the group-level events also land.
- **The group grew and no Node joined.** After `--max-node-provision-time` the ConfigMap gets `ScaleUpTimedOut` and then `DeleteUnregistered`. The kubelet never registered, so the place to look is the instance's bootstrap log.
- **Nodes join and the autoscaler still counts them as unregistered.** `spec.providerID` is empty or does not equal the `Id` the provider returns from `Nodes`.
- **An idle Node is never removed.** Look for the `scale-down-disabled` annotation on the Node, a pod from the blocker list, or a group at its minimum size. The metric `unremovable_nodes_count` (prefix `cluster_autoscaler_`) counts such Nodes by reason.
- **Karpenter creates no `NodeClaim`.** Karpenter writes its own `FailedScheduling` event on the pod, with a message that starts `Failed to schedule pod,`. A `NoCompatibleInstanceTypes` event on the `NodePool` means its requirements filtered out every type. The pool's `NodeClassReady` condition reports a `NodeClass` that is not usable.
- **A `NodeClaim` stays short of `Registered`.** `Launched` with reason `LaunchFailed` is a provider error from `Create`. `Registered` with reason `NodeNotFound` and message `Node not registered with cluster` means the instance exists and no Node has its `providerID`. After fifteen minutes Karpenter deletes the claim, and the pods go back to the provisioner.
- **A `NodeClaim` is `Registered` and not `Initialized`.** The reason names the gap: `NodeNotReady`, `StartupTaintsExist`, `KnownEphemeralTaintsExist` or `ResourceNotRegistered`.

## Where each reader goes next

Both autoscalers do the same job on every cloud. The next step depends on which side of the provider interface the reader works on.

- **Platform teams.** Check `spec.providerID` on every Node before installing either autoscaler, then read [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) if it is empty and [Inside a CSI driver](/blog/inside-a-csi-driver/) before autoscaling a workload with zonal volumes.
- **Neoclouds.** Start with the `externalgrpc` proto, or with a Cluster API infrastructure provider as described in [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/), and read the Karpenter `CloudProvider` interface at the tag you plan to pin.
- **Hyperscaler engineers.** Both interfaces changed in the versions read here. Cluster Autoscaler `1.37.0` moved its core to `sigs.k8s.io/cluster-autoscaler` and added a `context.Context` to the provider methods. Karpenter `v1.16.0` replaced `IsDrifted` with `GetDriftStatus`. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) lists the other seven components a new Node depends on.

The names in this post were checked against Cluster Autoscaler `cluster-autoscaler-1.37.0`, `sigs.k8s.io/cluster-autoscaler` `v0.0.0-k8s.v1.37.1`, Karpenter `v1.16.0`, `karpenter-provider-aws` `v1.15.5`, `karpenter-provider-azure` `v1.15.2`, `karpenter-provider-cluster-api` `v0.3.0` and Kubernetes `v1.37.1` on 2026-12-24. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#sig-autoscaling` on Kubernetes Slack.
