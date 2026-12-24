---
title: "Inside the cloud controller manager"
description: "How a cloud controller manager is built on k8s.io/cloud-provider: the interface a cloud implements, each controller's loop and defaults, how the AWS, Azure, GCP and OCI providers differ, and what to check when a Node stays tainted or a load balancer stays pending."
pubDate: 2026-12-24T10:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 2
---

A Node that keeps the `node.cloudprovider.kubernetes.io/uninitialized` taint and a Service whose `EXTERNAL-IP` stays `<pending>` are failures of the same binary, the cloud controller manager (CCM). Finding the cause means knowing which of its four controllers owns the field, which method of the provider it called, and what it does with an error.

[The overview post](/blog/upstream-kubernetes-on-a-cloud/) places the CCM among the other components a builder adds to upstream Kubernetes. This post opens it up, for three readers:

- **Platform teams** running a CCM they did not write, on a cluster they built.
- **Neoclouds** writing a provider for a cloud that has none.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who know one provider well and want to see what is shared with the others.

Everything below was read from `k8s.io/cloud-provider` `v0.38.0` and the provider versions named in each section.

## What a provider writes

A CCM is one binary with several controllers and one leader at a time, like `kube-controller-manager`. Four layers go into it, and a cloud writes the top two.

![Layers of a cloud controller manager binary. A provider package implements cloudprovider.Interface and registers itself. A main function passes it to the cloud-provider app. The k8s.io/cloud-provider library supplies four controllers: cloud-node-controller, cloud-node-lifecycle-controller, service-lb-controller and node-route-controller. k8s.io/controller-manager supplies leader election, health checks and metrics.](./images/ccm-binary-anatomy.svg)

*The two blue layers are per cloud. The two grey layers are the same code in every provider's binary.*

The provider package registers a factory under a name. This is the call in cloud-provider-aws (`pkg/providers/v1/aws.go`):

```go
const ProviderName = "aws"

func init() {
	cloudprovider.RegisterCloudProvider(ProviderName, func(config io.Reader) (cloudprovider.Interface, error) {
		// parse the cloud config, build the SDK clients, return the Cloud
	})
}
```

