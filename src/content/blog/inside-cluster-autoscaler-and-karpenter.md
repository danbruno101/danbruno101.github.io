---
title: "Inside Cluster Autoscaler and Karpenter"
description: "How Cluster Autoscaler and Karpenter change the Node count of a cluster: the scale-up loop of each, the taints and conditions each writes when it removes a Node, the provider interface a cloud implements for each and what the core relies on in it, how both depend on spec.providerID, and what to check when pods stay Pending."
pubDate: 2026-12-24T04:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 8
---

A `Deployment` goes from three replicas to thirty. Twenty pods stay `Pending`. `kubectl describe pod` shows a `FailedScheduling` event from the scheduler that starts with `0/3 nodes are available:`, and the cluster still has three Nodes an hour later. On upstream Kubernetes that is the expected result. The scheduler places pods on Nodes that exist, and no upstream binary adds or removes a VM. The reverse failure is quieter: load drops, Nodes sit empty and the bill stays the same.

Two SIG Autoscaling projects do that job: Cluster Autoscaler and Karpenter. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) covers both in a few paragraphs, under capacity. This post follows a pending pod to a new Node through each of them, and a Node back out, for three readers:

- **Platform teams** running upstream Kubernetes on a cloud, who pick one and read its events when pods stay `Pending`.
- **Neoclouds** building a managed Kubernetes service, who decide which contract to implement: a node group API behind Cluster Autoscaler, or a Karpenter provider.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who run one or both for customers and maintain the provider code.

Everything below was read from source at Cluster Autoscaler `1.37.0`, Karpenter `v1.16.0`, `karpenter-provider-aws` `v1.15.5`, `karpenter-provider-azure` `v1.15.2` and `karpenter-provider-cluster-api` `v0.3.0`.

## Two designs for the same job

Both projects start from a pod the scheduler could not place. They differ in what they ask the cloud for.

Cluster Autoscaler changes the target size of a node group the cloud already has: an AWS Auto Scaling group, an Azure virtual machine scale set, a GCP managed instance group or a Cluster API `MachineDeployment`. Its FAQ states the assumption: "Inside a node group, all machines have identical capacity and have the same set of assigned labels." The groups are created outside the autoscaler.

Karpenter has no groups. It reads the pending pods, computes a VM that fits them, writes that VM as a `NodeClaim` object and asks the Karpenter provider to create it. The instance type is chosen per `NodeClaim`, from a catalogue the provider supplies.

![Two columns that start from an Unschedulable pod. Cluster Autoscaler skips pods that fit on Nodes already requested, simulates the rest against one template Node per node group, picks a group with an expander and calls NodeGroup.IncreaseSize. The cloud adds a VM, and the kubelet registers a Node whose spec.providerID equals Instance.Id. Karpenter batches pending pods, simulates them against each NodePool and creates a NodeClaim with up to 600 candidate instance types. CloudProvider.Create launches one of them, and the Node registers and becomes Initialized.](./images/autoscaler-two-loops.svg)

*Scale-up in both projects. Steps 1 to 3 are SIG Autoscaling code. Step 4 is the call into provider code.*

## The Cluster Autoscaler loop

Cluster Autoscaler is one process with one loop. `StaticAutoscaler.RunOnce` runs every `--scan-interval` (default `10s`). Each pass lists Nodes and pods, calls `CloudProvider.Refresh` before any other method of its provider, and updates its record of every node group.

A pod counts as unschedulable when it has no `spec.nodeName`, no `status.nominatedNodeName`, and a `PodScheduled` condition with status `False` and reason `Unschedulable`.

The autoscaler adds one placeholder Node to its snapshot for every VM it has requested that is not a ready Node yet, and drops each pending pod that fits on an existing or placeholder Node. Those pods start no scale-up and get no autoscaler event.

For each node group the autoscaler builds a template Node: a copy of a real Node of the group that has been `Ready` for a minute, with transient taints removed. It keeps the copy in memory for passes where the group has no such Node. With no Node and no copy it calls `NodeGroup.TemplateNodeInfo()`. When the provider returns `ErrNotImplemented` there, a group scales up from zero only while the copy exists, and the copy does not survive a restart of the autoscaler.

