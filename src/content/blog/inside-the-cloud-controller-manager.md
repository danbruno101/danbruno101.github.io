---
title: "Inside the cloud controller manager"
description: "How a cloud controller manager is built on k8s.io/cloud-provider: what a cloud implements, what the binary does at start, how Nodes are initialized and removed, how the AWS, Azure, GCP and OCI providers differ, and what to check when a Node stays tainted or the CCM will not start."
pubDate: 2026-12-24T10:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 2
---

A Node that keeps the `node.cloudprovider.kubernetes.io/uninitialized` taint and a Service whose `EXTERNAL-IP` stays `<pending>` are failures of the same binary, the cloud controller manager (CCM). Finding the cause means knowing which of its four controllers owns the field, which method of the provider it called, and what it does with an error.

[The overview post](/blog/upstream-kubernetes-on-a-cloud/) shows where the CCM comes up among the components a builder adds to upstream Kubernetes. This post follows the binary from `main` to a deleted Node, for three readers:

- **Platform teams** running a CCM they did not write, on a cluster they built.
- **Neoclouds** writing a provider for a cloud that has none.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who know one provider well and want to see what is shared with the others.

Everything below was read from `k8s.io/cloud-provider` `v0.38.0`, Kubernetes `v1.38.0` and the provider versions listed under "How four providers differ".

## What a cloud has to write

A CCM is one binary with several controllers and one leader at a time, like `kube-controller-manager`. Four layers go into it, and a cloud writes the top two.

![Layers of a cloud controller manager binary. A provider package implements cloudprovider.Interface and registers itself. A main function passes it to the cloud-provider app. The k8s.io/cloud-provider library supplies the leader election loop and four controllers: cloud-node-controller, cloud-node-lifecycle-controller, service-lb-controller and node-route-controller. k8s.io/controller-manager supplies the --controllers flag, the healthz handler and the client builders.](./images/ccm-binary-anatomy.svg)

*The two blue layers are per cloud. The two grey layers are shared packages, and each CCM carries the release it was built on.*

The provider package registers a factory under a name. This is the call in `cloud-provider-aws` (`pkg/providers/v1/aws.go`):

```go
const ProviderName = "aws"

func init() {
	cloudprovider.RegisterCloudProvider(ProviderName,
		func(config io.Reader) (cloudprovider.Interface, error) {
			// parse the cloud config, build the SDK clients, return the Cloud
		})
}
```