`main` then needs very little. [`sample/basic_main.go`](https://github.com/kubernetes/cloud-provider/blob/master/sample/basic_main.go) in `kubernetes/cloud-provider` is 98 lines, and this is its core:

```go
func main() {
	ccmOptions, err := options.NewCloudControllerManagerOptions()
	if err != nil {
		klog.Fatalf("unable to initialize command options: %v", err)
	}

	fss := cliflag.NamedFlagSets{}
	command := app.NewCloudControllerManagerCommand(ccmOptions, cloudInitializer,
		controllerInitializers(), names.CCMControllerAliases(), fss, wait.NeverStop)
	code := cli.Run(command)
	os.Exit(code)
}
```

`cloudInitializer` calls `cloudprovider.InitCloudProvider` with the values of two flags. `--cloud-provider` picks the registered name, and `--cloud-config` is a file path whose contents reach the factory as the `io.Reader`. The format of that file is the provider's own.

`controllerInitializers()` starts from `app.DefaultInitFuncConstructors`, a map with the four shared controllers. A provider adds its own controllers to the same map, so they run under the same leader election. AWS adds `tagging` that way, and GCP adds `node-ipam-controller` and `gkenetworkparamset`. Azure builds its own command and controller list, with a `node-ipam` controller in it.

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

Every getter returns a `bool`, so a provider can decline a job, and the controller for that job does not start. Three sub-interfaces carry the work:

```go
type InstancesV2 interface {
	InstanceExists(ctx context.Context, node *v1.Node) (bool, error)
	InstanceShutdown(ctx context.Context, node *v1.Node) (bool, error)
	InstanceMetadata(ctx context.Context, node *v1.Node) (*InstanceMetadata, error)
}

type LoadBalancer interface {
	GetLoadBalancer(ctx context.Context, clusterName string, service *v1.Service) (status *v1.LoadBalancerStatus, exists bool, err error)
	GetLoadBalancerName(ctx context.Context, clusterName string, service *v1.Service) string
	EnsureLoadBalancer(ctx context.Context, clusterName string, service *v1.Service, nodes []*v1.Node) (*v1.LoadBalancerStatus, error)
	UpdateLoadBalancer(ctx context.Context, clusterName string, service *v1.Service, nodes []*v1.Node) error
	EnsureLoadBalancerDeleted(ctx context.Context, clusterName string, service *v1.Service) error
}

type Routes interface {
	ListRoutes(ctx context.Context, clusterName string) ([]*Route, error)
	CreateRoute(ctx context.Context, clusterName string, nameHint string, route *Route) error
	DeleteRoute(ctx context.Context, clusterName string, route *Route) error
}
```

`clusterName` is the value of `--cluster-name`, which defaults to `kubernetes`. Two clusters in one cloud account that both keep the default hand their providers the same name for load balancers and routes, so set it per cluster.

`HasClusterID()` has a sharp edge. When it returns `false`, the sample's `cloudInitializer` exits with "no ClusterID found" unless the deprecated `--allow-untagged-cloud` flag is set.

![Diagram of the four controllers in a cloud controller manager. Node initialization, Node cleanup, load balancers and routes each read and write Kubernetes objects on one side and call instances, load balancers or route tables in the cloud API on the other.](./images/ccm-four-controllers.svg)

*Each controller, the interface method it calls, and what changes on either side.*

## `cloud-node-controller`: initializing a Node

This controller fixes the first symptom of a cluster without a CCM: Nodes with no `spec.providerID` and no zone labels. It is a handshake. The kubelet marks the Node as waiting, and the CCM fills it in and releases it.

![Sequence diagram. The kubelet registers a Node with the uninitialized taint. The CCM's node controller sees the tainted Node, calls InstanceMetadata on the cloud API, gets back the provider ID, instance type, zone, region and addresses, writes them to the Node and removes the taint.](./images/ccm-node-initialization.svg)

*The handshake between the kubelet and the CCM for one new Node.*

A kubelet started with `--cloud-provider=external` registers its Node with the `uninitialized` taint. `controllers/node` picks the Node up from a work queue (`--concurrent-node-syncs`, default 1) and runs `syncNode`:

1. If the Node has no `uninitialized` taint, it only reconciles the labels and returns.
2. It calls `InstancesV2.InstanceMetadata` with the whole Node. The answer is this struct:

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

3. It sets `spec.providerID` if the Node has none. It writes `InstanceType`, `Zone` and `Region` twice each, under the stable label (`node.kubernetes.io/instance-type`, `topology.kubernetes.io/zone`, `topology.kubernetes.io/region`) and under the older beta one.
4. It removes the taint in the same update as the labels and `providerID`, then writes `status.addresses`.

The method gets a Node, not an instance ID, so finding the instance is the provider's job. A kubelet started with `--provider-id` has already put the ID in `spec.providerID`. Without that flag the provider has only the Node name to search by. A hostname the cloud cannot map back to an instance leaves the Node tainted, and the CCM logs `failed to get instance metadata for node`.

Three behaviors of this controller are easy to miss:

- **An empty `ProviderID` is an error.** If the provider returns none and the kubelet set none, `syncNode` fails with "cloud provider does not set node provider ID" and the taint stays. The source comment gives the reason: the field is immutable and other controllers need it, so the Node is not released without it.
- **`nil` metadata skips the Node.** The log line is "Skip sync node ... because cloud provided nil metadata", and the taint stays.
- **Addresses keep being refreshed, labels and `providerID` do not change.** Every `--node-status-update-frequency` (default 5m) the controller asks the cloud for each initialized Node's addresses again. When the kubelet ran with `--node-ip`, it leaves the `alpha.kubernetes.io/provided-node-ip` annotation and the controller keeps only the cloud addresses that match it.

A provider that returns `false` from `InstancesV2()` still works. The controller falls back to the older `Instances` and `Zones` interfaces, which is how OCI's CCM (`v1.36.0`) runs.

## `cloud-node-lifecycle-controller`: removing a Node

`controllers/nodelifecycle` is a timer, not a queue. Every `--node-monitor-period` (default 5s) it lists all Nodes and does this for each one:

1. `Ready=True`: remove the `node.cloudprovider.kubernetes.io/shutdown` taint if it is there, and stop.
2. Otherwise call `InstanceExists`. On `false`, record a `DeletingNode` event and delete the Node object.
3. Otherwise call `InstanceShutdown`. On `true`, add the `shutdown` taint with effect `NoSchedule`.

An error from either call is logged and the Node is left alone until the next tick. That gives a provider author one rule: when the cloud's API cannot say whether the instance exists, return the error. `false, nil` deletes the Node.

Without this controller `kube-controller-manager` still marks the Node `NotReady` and its pods are evicted, but the Node object for a VM that no longer exists stays until someone deletes it.

## `service-lb-controller`: load balancers

The third controller in the binary turns a Service of `type: LoadBalancer` into a load balancer in the cloud and keeps its backends in step with the cluster's Nodes. It is component 3 in the overview and has its own post: [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/) covers the `LoadBalancer` interface, one sync step by step, which Nodes become backends and how the four providers differ.

Two things about it matter when running the binary. `--concurrent-service-syncs` defaults to 1, so one load balancer that takes minutes to create holds up every Service behind it. And a provider whose `LoadBalancer()` getter returns `false` runs a CCM without this controller.

## `node-route-controller`: pod CIDR routes

The fourth controller tells the cloud's route table which instance sits behind each Node's pod CIDR. It belongs to component 4 in the overview, the pod network, and is covered there: [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) has the `Routes` interface, one reconcile pass and the other two ways to build a pod network.

Three things about it matter when running the binary:

- **It is on by default.** It starts when `--configure-cloud-routes` is `true` (the default) and the provider returns `true` from `Routes()`. A cluster whose CNI runs an overlay or takes pod addresses from the cloud's network sets `--configure-cloud-routes=false`.
- **It needs `--cluster-cidr`.** With the controller on and that flag empty, the CCM exits at start with `error running controllers` and an `invalid CIDR[0]` error.
- **It reads `spec.podCIDRs` and never writes it.** Something else has to allocate them: `kube-controller-manager` with `--allocate-node-cidrs`, or the provider's own node IPAM controller, which is what Azure's `node-ipam` and GCP's `node-ipam-controller` are.

## How four providers differ

The interface is the same. What each provider does with it is not.

- **AWS** (`cloud-provider-aws` `v1.38.0`). `--cloud-provider=aws`. Provider IDs look like `aws:///<zone>/<instance-id>`. Implements `InstancesV2` and `Routes`. Adds a `tagging` controller that applies and removes resource tags as Nodes come and go. The example manifest sets `--configure-cloud-routes=false`.
- **Azure** (`cloud-provider-azure` `v1.37.7`). `--cloud-provider=azure`. Provider IDs are `azure://` followed by the VM's ARM resource ID. Implements `InstancesV2` and `Routes`. The [install docs](https://cloud-provider-azure.sigs.k8s.io/install/azure-ccm/) run the CCM with `--controllers=*,-cloud-node` and move Node initialization into a `cloud-node-manager` DaemonSet on every node. Adds a `node-ipam` controller.
- **GCP** (`cloud-provider-gcp` at commit `32874fd0d904`, built from the `providers` directory of the same repo). The registered name is `gce`. Implements `InstancesV2` and `Routes`. Its `main` registers `node-ipam-controller` next to the shared controllers. It also registers `gkenetworkparamset`, `dynamicpodip`, `gke-service-lb-controller` and `gke-tenant-controller-manager`, and those four are disabled by default.
- **OCI** (`oci-cloud-controller-manager` `v1.36.0`). `--cloud-provider=oci`. Provider IDs are `oci://` followed by the instance OCID. `InstancesV2()` and `Routes()` both return `false`, so Node handling goes through the legacy `Instances` and `Zones` interfaces and no route controller runs. `LoadBalancer()` can be switched off in the cloud config.

For a hyperscaler engineer the list shows where behavior can differ for the same Kubernetes version: the extra controllers, the Node-initialization split on Azure, and which interface generation is in use. For a neocloud it shows the smallest useful provider: `InstancesV2` alone gives Node initialization and cleanup, and `LoadBalancer` is the second step.

## Running it

The AWS example DaemonSet (`examples/existing-cluster/base`) shows the parts every CCM install needs:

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
        - --use-service-account-credentials=true
        - --configure-cloud-routes=false
      hostNetwork: true
```

- **The toleration** lets the CCM's pod schedule on a Node that no CCM has initialized yet. Without it the first control plane Node never loses its taint.
- **`hostNetwork: true`** lets it start before a pod network exists. The Azure and OCI example manifests set it too.
- **`--use-service-account-credentials`** gives each controller its own service account and its own RBAC. The comment in the AWS manifest points at a "superset-role overlay" for running without it.
- **Leader election** uses the Lease `cloud-controller-manager` in `kube-system`. A DaemonSet across three control plane Nodes runs three copies with one active.

`--controllers` takes the four names in the headings above, or the aliases `cloud-node`, `cloud-node-lifecycle`, `service` and `route`. `--controllers=*,-route` and `--configure-cloud-routes=false` both stop the route controller.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# Which Nodes are still waiting for a CCM, and which have a provider ID?
kubectl get nodes -o custom-columns='NAME:.metadata.name,PROVIDER:.spec.providerID,TAINTS:.spec.taints[*].key'

# Which copy holds the lock?
kubectl -n kube-system get lease cloud-controller-manager -o jsonpath='{.spec.holderIdentity}'

# Why is a load balancer pending?
kubectl get events -A --field-selector reason=SyncLoadBalancerFailed
```

- **Every Node tainted, CCM pod `Pending`.** The pod lacks the `uninitialized` toleration, or it needs a pod network that cannot start yet.
- **One Node tainted, the others fine.** `InstanceMetadata` fails for that Node. Look for `failed to get instance metadata for node` in the leader's log. A Node name the cloud does not know, or credentials scoped to another account or project, both end here.
- **`EXTERNAL-IP` pending, no events on the Service.** The Service sets `spec.loadBalancerClass`, or `LoadBalancer()` returned `false` and the controller never started.
- **`EXTERNAL-IP` pending, `SyncLoadBalancerFailed` events.** The message is the provider's error, verbatim.
- **Nodes `Ready`, pods on different Nodes cannot reach each other.** The route controller is off and the CNI expected routes, or the Nodes have no `spec.podCIDRs`.
- **Node objects disappear while the VM is running.** `InstanceExists` returned `false, nil` for a live instance.

Two metrics from the node controller measure the handshake, from Node creation to taint removal and to the end of the first sync:

```text
node_controller_cloud_provider_taint_removal_delay_seconds
node_controller_initial_node_sync_delay_seconds
```

## Where the CCM is going

Three pieces of upstream work affect how a CCM runs and how it is tested. They are at different stages: an alpha feature, a goal, and a draft KEP.

**Leader election recovery.** [KEP-6361](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/6361-leader-election-recovery) is alpha in v1.38, behind the `LeaderElectionRecovery` gate (off by default). With the gate on, a `kube-controller-manager` that fails to renew its Lease keeps running with its writes blocked, and resumes when it gets the Lease back. The CCM still exits. The gate covers writes to the Kubernetes API, and a CCM's calls to the cloud's API are not gated ([kubernetes/kubernetes#143766](https://github.com/kubernetes/kubernetes/pull/143766)).

**Unifying the CCM with `kube-controller-manager`.** Both binaries build on `k8s.io/controller-manager`, yet under KEP-6361 they behave differently on Lease loss. That is the kind of gap this work is meant to close.

**Running the official tests against any CCM and cloud.** elmiko's draft KEP is [Modular Cloud Controller Manager Testing](https://hackmd.io/@elmiko/ByfaBO4JJe) (no KEP number as of 2026-12-23). It proposes one interface for the infrastructure-specific steps, so the e2e tests in `k8s.io/kubernetes` can run on any provider. Those tests cover Node deletion and a Service of `type: LoadBalancer`. Until it lands, `k8s.io/cloud-provider/fake` is the in-tree stand-in for a cloud in unit tests.

## Where each reader goes next

The four controllers are the same code in every CCM. What to do with that depends on whether the reader runs a CCM someone else wrote, is writing a provider, or maintains one of the existing providers.

- **Platform teams.** Set `--cluster-name` per cluster, decide per cloud whether `node-route-controller` stays on, and keep a list of the Service annotations each cloud needs.
- **Neoclouds.** Copy `sample/basic_main.go`, implement `InstancesV2`, and return an error from `InstanceExists` whenever the answer is unknown. Add `LoadBalancer` when customers expect `type: LoadBalancer` to work.
- **Hyperscaler engineers.** The four controllers run under every provider, so a change in `k8s.io/cloud-provider` or `k8s.io/controller-manager` (KEP-6361 is one) lands in each CCM at its next dependency bump.

Four other posts in this series start from something the CCM writes:

- [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/): a Machine is matched to its Node by `spec.providerID`.
- [Inside a CSI driver](/blog/inside-a-csi-driver/): a zonal disk is placed by the zone label.
- [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/): both match instances to Nodes by `spec.providerID`.
- [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/): the plugins ship from the same repos as the CCMs.

The other component SIG Cloud Provider sponsors for these clusters is covered in [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/). If a provider behaves differently from what is described here, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