A taint that an agent removes after boot, a driver installer for example, has to be marked as a start-up taint: name it with `--startup-taint`, or give its key this prefix.

```text
startup-taint.cluster-autoscaler.kubernetes.io/
```

The autoscaler leaves that taint out of the template and treats a Node that still carries it as unready capacity on its way.

It then runs the kube-scheduler's own filter plugins against each template to find the groups that fit the remaining pods. An expander picks among them. `--expander` takes a comma-separated chain of `random`, `most-pods`, `least-waste`, `least-nodes`, `price`, `priority` and `grpc`, and defaults to `least-waste`. The autoscaler calls `IncreaseSize` on the chosen group and writes a `TriggeredScaleUp` event on each pod that caused the increase.

The autoscaler's part ends there: its FAQ says it "is __not__ responsible for behaviour and registration to the cluster of the new nodes it creates". It waits `--max-node-provision-time` (default `15m`) for each VM to appear as a Node. After that it records `ScaleUpTimedOut`, backs the group off (five minutes at first, thirty at most) and takes the request back with `DecreaseTargetSize`. It also deletes the VMs that are still unregistered, unless that would take the group below its minimum size (`--force-delete-unregistered-nodes` lifts that limit).

## How Cluster Autoscaler removes a Node

Scale-down runs in the same loop, waits longer by default and takes six steps.

1. **Unneeded.** The CPU and memory requests of the Node's pods are each below `--scale-down-utilization-threshold` (default `0.5`) of allocatable, and the simulation finds another Node for every one of those pods.
2. **Soft taint.** The Node gets `DeletionCandidateOfClusterAutoscaler` with effect `PreferNoSchedule`, so the scheduler avoids it when another Node fits.
3. **Wait.** The Node stays unneeded for `--scale-down-unneeded-time` (default `10m`), with no scale-up inside `--scale-down-delay-after-add` (also `10m`).
4. **Hard taint.** The autoscaler taints the Node `ToBeDeletedByClusterAutoscaler` with effect `NoSchedule` and cordons it.
5. **Evict.** After `--node-delete-delay-after-taint` (default `5s`) it evicts the pods through the eviction API, so every `PodDisruptionBudget` holds.
6. **Delete.** It calls `NodeGroup.DeleteNodes`. It does not delete the Node object.

