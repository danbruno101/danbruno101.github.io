---
title: "Upstream Kubernetes doesn't know which cloud it runs on"
description: "What it takes to connect a cluster built from upstream Kubernetes to a cloud: the cloud controller manager, the API server network proxy, where each one lives, and which SIG owns the components around them."
pubDate: 2026-12-23
---

Install upstream Kubernetes on cloud VMs with `kubeadm` and a CNI, and the cluster comes up. Pods run and Services get cluster IPs. Three things show that the cluster has no idea it is on a cloud:

- `kubectl get node -o yaml` shows no `spec.providerID` and no `topology.kubernetes.io/zone` or `topology.kubernetes.io/region` label.
- A Service of `type: LoadBalancer` keeps `EXTERNAL-IP` at `<pending>`.
- Terminate an instance from the cloud console and its Node object stays in the API, `NotReady`, until someone deletes it.

None of that is a bug. Since v1.31 [removed the in-tree cloud providers](https://kubernetes.io/blog/2024/05/20/completing-cloud-provider-migration/), no binary built from `kubernetes/kubernetes` calls a cloud's API. That code lives in a separate per-cloud component, the cloud controller manager (CCM). A managed service such as GKE, AKS, EKS or OKE runs one for every cluster it creates. On a cluster a team builds itself, installing it is that team's job.

SIG Cloud Provider sponsors a second component for the same kind of cluster, the API server network proxy. It carries connections from the control plane to the nodes when the two sit on different networks.

Three groups end up needing to know how these components work:

- **Platform teams** that want to run the same upstream Kubernetes on several hyperscalers and control it themselves. For them this is a map from each job the managed service did to the component that does it on a cluster they build.
- **Neoclouds** building a managed Kubernetes offering on a cloud with no provider yet. For them it is the list of what to write and what to reuse.
- **Engineers at the hyperscalers** who support GKE, AKS, EKS and OKE. For them it is how the other providers implement the same interface, and where the shared code is heading.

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

![Sequence diagram. The kubelet registers a Node with the uninitialized taint. The CCM's node controller sees the tainted Node, calls InstanceMetadata on the cloud API, gets back the provider ID, instance type, zone, region and addresses, writes them to the Node and removes the taint.](./images/ccm-node-initialization.svg)

*The handshake between the kubelet and the CCM for one new Node.*

## The four things a CCM adds

A CCM is a controller manager like `kube-controller-manager`: one binary, several controllers, one leader at a time. The controllers are not written per cloud. Four of them live in the shared library [`k8s.io/cloud-provider`](https://github.com/kubernetes/cloud-provider), and each one calls into `cloudprovider.Interface`, which is the part a cloud implements.

![Diagram of the four controllers in a cloud controller manager. Node initialization, Node cleanup, load balancers and routes each read and write Kubernetes objects on one side and call instances, load balancers or route tables in the cloud API on the other.](./images/ccm-four-controllers.svg)

*Each controller, the interface method it calls, and what changes on either side.*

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

## The API server network proxy

The CCM covers traffic from the cluster to the cloud's API. The second component covers traffic from the control plane into the cluster.

`kube-apiserver` opens connections toward the nodes all the time. The [docs](https://kubernetes.io/docs/concepts/architecture/control-plane-node-communication/) name two paths: to the kubelet (fetching pod logs, attaching to running pods, port-forwarding) and to any node, pod or Service through the API server's proxy. Webhooks that reference a Service and aggregated API servers go the same way. When the control plane and the nodes share a network, those connections go direct. When the control plane runs on a network with no route into the node network, none of them connect: `kubectl logs` and `kubectl exec` fail, and so does every admission webhook served from a pod.

[KEP-1281](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/1281-network-proxy) describes that layout as cloud providers running "their API server (control network) and the cluster nodes (cluster network) on isolated networks". Kubernetes used to handle it inside `kube-apiserver` with SSH tunnels, which per the KEP "only functioned on GCE", were deprecated in 1.9 and were removed in 1.22. The replacement is [`apiserver-network-proxy`](https://github.com/kubernetes-sigs/apiserver-network-proxy), also called the Konnectivity service, beta since v1.18. The KEP is owned by SIG API Machinery with SIG Cloud Provider participating, and the repo is a SIG Cloud Provider subproject.

![Diagram of the API server network proxy. The Konnectivity agent in the node network dials the Konnectivity server in the control plane network and keeps the connection open. kube-apiserver sends each connection for the cluster to the server, the server forwards it down the agent's connection, and the agent dials the kubelet, pod or Service.](./images/apiserver-network-proxy.svg)

*No connection is opened from the control plane network into the node network.*

**Two binaries.** `proxy-server` (the Konnectivity server) runs in the control plane network, next to `kube-apiserver`. `proxy-agent` (the Konnectivity agent) runs in the node network. The agent dials the server and keeps the connection open. `kube-apiserver` hands the server each connection bound for the cluster. The server forwards it down an agent's connection, and the agent dials the kubelet, pod or Service.

**One flag on `kube-apiserver`.** `--egress-selector-config-file` points at an `EgressSelectorConfiguration`:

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

There are three egress selections. `cluster` is traffic to the nodes, pods and Services. `controlplane` is traffic that stays in the control plane's network, such as a webhook addressed by URL. `etcd` is traffic to etcd. Each one is set to `Direct`, `GRPC` or `HTTPConnect`. With no file at all, `kube-apiserver` dials every destination directly.

**Where a builder gets it.** Unlike the CCM, there is one implementation for every cloud. The `proxy-server` and `proxy-agent` images are published under `registry.k8s.io/kas-network-proxy`, and since `0.28.0` the project's minor version follows Kubernetes: `0.37.x` goes with v1.37. The client half, `konnectivity-client`, is already compiled into `kube-apiserver` (`k8s.io/apiserver` `v0.38.0` requires `konnectivity-client` `v0.37.1`). The [setup task](https://kubernetes.io/docs/tasks/extend-kubernetes/setup-konnectivity/) runs the server as a static Pod on the control plane nodes and the agents as a DaemonSet, and notes that not every node needs an agent. In the repo's example manifests the agent proves its identity to the server with a projected service account token for the audience `system:konnectivity-server`.

**Who needs it.** A `kubeadm` cluster whose control plane nodes share a network with its workers does not. A provider that hosts its customers' control planes outside the customers' networks does. AKS [lists](https://learn.microsoft.com/en-us/azure/aks/core-aks-concepts) `konnectivity-agent` among the pods in `kube-system`.

## What neither component does

The CCM reads instances; it never creates one. The network proxy carries connections and calls no cloud API. The other per-cloud jobs belong to other components, some of them in other SIGs.

![Map of the components a builder adds, grouped by owning SIG. SIG Cloud Provider: cloud controller manager, API server network proxy, kubelet credential providers and CSI drivers. SIG Cluster Lifecycle: provisioning with kubeadm and Cluster API. SIG Autoscaling: Cluster Autoscaler and Karpenter. Upstream Kubernetes is the same on every cloud.](./images/ccm-sig-map.svg)

*Ownership as listed in [`sigs.yaml`](https://github.com/kubernetes/community/blob/master/sigs.yaml) in `kubernetes/community`.*

- **Provisioning.** Creating the VMs and bootstrapping the kubelet belongs to SIG Cluster Lifecycle's tools: `kubeadm`, and Cluster API with `cluster-api-provider-aws`, `cluster-api-provider-azure` and `cluster-api-provider-gcp`.
- **Autoscaling.** Adding and removing Nodes under load belongs to SIG Autoscaling's Cluster Autoscaler and Karpenter, each with its own per-cloud implementation.
- **Image pulls.** Pulling from the cloud's private registry goes through a kubelet credential provider. The AWS, Azure and GCP provider repos ship `ecr-credential-provider`, `acr-credential-provider` and `auth-provider-gcp`.
- **Storage.** Volumes come from CSI drivers. The per-cloud drivers sit in SIG Cloud Provider's AWS, Azure and GCP subprojects, and the shared sidecars such as `external-provisioner` come from SIG Storage's `kubernetes-csi`.

## Where the CCM is going

**Leader election recovery.** [KEP-6361](https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/6361-leader-election-recovery) is alpha in v1.38, behind the `LeaderElectionRecovery` gate (off by default). With the gate on, a `kube-controller-manager` that fails to renew its Lease keeps running with its writes blocked, and resumes when it gets the Lease back. The CCM still exits. The gate covers writes to the Kubernetes API, and a CCM's calls to the cloud's API are not gated ([kubernetes/kubernetes#143766](https://github.com/kubernetes/kubernetes/pull/143766)).

**Unifying the CCM with `kube-controller-manager`.** Both binaries build on `k8s.io/controller-manager`, yet under KEP-6361 they behave differently on Lease loss. That is the kind of gap this work is meant to close.

**Running the official tests against any CCM and cloud.** elmiko's draft KEP is [Modular Cloud Controller Manager Testing](https://hackmd.io/@elmiko/ByfaBO4JJe) (no KEP number as of 2026-12-23). It proposes one interface for the infrastructure-specific steps, so the e2e tests in `k8s.io/kubernetes` can run on any provider. Those tests cover two of the behaviors this post opened with: Node deletion and a Service of `type: LoadBalancer`.

## Where each reader starts

- **Platform teams.** Set `--cloud-provider=external` on the kubelet and install each cloud's CCM from the list above. Decide per cloud whether `controllers/route` stays on, which depends on the CNI. Add the network proxy only where the control plane cannot reach the node network.
- **Neoclouds.** Implement `InstancesV2` first, which gives Node initialization and Node cleanup. `LoadBalancer` is next if customers expect `type: LoadBalancer` to work. A hosted control plane outside the customer's network needs the network proxy, and that one is reused as is.
- **Hyperscaler engineers.** The four controllers in `k8s.io/cloud-provider` run under every provider, so a change there or in `k8s.io/controller-manager` (KEP-6361 is one) lands in each CCM at its next dependency bump.

The names in this post were checked against `k8s.io/cloud-provider` `v0.38.0`, `k8s.io/apiserver` `v0.38.0` and `apiserver-network-proxy` `v0.37.3`. If a provider behaves differently from what is described here, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
