---
title: "Upstream Kubernetes doesn't know which cloud it runs on"
description: "What it takes to connect a cluster built from upstream Kubernetes to a cloud: the kubelet flag, the four things a cloud controller manager adds, where each provider's CCM lives, and what the CCM leaves to other components."
pubDate: 2026-12-23
---

Install upstream Kubernetes on cloud VMs with `kubeadm` and a CNI, and the cluster comes up. Pods run and Services get cluster IPs. Three things show that the cluster has no idea it is on a cloud:

- `kubectl get node -o yaml` shows no `spec.providerID` and no `topology.kubernetes.io/zone` or `topology.kubernetes.io/region` label.
- A Service of `type: LoadBalancer` keeps `EXTERNAL-IP` at `<pending>`.
- Terminate an instance from the cloud console and its Node object stays in the API, `NotReady`, until someone deletes it.

None of that is a bug. Since v1.31 [removed the in-tree cloud providers](https://kubernetes.io/blog/2024/05/20/completing-cloud-provider-migration/), no binary built from `kubernetes/kubernetes` calls a cloud's API. That code lives in a separate per-cloud component, the cloud controller manager (CCM). A managed service such as EKS, AKS or GKE runs one for every cluster it creates. On a cluster a platform team builds itself, installing it is that team's job.

## The kubelet flag and the taint

The integration starts on the node. Starting the kubelet with `--cloud-provider=external` tells it that another component will fill in the cloud details, and the kubelet then registers its Node with one extra taint:

```yaml
spec:
  taints:
  - key: node.cloudprovider.kubernetes.io/uninitialized
    value: "true"
    effect: NoSchedule
```

The scheduler places only pods that tolerate that taint on the Node until a CCM removes it. So the flag and the CCM come as a pair: with the flag and no CCM, every Node stays tainted and ordinary pods sit in `Pending`. The CCM's own pods have to carry the toleration, or the CCM cannot start on the Nodes it is there to initialize. The [upstream docs](https://kubernetes.io/docs/tasks/administer-cluster/running-cloud-controller/) ask for the same flag on `kube-controller-manager`, and their example manifest marks the toleration "required so CCM can bootstrap itself".

## The four things a CCM adds

A CCM is a controller manager like `kube-controller-manager`: one binary, several controllers, one leader at a time. The controllers are not written per cloud. Four of them live in the shared library [`k8s.io/cloud-provider`](https://github.com/kubernetes/cloud-provider), and each one calls into `cloudprovider.Interface`, which is the part a cloud implements.

**Node initialization.** `controllers/node` picks up each Node that carries the `uninitialized` taint and calls `InstancesV2.InstanceMetadata` for it. It writes the answer onto the Node, then removes the taint:

```yaml
metadata:
  labels:
    node.kubernetes.io/instance-type: <instance type>
    topology.kubernetes.io/region: <region>
    topology.kubernetes.io/zone: <zone>
spec:
  providerID: <provider>://<instance id>
status:
  addresses: [...]
```

Topology spread constraints and zonal volume affinity read those labels. On a Node without them there is nothing to read.

**Node cleanup.** `controllers/nodelifecycle` looks only at Nodes that are not `Ready`, and asks the cloud two questions about each. If `InstanceExists` says the instance is gone, the controller deletes the Node. If `InstanceShutdown` says the instance is stopped, the controller adds the `node.cloudprovider.kubernetes.io/shutdown` taint. It removes that taint once the Node is `Ready` again. Without a CCM, `kube-controller-manager` still marks the Node `NotReady` and its pods are evicted, but nothing deletes the Node object for a VM that no longer exists.

**Load balancers.** `controllers/service` watches Services of `type: LoadBalancer` and calls `LoadBalancer.EnsureLoadBalancer` with the Service and the cluster's Nodes. The provider creates that cloud's load balancer and returns its address, which the controller writes to `status.loadBalancer.ingress`. When Nodes join or leave, the controller calls `UpdateLoadBalancer`. On delete, the finalizer `service.kubernetes.io/load-balancer-cleanup` holds the Service until `EnsureLoadBalancerDeleted` succeeds, so the cloud resource is not orphaned. The controller skips any Service that sets `spec.loadBalancerClass`, which leaves room for a second load balancer implementation next to the CCM.

**Routes.** `controllers/route` is for clusters where each Node owns a pod CIDR and the cloud's network has to be told which instance it sits behind. It calls `Routes.CreateRoute` per Node CIDR, deletes routes that no longer match a Node, and sets `NetworkUnavailable=False` on the Node once its routes exist. Of the four it is the one most often turned off: it starts only when `--configure-cloud-routes` is `true` (the default) and the provider says it supports routes. A cluster whose CNI runs an overlay or gives pods addresses from the cloud's own network sets the flag to `false`.

## Where a builder gets a CCM

Each provider ships its own binary built on the shared library:

- **AWS:** `aws-cloud-controller-manager`, from [cloud-provider-aws](https://github.com/kubernetes/cloud-provider-aws).
- **Azure:** `cloud-controller-manager` and `cloud-node-manager`, from [cloud-provider-azure](https://github.com/kubernetes-sigs/cloud-provider-azure). The [install docs](https://cloud-provider-azure.sigs.k8s.io/install/azure-ccm/) run the CCM with `--controllers=*,-cloud-node` and run `cloud-node-manager` as a DaemonSet on every node.
- **GCP:** `cloud-controller-manager`, from [cloud-provider-gcp](https://github.com/kubernetes/cloud-provider-gcp).
- **OCI:** [oci-cloud-controller-manager](https://github.com/oracle/oci-cloud-controller-manager), in Oracle's org.
- **Other clouds:** CCMs exist for [OpenStack](https://github.com/kubernetes/cloud-provider-openstack), [vSphere](https://github.com/kubernetes/cloud-provider-vsphere), [Alibaba Cloud](https://github.com/kubernetes/cloud-provider-alibaba-cloud) and [Huawei Cloud](https://github.com/kubernetes-sigs/cloud-provider-huaweicloud).

A cloud with no provider yet, a neocloud included, starts from [`sample/basic_main.go`](https://github.com/kubernetes/cloud-provider/blob/master/sample/basic_main.go) in `kubernetes/cloud-provider`. That file is 98 lines and wires the four controllers above to whichever implementation of this interface is registered:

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

Every getter returns a `bool`, so a provider can decline a job. A cloud with no route tables returns `false` from `Routes()`, and the route controller does not start. `InstancesV2` is the three methods named above: `InstanceMetadata`, `InstanceExists` and `InstanceShutdown`. A provider that implements only those already gets Node initialization and Node cleanup.

## What the CCM does not do

The CCM reads instances; it never creates one. Four neighbouring jobs need their own per-cloud pieces:

- **Provisioning.** Creating the VMs and bootstrapping the kubelet belongs to SIG Cluster Lifecycle's tools, such as `kubeadm` and Cluster API.
- **Autoscaling.** Adding and removing Nodes under load belongs to SIG Autoscaling's projects, each with its own per-cloud implementation.
- **Image pulls.** Pulling from the cloud's private registry goes through a kubelet credential provider. The AWS, Azure and GCP provider repos ship `ecr-credential-provider`, `acr-credential-provider` and `auth-provider-gcp`.
- **Storage.** Volumes come from CSI drivers, which the AWS, Azure and GCP subprojects also carry.

## Where the CCM is going

**Leader election recovery.** [KEP-6361](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/6361-leader-election-recovery) is alpha in v1.38, behind the `LeaderElectionRecovery` gate (off by default). With the gate on, a `kube-controller-manager` that fails to renew its Lease keeps running with its writes blocked, and resumes when it gets the Lease back. The CCM still exits. The gate covers writes to the Kubernetes API, and a CCM's calls to the cloud's API are not gated ([kubernetes/kubernetes#143766](https://github.com/kubernetes/kubernetes/pull/143766)).

**Unifying the CCM with `kube-controller-manager`.** Both binaries build on `k8s.io/controller-manager`, yet under KEP-6361 they behave differently on Lease loss. That is the kind of gap this work is meant to close.

**Running the official tests against any CCM and cloud.** elmiko's draft KEP is [Modular Cloud Controller Manager Testing](https://hackmd.io/@elmiko/ByfaBO4JJe) (no KEP number as of 2026-12-23). It proposes one interface for the infrastructure-specific steps, so the e2e tests in `k8s.io/kubernetes` can run on any provider. Those tests cover two of the behaviors this post opened with: Node deletion and a Service of `type: LoadBalancer`.

The controller and interface names in this post were checked against `k8s.io/cloud-provider` `v0.38.0`. If a provider behaves differently from what is described here, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