The diagram under [How Karpenter removes a Node](#how-karpenter-removes-a-node) sets these steps beside Karpenter's.

Some pods pin a Node. The FAQ lists pods whose PDB allows no disruption, pods with no controller, pods with local storage and pods that fit nowhere else.

A `kube-system` pod that is neither a `DaemonSet` pod nor a mirror pod and has no PDB also pins the Node, until the pod is one hour old. That rule applies while `--skip-nodes-with-system-pods` is `true`, the default. The hour is `--blocking-system-pod-distruption-timeout`, misspelled upstream.

Two annotations override the calculation, the first on a pod and the second on a Node:

```text
cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
cluster-autoscaler.kubernetes.io/scale-down-disabled: "true"
```

## How Karpenter turns pods into a NodeClaim

Karpenter's two main resources are both in `karpenter.sh/v1` and cluster-scoped. A `NodePool` is policy the platform team writes. A `NodeClaim` is one requested VM, and Karpenter writes it.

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

`requirements` bounds the VMs the pool may create and `limits` caps the pool's total resources. `expireAfter` is copied onto every `NodeClaim`. Its value here, the two consolidation fields and the `10%` budget are the API defaults. `nodeClassRef` points at a resource the Karpenter provider defines for cloud-specific settings: `EC2NodeClass` for AWS, `AKSNodeClass` in group `karpenter.azure.com` for Azure, `ClusterAPINodeClass` for the Cluster API provider.

The provisioner picks up a pod when the scheduler has marked it `Unschedulable` and no `DaemonSet` owns it. A batcher holds the first pod until no new pod has arrived for `BATCH_IDLE_DURATION` (default `1s`), for at most `BATCH_MAX_DURATION` (default `10s`). Karpenter then schedules the whole batch in memory, first against existing Nodes and then against each `NodePool`, using the instance types from `CloudProvider.GetInstanceTypes`.

The result is one `NodeClaim` per VM needed. It does not name one instance type: it carries a `node.kubernetes.io/instance-type` requirement with the types that fit. Karpenter keeps the 600 cheapest and stores them as a set, so the list on the object is alphabetical, not ordered by price. The provider's `Create` chooses among them from its own price and availability data.

Pods get a `Nominated` event that names the claim. The event is rate limited across all pods, so in a large batch some pods have none.

## From NodeClaim to initialized Node

The Karpenter provider has to make the kubelet register with the `karpenter.sh/unregistered` taint (effect `NoExecute`), so that nothing runs on the Node before Karpenter has applied the pool's labels and taints. The AWS provider adds it to the kubelet's `--register-with-taints` flag. When a Node shows up without it, Karpenter records an `UnregisteredTaintMissing` event on the `NodeClaim`.

Three conditions on the `NodeClaim` record the launch, and all must be `True` before the claim is `Ready`.

- **`Launched`**: `CloudProvider.Create` returned. Karpenter copies `status.providerID`, `status.imageID`, `status.capacity` and `status.allocatable` from the returned object.
- **`Registered`**: Karpenter looks Nodes up by `spec.providerID` and finds exactly one that equals the claim's `status.providerID`. It adds the finalizer `karpenter.sh/termination` to the Node, copies the claim's labels and taints onto it, removes the `karpenter.sh/unregistered` taint and sets the label `karpenter.sh/registered=true`.
- **`Initialized`**: the Node is `Ready`, the pool's `startupTaints` are gone, known ephemeral taints are gone, every requested extended resource has registered, and every DRA driver the claim expects has published a complete resource pool.

Two timeouts are fixed in the code, not flags: five minutes to launch and fifteen minutes to register, both counted from the `NodeClaim`'s creation. Past either one Karpenter deletes the `NodeClaim`, and the pods go through the provisioner again. When two of a pool's last four claims end that way, Karpenter sets the condition `NodeRegistrationHealthy` to `False` on the `NodePool`. `Initialized` has no timeout.

## How Karpenter removes a Node

Karpenter calls removal disruption. The disruption controller polls every ten seconds and tries its methods in a fixed order, stopping at the first one that acts: emptiness, drift of static `NodePool`s, drift, multi-node consolidation, single-node consolidation. Node repair runs ahead of these when the `NodeRepair` feature gate is on (default off) and `--legacy-node-repair` is not set.

Drift applies when the `NodeClaim` no longer matches its `NodePool`, or when the Karpenter provider's `GetDriftStatus` reports that the VM no longer matches its `NodeClass`. The entries under `spec.disruption.budgets` cap how many Nodes of a pool are disrupted at once. Consolidation takes six steps, the right column of the diagram below:

1. **`Consolidatable`.** Karpenter sets the condition on a `NodeClaim` once `consolidateAfter` has passed since the last pod event on its Node.
2. **Candidates.** A method picks Nodes whose removal the pool's budgets allow.
3. **Taint.** Each candidate Node gets `karpenter.sh/disrupted` with effect `NoSchedule`.
4. **Replacements.** Karpenter creates replacement `NodeClaim`s when the pods need them and waits until those are `Initialized`. Then it deletes the candidate `NodeClaim`. That deletes its Node, which the finalizer from registration holds.
5. **Drain.** The termination controller sets the load balancer exclusion label on the Node, evicts the pods (`Drained`), and waits for the Node's `VolumeAttachment` objects to be deleted (`VolumesDetached`). [Inside a CSI driver](/blog/inside-a-csi-driver/) covers that detach.
6. **Delete.** It calls `CloudProvider.Delete` every five seconds until the provider answers `NodeClaimNotFoundError`. Then it removes the finalizer, and the Node object goes.

A replacement deleted before it is `Initialized`, by a stock-out or a registration timeout, ends the removal at step 4: Karpenter drops the command and takes the taint off the candidates.

![Two columns of six steps. Cluster Autoscaler: an unneeded Node gets the soft taint DeletionCandidateOfClusterAutoscaler, stays unneeded for ten minutes, gets the hard taint ToBeDeletedByClusterAutoscaler, has its pods evicted and is deleted with NodeGroup.DeleteNodes. The cloud controller manager then deletes the Node object. Karpenter: a Consolidatable NodeClaim is picked inside the NodePool budgets, its Node is tainted karpenter.sh/disrupted, replacements reach Initialized, the Node gets the load balancer exclusion label and is drained, and CloudProvider.Delete is called. Karpenter then removes its finalizer from the Node.](./images/autoscaler-scale-down-taints.svg)

*Removing a Node in both projects. The Karpenter column shows the consolidation path.*

The annotation `karpenter.sh/do-not-disrupt: "true"` on a pod, or on a Node, keeps the disruption controller away from that Node. So does a PDB that allows no eviction. On a pod the annotation can also carry a duration such as `"5m"`, counted from the pod's start time.

Expiration is not one of the methods. A separate controller deletes a `NodeClaim` once it is older than `expireAfter`. It checks no budget and starts no replacement first. With the default of `720h` every Node is replaced monthly unless the pool sets `expireAfter: Never`.

## What a cloud has to write for Cluster Autoscaler

The contract for a Cluster Autoscaler provider is two Go interfaces in `pkg/cloudprovider/cloud_provider.go` of the core module. `CloudProvider` answers questions about the whole cloud, and `NodeGroup` is one resizable group. The provider packages and `main.go` stay in `kubernetes/autoscaler` and import the core.

![Two panels with four layers each. Cluster Autoscaler core, module sigs.k8s.io/cluster-autoscaler, calls the CloudProvider and NodeGroup interfaces. A cloud implements them as a provider package or a gRPC server for externalgrpc, or writes nothing and lets the clusterapi provider drive Cluster API, on top of a node group API. Karpenter core, module sigs.k8s.io/karpenter, calls its own CloudProvider interface. A cloud implements it in a provider binary with a NodeClass API and an instance type catalogue, on top of a single-VM API.](./images/autoscaler-provider-boundary.svg)

*The provider boundary of each project. Amber is shared code, blue is what a cloud writes.*

The loop cannot work without these twelve methods:

```go
// CloudProvider
NodeGroups(context.Context) []NodeGroup
NodeGroupForNode(ctx context.Context, node *apiv1.Node) (NodeGroup, error)
Refresh(context.Context) error

// NodeGroup
Id() string
Exist(context.Context) bool
MaxSize(context.Context) int
MinSize(context.Context) int
TargetSize(context.Context) (int, error)
IncreaseSize(ctx context.Context, delta int) error
DeleteNodes(context.Context, []*apiv1.Node) error
DecreaseTargetSize(ctx context.Context, delta int) error
Nodes(context.Context) ([]Instance, error)
```

### How VMs are matched to Nodes

The core decides whether a VM has become a Node by comparing two strings. `Nodes` returns an `Instance` for every VM the cloud says is in the group, including VMs that are not Nodes yet. `getNotRegisteredNodes` in `pkg/clusterstate/clusterstate.go` does the comparison:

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

`Instance.Id` has to be the exact string the kubelet or the cloud controller manager (CCM) writes to `spec.providerID`. `kube-apiserver` rejects a change to that field once it is set: [the overview](/blog/upstream-kubernetes-on-a-cloud/#one-field-joins-the-components) has the rules for both writers.

For each unmatched `Instance` the core builds a placeholder Node whose name and `spec.providerID` are both `Instance.Id`, with no labels, and passes it to `NodeGroupForNode`. So `NodeGroupForNode` has to find the group from the provider ID alone.

Providers read the same field: the AWS provider's `NodeGroupForNode` logs `Node %v has no providerId` and returns no group when it is empty, and the autoscaler then treats that Node as not autoscaled.

### What the core relies on

The signatures do not show what the core assumes.

- **`Instance.Status` is optional and changes the timing.** An `Instance` returned in state `InstanceCreating` with an `ErrorInfo` is not waited for: the core records `ScaleUpFailed`, backs the group off and calls `DeleteNodes` on it. A provider that returns only `Id` makes the core wait the full `--max-node-provision-time` on every stock-out.
- **`DecreaseTargetSize` never deletes a VM.** The interface comment says it "doesn't permit to delete any existing node".
- **`IncreaseSize` and `DeleteNodes` return after the size has changed.** Both comments say the method "should wait until node group size is updated". `DeleteNodes` also lowers the target size by the Nodes it removes.

### Three ways to supply a provider

A provider package compiled into the binary is the first of three routes.

The second is no code. A cloud with [a Cluster API infrastructure provider](/blog/inside-cluster-api-and-kubeadm/) uses the in-tree `clusterapi` provider, which scales any `MachineDeployment`, `MachineSet` or `MachinePool` that carries both of these annotations:

```text
cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size
cluster.x-k8s.io/cluster-api-autoscaler-node-group-max-size
```

Scale from zero is the exception: the template then needs the Node's shape, from capacity the infrastructure provider publishes on its machine template or from capacity annotations on the group.

The third is `externalgrpc`, which turns the two interfaces into a gRPC service named `CloudProvider` with 15 RPCs. The autoscaler runs with `--cloud-provider=externalgrpc` and a `--cloud-config` file that holds the server's `address`, its TLS files and a `grpc_timeout` (default `5s`) per call. The project's `POLICY.md` lists this route first for a new integration.

## What a cloud has to write for Karpenter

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

`GetInstanceTypes` is the catalogue. Each `InstanceType` carries its capacity, its overhead and a list of offerings. An offering has its own requirements (the zone and the capacity type), a `Price` and an `Available` flag.

Here too the core assumes more:

- **`Create` is called again until it succeeds or five minutes pass.** Any error other than the typed ones leaves `Launched` at `Unknown` and requeues the claim, so `Create` has to be idempotent per `NodeClaim`.
- **Typed errors change the outcome.** On `InsufficientCapacityError` or `NodeClassNotReadyError` the core deletes the `NodeClaim`. A `CreateError` sets the reason and message of the `Launched` condition.
- **`GetInstanceTypes` returns every type**, "even those with no offerings available". A `NodeClaim` older than one hour whose type is missing from the list, or has no offering for its zone and capacity type, is marked `Drifted` with reason `InstanceTypeNotFound` and replaced.
- **Every `Offering` needs `Compatible: true`.** Its comment says "an offering that leaves it false is never Launchable".
- **`List` is complete.** Every two minutes a garbage collector deletes each `Registered` `NodeClaim` whose `status.providerID` is not in `List`, unless its Node is still `Ready`.
- **`Delete` and `Get` answer `NodeClaimNotFoundError` for a VM that is gone.** `Delete` returns `nil` while the VM is terminating. For a Node that is not `Ready`, that error from `Get` makes the core skip the drain.

There is no gRPC option. A Karpenter provider is its own binary that imports `sigs.k8s.io/karpenter` as a library, so each provider pins a core version, and the interface moves between minor versions. From core `v1.15.3` to `v1.16.0` it changed in three places. `IsDrifted`, which returned a reason, became `GetDriftStatus`, which returns a `DriftStatus` with an `Action` of `NoOp`, `ReplaceNode` or `RebootNode`. `Reboot` gained the `reason` parameter. `Offering` gained `Compatible`.

The core README links fifteen providers, GCP and OCI among them. The three read for this post build against older cores. `karpenter-provider-cluster-api` pins `v1.8.2`, so a cluster on it does not run the core described here.

## What both need from the other components

Each autoscaler starts a VM and waits for other components in this series to finish the Node.

**Machines and bootstrap.** The VM's boot configuration comes from the node group's template, the Cluster API bootstrap provider or the Karpenter provider's `NodeClass`. [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) covers the join. Neither autoscaler looks at image pulls: without [a kubelet credential provider](/blog/inside-the-kubelet-credential-provider/), pods with private images sit in `ImagePullBackOff` on capacity the autoscaler counts as delivered.

**Cloud controller manager.** The Node needs `spec.providerID` and its zone and instance type labels from [the CCM](/blog/inside-the-cloud-controller-manager/). Karpenter treats the CCM's `uninitialized` taint as a known ephemeral taint, so a `NodeClaim` stays short of `Initialized` until the CCM removes it. The CCM also finishes a Cluster Autoscaler removal: the autoscaler's FAQ leaves the Node object to the cloud node controller, the CCM's `cloud-node-lifecycle-controller`. Karpenter's own finalizer does that job, also for a Node deleted by hand: the Node is drained and its VM terminated.

**Service load balancer controller.** Each autoscaler marks a Node before it drains it: Cluster Autoscaler with the `ToBeDeletedByClusterAutoscaler` taint, Karpenter's termination controller with this label, set to `karpenter`:

```text
node.kubernetes.io/exclude-from-external-load-balancers
```

The CCM's `service-lb-controller` reads both, and only a change to the label starts a load balancer sync: [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/) has the mechanism.

**Pod network.** Cluster Autoscaler treats a Node with `NetworkUnavailable=True` as not ready, and Karpenter waits for `Ready`. Neither core reads pod CIDRs, cloud routes or free subnet addresses, so the VM starts even when one of them has run out. What follows depends on the network model in [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/). The one network number each simulation has is the `pods` capacity of the template or the `InstanceType`, so it has to match the addresses the network can give a Node. A Karpenter provider can know more: `karpenter-provider-aws` counts EC2's `InsufficientFreeAddressesInSubnet` among its capacity errors.

**CSI driver.** Zonal volumes constrain both simulations. Karpenter reads the node affinity of a pod's bound `PersistentVolume`, or the `allowedTopologies` of an unbound claim's `StorageClass`. It puts that on the `NodeClaim` as a requirement. `InstanceType.VolumeAttachmentLimits` is keyed by CSI driver name, and a registered Node's `CSINode` takes precedence over it. Cluster Autoscaler reads `CSINode` objects into its simulation (`--enable-csi-node-aware-scheduling`, default `true`). For zones its FAQ says to "use separate node groups per zone", because in a multi-zone group the cloud picks the zone of the new VM. The topology keys come from [the CSI driver](/blog/inside-a-csi-driver/).

## Choosing between them

The choice follows from what the cloud's API offers and who pays for the difference.

- **Cluster Autoscaler** needs a node group API: a target size, a member list and a way to delete one named member. The provider is the twelve methods above, a gRPC server, or no code with Cluster API. The platform team pays: one group per VM shape, and per zone when workloads use zonal volumes.
- **Karpenter** needs a single-VM API and a catalogue with prices and per-zone availability. Whoever writes the provider pays: a binary and a `NodeClass` API, released in step with the core. The Cluster API provider's README at `v0.3.0` calls it "an experimental proof of concept": creating and deleting nodes are checked off, drift and consolidation are not.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# Pod events, from the scheduler and from either autoscaler
kubectl describe pod <pod>

# Cluster Autoscaler's status: node counts, group targets, backoff
kubectl -n kube-system get configmap cluster-autoscaler-status -o yaml

# Cluster Autoscaler's group events, which are recorded on that ConfigMap
kubectl -n kube-system get events \
  --field-selector involvedObject.name=cluster-autoscaler-status

# The string both autoscalers match a VM by
kubectl get nodes -o custom-columns=NAME:.metadata.name,ID:.spec.providerID

# Karpenter's objects, then one claim's conditions and events
kubectl get nodepools,nodeclaims
kubectl describe nodeclaim <name>
```

The ConfigMap's `data.status` is YAML: a `clusterWide` block, and under `nodeGroups` one entry per group with `health` and `scaleUp`.

### With Cluster Autoscaler

- **Pods stay `Pending` with a `NotTriggerScaleUp` event.** The message starts with `pod didn't trigger scale-up:` and lists each reason with the number of node groups it applies to. `max node group size reached`, `in backoff after failed scale-up` and `max total nodes in cluster reached` name their own cause. A scheduler predicate message means no group's template fits the pod. For an empty group that points at `TemplateNodeInfo`.
- **Pods stay `Pending` with no autoscaler event, after a recent scale-up.** The autoscaler packed the pods onto placeholder Nodes. It writes `NotTriggerScaleUp` only in a pass with no scale-up. The group's `health.cloudProviderTarget` is above its `health.nodeCounts.registered.ready`.
- **Pods stay `Pending` with no autoscaler event, and `clusterWide.health.status` is `Unhealthy`.** The autoscaler stops when more than three Nodes and more than 45 percent of Nodes are unready (`--ok-total-unready-count`, `--max-total-unready-percentage`). It records a `ClusterUnhealthy` event on the ConfigMap.
- **The group grew and no Node joined.** The VMs count under `health.nodeCounts.unregistered`. After `--max-node-provision-time` the events are `ScaleUpTimedOut` and then `DeleteUnregistered`, and the group's `scaleUp.status` is `Backoff`. With no `DeleteUnregistered`, look for a log line that starts `Node group min size reached`. The kubelet never registered: read the VM's bootstrap log.
- **Nodes join and the autoscaler still counts them as unregistered.** `spec.providerID` is empty or does not equal the `Id` its provider returns from `Nodes`.
- **An idle Node is never removed.** The metric `unremovable_nodes_count` (prefix `cluster_autoscaler_`) counts such Nodes by a `reason` label. `NotUnneededLongEnough`, `NoPlaceToMovePods`, `BlockedByPod`, `ScaleDownDisabledAnnotation` and `NodeGroupMinSizeReached` name their own cause. `NotAutoscaled` means the Node belongs to no node group, which leads back to `spec.providerID`.

### With Karpenter

- **Karpenter creates no `NodeClaim`.** Karpenter writes its own `FailedScheduling` event on the pod, with a message that starts `Failed to schedule pod,`. A message that contains `exceed limits for nodepool` means the pool is at its `limits`. A `NoCompatibleInstanceTypes` event on the `NodePool` means its requirements filtered out every type. The pool's `NodeClassReady` condition reports a `NodeClass` that is not usable.
- **A `NodeClaim` appears and is gone seconds later.** A stock-out leaves no claim to describe, only an `InsufficientCapacityError` event on the pod. The message has `nominated for this pod failed to launch` and the Karpenter provider's error. That event is rate limited like `Nominated`. The fallback is the Karpenter log line `failed launching nodeclaim`.
- **A `NodeClaim` stays short of `Registered`.** `Launched` at `Unknown` carries the error from `Create`, with reason `LaunchFailed` or one the provider chose. `Registered` at `Unknown` with reason `NodeNotFound` and message `Node not registered with cluster` means the VM exists and no Node has its provider ID.
- **A `NodeClaim` is `Registered` and not `Initialized`.** The condition is `Unknown` and the reason names the gap: `NodeNotReady`, `StartupTaintsExist`, `KnownEphemeralTaintsExist`, `ResourceNotRegistered` or `DRADriverPoolsNotPublished`.
- **An idle or half-empty Node is never removed.** An `Unconsolidatable` event on the Node carries the reason as its message, for example `Can't replace with a cheaper node`. A `DisruptionBlocked` event on the Node names a PDB or the `karpenter.sh/do-not-disrupt` annotation. The same reason on the `NodePool`, with a message ending `due to blocking budget`, means the budget allows no disruption now.

## Where each reader goes next

The two loops run unchanged on every cloud, so the next step depends on which side of the provider interface the reader works.

- **Platform teams.** Check `spec.providerID` on every Node before installing either autoscaler. If it is empty, the fix is in [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/). Before autoscaling a workload with zonal volumes, read [Inside a CSI driver](/blog/inside-a-csi-driver/).
- **Neoclouds.** [Choosing between them](#choosing-between-them) lists what each contract takes. A cloud with an infrastructure provider can start with neither: see [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/).
- **Hyperscaler engineers.** Cluster Autoscaler `1.37.0` moved its core to `sigs.k8s.io/cluster-autoscaler` and added a `context.Context` to the provider methods. Karpenter `v1.16.0` changed its interface in three places. The other components a new Node depends on are in [the overview post](/blog/upstream-kubernetes-on-a-cloud/).

The names in this post were checked against `cluster-autoscaler-1.37.0`, `sigs.k8s.io/cluster-autoscaler` `v0.0.0-k8s.v1.37.1`, Karpenter `v1.16.0` (and `v1.15.3` for the interface comparison), `karpenter-provider-aws` `v1.15.5` (core `v1.15.3`; its `v1.16.0` pins core `v1.16.0`), `karpenter-provider-azure` `v1.15.2` (core `v1.15.1`), `karpenter-provider-cluster-api` `v0.3.0`, `k8s.io/cloud-provider` `v0.38.0` and Kubernetes `v1.38.0` on 2026-12-26. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#sig-autoscaling` on Kubernetes Slack.