`main` then needs very little. [`sample/basic_main.go`](https://github.com/kubernetes/cloud-provider/blob/v0.38.0/sample/basic_main.go) in `kubernetes/cloud-provider` is 98 lines. It hands `app.NewCloudControllerManagerCommand` two things of its own: a `cloudInitializer` function and a map of controllers.

`cloudInitializer` calls `cloudprovider.InitCloudProvider` with the values of two flags. `--cloud-provider` picks the registered name, and `--cloud-config` is a file path whose contents reach the factory as the `io.Reader` (`nil` when the flag is empty). The format of that file is the CCM provider's own.

The map starts from `app.DefaultInitFuncConstructors`, which holds the four shared controllers: `cloud-node-controller`, `cloud-node-lifecycle-controller`, `service-lb-controller` and `node-route-controller`. A cloud has two places to add loops of its own:

- **The controller map.** Its entries run under the same leader election and answer to `--controllers`. AWS registers `tagging` there. GCP registers `node-ipam-controller` and four GKE controllers, and re-registers the two Node controllers behind an informer that hides Nodes labelled as unmanaged. `tagging` and the four GKE controllers are disabled by default, so `--controllers=*` does not start them. Azure builds its own command and controller list.
- **`Initialize`.** OCI starts its node info controller as a goroutine from the provider's `Initialize` method. `--controllers` neither lists nor stops it.

## The interface

Everything a controller needs from the cloud goes through one Go interface in `k8s.io/cloud-provider`, `cloudprovider.Interface`. It is a set of getters, one per job:

```go
type Interface interface {
	Initialize(clientBuilder ControllerClientBuilder, stop <-chan struct{})
	LoadBalancer() (LoadBalancer, bool)
	Instances() (Instances, bool)
	InstancesV2() (InstancesV2, bool)
	Zones() (Zones, bool) // deprecated in favor of InstancesV2
	Clusters() (Clusters, bool)
	Routes() (Routes, bool)
	ProviderName() string
	HasClusterID() bool
}
```

Every getter returns a `bool`, so a CCM provider can decline a job. `LoadBalancer()` returning `false` skips the Service controller, and `Routes()` returning `false` skips the route controller. The two Node controllers are skipped only when both `Instances()` and `InstancesV2()` return `false`. None of the four controllers calls `Clusters()`.

The two Node controllers work through `InstancesV2`:

```go
type InstancesV2 interface {
	InstanceExists(ctx context.Context, node *v1.Node) (bool, error)
	InstanceShutdown(ctx context.Context, node *v1.Node) (bool, error)
	InstanceMetadata(ctx context.Context, node *v1.Node) (*InstanceMetadata, error)
}
```

The five methods of `LoadBalancer` are in [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/). `Routes` is in [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/).

Every method of `LoadBalancer` and `Routes` takes a `clusterName`:

```go
ListRoutes(ctx context.Context, clusterName string) ([]*Route, error)
```

It is the value of `--cluster-name`, which defaults to `kubernetes`. Two clusters in one cloud account that both keep the default hand their providers the same name for load balancers and routes, so set it per cluster.

`HasClusterID()` is read once, at start. When it returns `false`, the sample's `cloudInitializer` exits with `no ClusterID found` unless the deprecated `--allow-untagged-cloud` flag is set. Azure, GCP and OCI return a constant `true`. AWS has a real ID: `KubernetesClusterID` in the cloud config, or a `kubernetes.io/cluster/<id>` tag on the EC2 instance the CCM runs on. At `v1.38.0` its factory fails without one, so an untagged AWS control plane exits earlier, with `AWS cloud failed to find ClusterID`.

Four controllers call these methods.

![Diagram of the four controllers in a cloud controller manager. Node initialization, Node cleanup, load balancers and routes each read and write Kubernetes objects on one side and call instances, load balancers or route tables in the cloud API on the other. Load balancers are one per Service or one shared.](./images/ccm-four-controllers.svg)

*Each controller, the interface method it calls, and what changes on either side.*

## What the binary does at start

Whether CCM pods restart in a loop, or run and do nothing, is decided in the first seconds of the process. The order is in `app/controllermanager.go`, and its two halves fail differently.

![Start-up order of a cloud controller manager in six steps. On every replica the provider factory runs, the HTTPS server starts on port 10258 and leader election begins. On the leader only, cloud.Initialize runs, each controller's init function logs Started or Skipping, and the controllers run until the Lease cannot be renewed, which logs leaderelection lost and exits with code 1.](./images/ccm-startup-order.svg)

*Steps 1 to 3 run on every replica, steps 4 to 6 on the one that holds the Lease.*

**Step 1 runs the CCM provider's factory, before any election.** An exit here takes down every replica at once. These are the sample's strings, which a provider's `main` can reword:

```text
Cloud provider could not be initialized: unknown cloud provider "x"
Cloud provider could not be initialized: could not init cloud provider "x": <error>
Cloud provider is nil
no ClusterID found
```

The first is a name this binary never registered. The second carries the factory's own error, such as a cloud config it cannot parse. The third is `--cloud-provider` left empty or set to `external`, which is the kubelet's value and not the CCM's.

AWS's `main` reads an empty `--cloud-provider` as `aws` and rejects any other name with:

```text
unknown cloud provider x, only 'aws' and 'aws/v2' are supported
```

Azure's binary builds its cloud after it wins the Lease, so only the leader exits, with `cloud provider is nil` and a hint to check `--cloud-config`.

**Steps 2 and 3 are the same on every replica.** The HTTPS server comes up on `--secure-port` (default 10258) with `/healthz` and `/metrics`, on standbys too. Leader election uses the Lease `cloud-controller-manager` in `kube-system`, with a renew deadline of 10s by default. A leader that cannot renew in that time logs `leaderelection lost` and exits with code 1, so that line points at the pod's path to `kube-apiserver`, not at the cloud.

**Steps 4 to 6 run only on the leader.** `cloud.Initialize(clientBuilder, stop)` gives the provider its Kubernetes clients, and `SetInformers` follows if the provider implements `cloudprovider.InformerUser`. Then each controller's init function runs, and the log has one line per entry in the map:

```text
Started "cloud-node-controller"
Skipping "node-route-controller"
"tagging" is disabled
```

`Skipping` means the init function declined to start. The line before it says why: the cloud provider `does not support instances`, `does not support external load balancers` or `does not support routes`, or `--configure-cloud-routes: false`.

An init function that returns an error logs `Error starting "<name>"`, and the process exits with `error running controllers`. Only a leader gets this far, so the pods fail one after another, each when it wins the Lease.

## `cloud-node-controller`: initializing a Node

This controller fixes the first symptom of a cluster without a CCM: Nodes with no `spec.providerID` and no zone labels, which accept only pods that tolerate the `uninitialized` taint. It is a handshake. The kubelet marks the Node as waiting, and the CCM fills it in and releases it.

![Sequence diagram in five steps. The kubelet registers a Node with the uninitialized taint. The CCM's node controller sees the tainted Node, calls InstanceMetadata on the cloud API, gets back the provider ID, instance type, zone, region and addresses, writes them to the Node and removes the taint.](./images/ccm-node-initialization.svg)

*The handshake between the kubelet and the CCM for one new Node.*

A kubelet started with `--cloud-provider=external` registers its Node with the taint (step 1). Every Node add or update puts the Node's name on a work queue with `--concurrent-node-syncs` workers (default 1), and a worker runs `syncNode` (step 2). For a Node without the taint, `syncNode` only keeps the stable topology and instance-type labels equal to the beta ones. For a tainted Node it calls `InstancesV2.InstanceMetadata` with the whole Node (step 3) and gets this struct back (step 4):

```go
type InstanceMetadata struct {
	ProviderID       string
	InstanceType     string
	NodeAddresses    []v1.NodeAddress
	Zone             string
	Region           string
	AdditionalLabels map[string]string
}
```

Step 5 is two writes:

1. One update sets `spec.providerID` if the Node has none, adds the labels and removes the taint. `InstanceType`, `Zone` and `Region` are written twice each, under the stable label (`node.kubernetes.io/instance-type`, `topology.kubernetes.io/zone`, `topology.kubernetes.io/region`) and under the older beta one, over any value already there.
2. A status patch writes `status.addresses`.

Success is a `Normal` event with reason `Synced` on the Node and this line in the leader's log:

```text
Successfully initialized node <node> with cloud provider
```

Two histograms time the handshake from Node creation:

```text
node_controller_cloud_provider_taint_removal_delay_seconds
node_controller_initial_node_sync_delay_seconds
```

The method gets a Node, not an ID, so finding the VM is the CCM provider's job. Unless the kubelet ran with `--provider-id`, the provider has only the Node name. AWS reads a name that starts with `i-` as the instance ID and looks any other name up with the EC2 `private-dns-name` filter. A `--hostname-override` that is neither leaves the Node tainted, with `instance not found` as the cause.

A failed sync goes back on the queue with a per-Node backoff that starts at 5ms and doubles up to 1000s. A Node update re-queues it too, so the retry follows the kubelet's status writes. Each attempt logs `error syncing '<node>': <cause>, requeuing`. Three causes keep the taint. Each is one log line, wrapped here:

```text
failed to get instance metadata for node <node>: <provider error>
failed to get instance metadata for node <node>: cloud provider
    does not set node provider ID for node <node>
failed to get node modifiers from cloud provider: provided node ip
    for node "<node>" is not valid: <reason>
```

The second is an `InstancesV2` provider that returned no `ProviderID` for a Node whose kubelet set none. The field is immutable and other controllers need it, so the Node is not released without it. The third is a kubelet `--node-ip` that is not among the addresses the cloud returned.

One path skips the backoff. When the provider returns `nil` metadata and no error, the controller reports success and logs:

```text
Skip sync node <node> because cloud provided nil metadata
```

The taint stays, and the next sync waits for the Node's next update event.

What the node controller does after the taint is gone:

- **It re-reads addresses.** Every `--node-status-update-frequency` (default 5m) it calls `InstanceMetadata` once per initialized Node and patches `status.addresses` if they changed. The worker count is `--concurrent-node-status-updates`, which defaults to the value of `--concurrent-node-syncs`, which is 1. On 5,000 Nodes that is 5,000 provider calls in sequence every five minutes, logged at `--v=2` as `Update 5000 nodes status took <duration>`.
- **It applies `--node-ip`.** A cloud address that matches the kubelet's `alpha.kubernetes.io/provided-node-ip` annotation becomes the only address of its type and is listed first.
- **It writes everything else once.** A wrong `spec.providerID` stays wrong. At initialization `AdditionalLabels` do not overwrite a key the Node already has, and keys under `kubernetes.io` or `k8s.io` are dropped. The alpha gate `CloudNodeAdditionalLabelsReconciliation` (v1.38, off by default) applies the map again on every address refresh, and then a changed value does overwrite.

Other components start from these fields. Cluster API and both autoscalers match VMs to Nodes by `spec.providerID` ([Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/), [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/)). A CSI driver places a zonal disk by the zone label ([Inside a CSI driver](/blog/inside-a-csi-driver/)).

## `cloud-node-lifecycle-controller`: removing a Node

Without this controller `kube-controller-manager` still sets the Node's `Ready` condition to `Unknown` and its pods are evicted, but the Node object for a VM that no longer exists stays until someone deletes it. With this controller and a CCM provider that answers wrongly, Node objects are deleted while their VMs run.

`controllers/nodelifecycle` is a timer, not a queue. Every `--node-monitor-period` (default 5s) it lists all Nodes and does this for each one, `--concurrent-node-lifecycle-syncs` at a time (default 1):

1. `Ready=True`: remove the `node.cloudprovider.kubernetes.io/shutdown` taint if it is there, and stop. A healthy cluster makes no cloud calls from this controller.
2. Otherwise call `InstanceExists`. On `false`, record a `DeletingNode` event and delete the Node object.
3. Otherwise call `InstanceShutdown`. On `true`, add the `shutdown` taint with effect `NoSchedule`.

An error from either call is logged and the Node is left alone until the next tick. For `InstanceExists` the line is `error checking if node <node> exists`. That gives a provider author one rule: when the cloud's API cannot say whether the VM exists, return the error. `false, nil` deletes the Node.

Two cases make the rule harder. Step 2 applies to a Node that has not reported `Ready` yet, so a new Node is checked every 5s until it is `Ready`. A provider whose lookup lags behind VM creation deletes Nodes that have just registered. And a cloud's "not found" can mean something else. OCI's provider treats a 404 from `GetInstance` as a possible authorization error: it lists the compartment's instances and returns the error if a list call fails.

One counter records what the controller asked the cloud and what it heard:

```text
cloud_node_lifecycle_controller_cloud_provider_calls_total{operation,result}
```

`operation="instance_exists"` with `result="instance_not_found"` counts the answers that delete Nodes.

## `service-lb-controller`: load balancers

The third controller turns a Service of `type: LoadBalancer` into a load balancer in the cloud and keeps its backends in step with the cluster's Nodes. Its own post, [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/), covers the `LoadBalancer` interface, one sync step by step, which Nodes become backends and how the four providers differ.

One flag matters when running the binary. `--concurrent-service-syncs` defaults to 1, so one load balancer that takes minutes to create holds up every Service behind it.

## `node-route-controller`: pod CIDR routes

The fourth controller tells the cloud's route table which VM sits behind each Node's pod CIDR, and sets `NetworkUnavailable=False` with reason `RouteCreated` on the Node once the route exists. It belongs to the pod network and is covered there: [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) has the `Routes` interface, one reconcile pass and the other two ways to build a pod network.

Two things matter when running the binary:

- **It is on by default and needs `--cluster-cidr`.** [An empty one stops the CCM at start](/blog/inside-pod-networking-on-a-cloud/#when-it-does-not-work). `--controllers=*,-route` and `--configure-cloud-routes=false` both stop the controller.
- **It reads `spec.podCIDRs` and never writes it.** Something else has to allocate them: `kube-controller-manager` with `--allocate-node-cidrs`, or the provider's own node IPAM controller, which is what Azure's `node-ipam` and GCP's `node-ipam-controller` are. Azure's starts only when the CCM itself runs with `--allocate-node-cidrs=true`.

## How four providers differ

The interface is the same. What each CCM provider does with it is not, and neither is the release of `k8s.io/cloud-provider` each binary is built on.

- **AWS** (`cloud-provider-aws` `v1.38.0`, built on `k8s.io/cloud-provider` `v0.38.0`). Registered name `aws`. Provider IDs look like `aws:///<zone>/<instance-id>`. Implements `InstancesV2` and `Routes`. Its `tagging` controller tags each Node's EC2 instance. It starts with `--controllers=*,tagging`, and the process exits unless `--tags` and `--resources=instance` are set with it.
- **Azure** (`cloud-provider-azure` `v1.37.7`, built on `v0.37.4`). The docs set `--cloud-provider=azure`. Provider IDs are `azure://` followed by the VM's ARM resource ID. Implements `InstancesV2` and `Routes`. The [install docs](https://cloud-provider-azure.sigs.k8s.io/install/azure-ccm/) run the CCM with `--controllers=*,-cloud-node` and move Node initialization into a `cloud-node-manager` DaemonSet.
- **GCP** (`cloud-provider-gcp` at commit `32874fd0d904`, built on `v0.37.3`). Registered name `gce`. Provider IDs are `gce://<project>/<zone>/<instance-name>`. Implements `InstancesV2` and `Routes`. The four GKE controllers are `gkenetworkparamset`, `dynamicpodip`, `gke-service-lb-controller` and `gke-tenant-controller-manager`.
- **OCI** (`oci-cloud-controller-manager` `v1.36.0`, built on `v0.36.1`). Registered name `oci`. Provider IDs are `oci://` followed by the instance OCID. `InstancesV2()` and `Routes()` both return `false`, so Node handling goes through the legacy `Instances` and `Zones` interfaces and no route controller runs. `LoadBalancer()` can be switched off in the cloud config.

The `AdditionalLabels` gate above and `LeaderElectionRecovery`, covered below, both entered at v1.38, so of these four only the AWS binary has them. For a neocloud the list shows the smallest useful provider: `InstancesV2` alone gives Node initialization and cleanup, and `LoadBalancer` is the second step.

## Running it

A CCM that never gets a pod on a fresh control plane node leaves every Node in the cluster tainted. This is an excerpt of the AWS example DaemonSet (`examples/existing-cluster/base`), with the manifest's own two comments:

```yaml
spec:
  template:
    spec:
      nodeSelector:
        node-role.kubernetes.io/control-plane: ""
      tolerations:
      - key: node.cloudprovider.kubernetes.io/uninitialized
        value: "true"
        effect: NoSchedule
      - key: node-role.kubernetes.io/control-plane
        effect: NoSchedule
      serviceAccountName: cloud-controller-manager
      containers:
      - name: aws-cloud-controller-manager
        args:
        - --v=2
        - --cloud-provider=aws
        # Use the superset-role overlay if you don't want a token per controller
        - --use-service-account-credentials=true
        # Set --configure-cloud-routes=true if required by your CNI
        - --configure-cloud-routes=false
      hostNetwork: true
```

- **The tolerations have to cover every taint on a fresh control plane node.** There can be three, all `NoSchedule`. The kubelet adds `uninitialized` and `kubeadm` adds `node-role.kubernetes.io/control-plane`. `kube-apiserver` adds `node.kubernetes.io/not-ready` when the Node is created, and `kube-controller-manager` removes it once the Node is `Ready`, which waits for a CNI plugin. The AWS and OCI manifests tolerate the first two, so there the CNI plugin goes first and its pods have to tolerate `uninitialized`. GCP's manifest also tolerates `not-ready`, so its CCM can go first.
- **`hostNetwork: true`** lets the kubelet start the pod without a CNI plugin, and lets the pod reach `kube-apiserver` and the cloud's metadata endpoint from the node's own address. It does not get the pod scheduled.
- **Azure's example has a different shape.** It is a Deployment that selects and tolerates only `node-role.kubernetes.io/master`, a label `kubeadm` `v1.38.0` does not set. It leaves the `uninitialized` taint to `cloud-node-manager`, whose DaemonSet tolerates every `NoSchedule` and `NoExecute` taint.
- **`--use-service-account-credentials`** makes each controller build its client from a service account in `kube-system`. Without the flag every controller uses the CCM pod's identity, hence the superset-role overlay.
  - The accounts are `node-controller` (shared by the two Node controllers), `service-controller` and `route-controller`.
  - `kube-apiserver` already bootstraps a `ClusterRole` for each, `system:controller:node-controller` and so on, bound to that account.
  - The CCM's own account needs `get` on those accounts and `create` on `serviceaccounts/token`. The AWS example's `controller-credentials-role.yaml` grants both.
- **The sample's client names cost a neocloud that RBAC.** `sample/basic_main.go` renames the four clients to `mycloud-external-...`. Its comment says the controllers then "will not use the API server bootstrapped RBAC". A provider copied from the sample deletes those lines or ships a `ClusterRole` for each new name.

`--controllers` takes the four names in the headings above, or the aliases `cloud-node`, `cloud-node-lifecycle`, `service` and `route`.

A hosted control plane has no control plane nodes to select. The four shared controllers call only `kube-apiserver` and the cloud's API, so the CCM can run beside a hosted `kube-apiserver` with `--kubeconfig`. What changes is where the CCM's cloud identity comes from:

- **AWS.** The factory asks the EC2 metadata service which instance it runs on, unless the cloud config's `[Global]` section sets `VPC`, `KubernetesClusterID` and either `SubnetID` or `RoleARN`.
- **Azure.** `azure.json` carries a service principal (`aadClientId`, `aadClientSecret`) or `useManagedIdentityExtension`.
- **GCP.** Tokens come from the GCE metadata server unless the cloud config sets `token-url`.
- **OCI.** The cloud config takes an API signing key under `auth`, or `useInstancePrincipals`, or `useWorkloadIdentity`.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# Which Nodes are still waiting for a CCM, and which have a provider ID?
kubectl get nodes -o custom-columns=\
'NAME:.metadata.name,PROVIDER:.spec.providerID,TAINTS:.spec.taints[*].key'

# Which copy holds the Lease? The part before "_" is the hostname,
# which is the node's own under hostNetwork.
kubectl -n kube-system get lease cloud-controller-manager \
  -o jsonpath='{.spec.holderIdentity}'

# Did the CCM delete a Node, and which one?
kubectl get events -A --field-selector reason=DeletingNode

# Why is a load balancer pending?
kubectl get events -A --field-selector reason=SyncLoadBalancerFailed

# Azure: is there a cloud-node-manager pod on the tainted Node?
kubectl -n kube-system get pods -l k8s-app=cloud-node-manager -o wide
```

- **Every Node tainted, and no CCM pod or a `Pending` one.** The pod does not tolerate a taint on the control plane node: `uninitialized`, or `not-ready` when no CNI plugin is installed yet. A DaemonSet reports `status.desiredNumberScheduled` of 0, because its controller creates no pod for a Node with an untolerated `NoSchedule` taint. A Deployment has a `Pending` pod whose `FailedScheduling` event says `node(s) had untolerated taint(s)`.
- **Every CCM pod restarts at once.** The provider factory failed on all replicas. The last log line is one of those under step 1.
- **CCM pods restart one after another.** An init function failed on each replica that won the Lease. Look for `Error starting` before `error running controllers`.
- **One Node tainted, the others fine.** Look for `error syncing '<node>'` in the leader's log. A Node name the cloud does not know, or credentials scoped to another account or project, both end there. If there is none, look for `Skip sync node <node>`: the provider returned `nil` metadata. On Azure look at the `cloud-node-manager` pod on that Node for `failed to initialize node at cloudprovider`. Without that pod the Node keeps the taint.
- **Node objects disappear while the VM is running.** `InstanceExists` returned `false, nil` for a live VM. The `DeletingNode` events name the Nodes.
- **`EXTERNAL-IP` stays `<pending>`.** Start from the `SyncLoadBalancerFailed` events. With no events on the Service, look for `Skipping "service-lb-controller"` in the leader's log (the provider's `LoadBalancer()` returned `false`) or a `spec.loadBalancerClass` on the Service. [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/) has the other causes.
- **Nodes `Ready`, pods on different Nodes cannot reach each other.** Where the CNI plugin expects cloud routes, look for `Skipping "node-route-controller"` in the leader's log. [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers the routes and `spec.podCIDRs`.

## Where the CCM is going

Two pieces of upstream work change how a CCM runs and how it is tested.

**Leader election recovery.** [KEP-6361](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/6361-leader-election-recovery) is alpha in v1.38, behind the `LeaderElectionRecovery` gate (off by default). With the gate on, a `kube-controller-manager` that fails to renew its Lease keeps running with its writes blocked, and resumes when it gets the Lease back. In a CCM at `v0.38.0` the feature gate routes the controllers' Kubernetes clients through the elector's write gate, which closes on a failed renew. The CCM then still logs `leaderelection lost` and exits. The comment in `app/controllermanager.go` gives the reason: "A replica that loses its lease still exits, since cloud provider API calls are not gated". The KEP's README says both controller managers keep running, so for the CCM the code is the reference.

**Running the official tests against any CCM and cloud.** elmiko's draft KEP is [Modular Cloud Controller Manager Testing](https://hackmd.io/@elmiko/ByfaBO4JJe) (no KEP number as of 2026-12-26). It proposes one interface for the infrastructure-specific steps, so the e2e tests in `k8s.io/kubernetes` for Node deletion and a Service of `type: LoadBalancer` can run on any provider. Until it lands, `k8s.io/cloud-provider/fake` is the stand-in for a cloud in unit tests.

## Where each reader goes next

The start-up order and the two Node loops come from one library, and each reader does something different with them.

- **Platform teams.** Set `--cluster-name` per cluster, compare the CCM pod's tolerations with a fresh node's taints, and read which controllers the leader logged as `Started`. The next post, [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/), takes the third of them apart.
- **Neoclouds.** Copy `sample/basic_main.go` without its client names, implement `InstancesV2`, and return an error from `InstanceExists` whenever the answer is unknown. Whether `Routes` is worth writing depends on the pod network, which [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers.
- **Hyperscaler engineers.** The four controllers come from the same package in every CCM, so a change in `k8s.io/cloud-provider` (KEP-6361 is one) reaches each binary at its next dependency bump. [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/) covers another of the four components SIG Cloud Provider owns.

The names in this post were checked against `k8s.io/cloud-provider` `v0.38.0`, `k8s.io/controller-manager` `v0.38.0`, `k8s.io/client-go` `v0.38.0`, Kubernetes `v1.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7` and its install docs, `cloud-provider-gcp` at commit `32874fd0d904`, `oci-cloud-controller-manager` `v1.36.0`, the KEP-6361 README and the draft testing KEP on 2026-12-26. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
