---
title: "Upstream Kubernetes doesn't know which cloud it runs on"
description: "A map of every component a builder adds to connect upstream Kubernetes to a cloud: machines, the cloud controller manager, pod networking, the API server network proxy, CSI drivers, credential providers and autoscalers, with the SIG that owns each, what fills each one on four clouds and the order they come up in."
pubDate: 2026-12-24T12:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 0
---

Install upstream Kubernetes on cloud VMs with `kubeadm` and a CNI plugin, and the cluster comes up. Pods run and Services get cluster IPs. Three things show that the cluster has no idea it is on a cloud:

- `kubectl get node -o yaml` shows no `spec.providerID` and no `topology.kubernetes.io/zone` or `topology.kubernetes.io/region` label.
- A Service of `type: LoadBalancer` keeps `EXTERNAL-IP` at `<pending>`.
- Terminate a VM from the cloud console and its Node object stays in the API, `NotReady`, until someone deletes it.

None of that is a bug. Since v1.31 [removed the in-tree cloud providers](https://kubernetes.io/blog/2024/05/20/completing-cloud-provider-migration/), no binary built from `kubernetes/kubernetes` calls a cloud's API. Each job that needs the cloud belongs to a separate component. A managed service such as GKE, AKS, EKS or OKE does all of those jobs for every cluster it creates, with these components or with its own. On a cluster a team builds itself, installing them is that team's job.

This post explains the architecture at a high level: eight components, the job each one does, and the Kubernetes SIG that owns it.

It is the first post in a series of nine. The other eight each take one component in depth:

1. [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/)
2. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/)
3. [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/)
4. [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/)
5. [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/)
6. [Inside a CSI driver](/blog/inside-a-csi-driver/)
7. [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/)
8. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/)

This post is written for three groups. The eight components are the same for all of them, and the work differs:

- **Platform teams** porting their own Kubernetes to a cloud provider, often to more than one, so they control the cluster themselves. The components already exist, and the work is installing what the managed service used to install. For each target cloud, go through the eight components and write down what fills each one. Machines, the pod network and capacity are choices. Node identity, load balancers, volumes and image pulls have one answer per cloud. The network proxy applies only where the control plane cannot reach the node network.
- **Neoclouds** building a managed Kubernetes offering. The work is writing the per-cloud half of the components: a cloud controller manager (one Go interface), a CSI driver, a Cluster API infrastructure provider, and either a Cluster Autoscaler provider or a Karpenter provider. The network proxy, the CSI sidecars and both autoscaler cores are reused as they are.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams. The service already does all eight jobs, and the work is finding the upstream project and the SIG behind the ones it does with upstream code. Node identity, load balancers, disks and image pulls each map to one upstream repo, listed per cloud below. Start with [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) for how the other providers implement the same interface.

## Eight components

Eight components connect upstream Kubernetes to a cloud. The map below names the job each one does and groups them by the SIG that owns them, because the owner decides where a bug report or a design question goes.

![Eight component cards grouped by owning SIG. SIG Cloud Provider has four: the cloud controller manager's node controllers for node identity and cleanup, its Service controller for load balancers, the API server network proxy for control plane to node traffic, and the kubelet credential provider for image pulls. SIG Cluster Lifecycle has Cluster API and kubeadm for machines. Outside the Kubernetes SIGs is the CNI plugin, or the CCM's routes, for the pod network. SIG Storage and SIG Cloud Provider share the CSI driver and its sidecars for volumes. SIG Autoscaling has Cluster Autoscaler and Karpenter for capacity.](./images/k8s-cloud-components-by-sig.svg)

*Each component and the job it does, grouped by owner. The numbers are the section numbers below. Ownership as listed in [`sigs.yaml`](https://github.com/kubernetes/community/blob/master/sigs.yaml) in `kubernetes/community`.*

Components 2 and 3 are two sets of controllers in one binary, the cloud controller manager (CCM), so there are seven things to install. Only `kubeadm` ships in a Kubernetes release. Everything else on the map is installed separately.

SIG Cloud Provider owns four of the eight: both sets of CCM controllers, with the shared library and the per-cloud repos they live in, the network proxy and the credential provider plugins. It shares volumes with SIG Storage: the per-cloud CSI drivers are SIG Cloud Provider subprojects, and the sidecars they run with are SIG Storage's. A question about any of those goes to `#sig-cloud-provider` on Kubernetes Slack, or to `#sig-storage` for the sidecars. Machines go to SIG Cluster Lifecycle (`#cluster-api`, `#kubeadm`) and capacity to SIG Autoscaling (`#sig-autoscaling`, `#karpenter`).

## 1. Machines

Something has to create the VMs, install a kubelet on them and join them to the cluster. The kubelet comes with the node image. `kubeadm` does the joining. [Cluster API](https://cluster-api.sigs.k8s.io/) does the creating, through one infrastructure provider per cloud.

One kubelet flag decides whether the rest of this map applies. `--cloud-provider=external` tells the kubelet that another component will fill in the cloud details. With `kubeadm` (`v1beta4` config) it is set per node, as one entry in `nodeRegistration.kubeletExtraArgs`.

A neocloud writing its own Cluster API provider implements the [`InfraMachine` contract](https://cluster-api.sigs.k8s.io/developer/providers/contracts/infra-machine) (contract version `v1beta2`). One of its rules reaches the rest of this map: the infrastructure provider sets `spec.providerID`, which "must match the provider ID as seen on the node object corresponding to this machine".

[Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) covers the join, the Cluster API objects, the rest of the contract and how a Machine is matched to its Node.

## 2. Node identity and cleanup

A kubelet started with `--cloud-provider=external` registers its Node with a taint:

```yaml
spec:
  taints:
  - key: node.cloudprovider.kubernetes.io/uninitialized
    value: "true"
    effect: NoSchedule
```

The scheduler places only pods that tolerate the taint on that Node until a CCM removes it. So the flag and the CCM come as a pair: with the flag and no CCM, every Node stays tainted and ordinary pods sit in `Pending`. The CCM's `cloud-node-controller` looks the VM up in the cloud's API, writes what it finds onto the Node, and then removes the taint. Afterwards the Node looks like this:

```yaml
apiVersion: v1
kind: Node
metadata:
  labels:
    node.kubernetes.io/instance-type: <instance type>   # CCM
    topology.kubernetes.io/region: <region>             # CCM
    topology.kubernetes.io/zone: <zone>                 # CCM
spec:
  providerID: <provider>://<instance id>                # CCM, if still empty
status:
  addresses: [...]                                      # CCM
```

Topology spread constraints and zonal volume placement read the labels. The other components find the VM by `spec.providerID`, which has its own section below.

The CCM also cleans up. When the VM behind a Node is gone from the cloud, its `cloud-node-lifecycle-controller` deletes the Node object.

Each cloud ships its own CCM on a shared library, [`k8s.io/cloud-provider`](https://github.com/kubernetes/cloud-provider). The four this series reads are listed per cloud below, and CCMs also exist for OpenStack, vSphere, Alibaba Cloud and Huawei Cloud.

A cloud with no CCM yet writes one Go interface, `cloudprovider.Interface`, and reuses the controllers. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers the interface, the two Node controllers' loops and how the AWS, Azure, GCP and OCI providers differ.

## 3. Load balancers

A Service of `type: LoadBalancer` asks for an address that clients outside the cluster can reach, and no upstream binary creates one.

The CCM does this job as well, with `service-lb-controller` in the same binary, so there is nothing more to install. For each such Service it has the cloud create a load balancer with the cluster's Nodes behind it, then writes the address to the Service's `status.loadBalancer.ingress`. It also adds a finalizer, which keeps the Service object in the API until the cloud load balancer is deleted. While the Service exists, the Service controller updates the load balancer's backends each time a Node joins or leaves.

Two things differ per cloud. The first is annotations. Whether the load balancer is internal, and which kind the cloud creates, is set by an annotation that one CCM provider reads, such as these two:

```text
service.beta.kubernetes.io/aws-load-balancer-type
service.beta.kubernetes.io/azure-load-balancer-internal
```

A manifest moved between clouds needs those rewritten. The second is the address: some clouds return an IP and some return a hostname.

[Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/) covers which Nodes go behind the load balancer, what triggers a sync and how to hand a Service to a different controller.

## 4. Pod network

Pods on one node have to reach pods on another, and the cloud's network only knows the nodes' addresses. There are three ways to close that gap, and the choice decides how much of the CCM is involved:

- **Routes in the cloud's route table.** Each Node gets a pod CIDR, and the CCM's `node-route-controller` tells the cloud which VM sits behind it. This is the only one of the three that uses the route controller.
- **An overlay.** The CNI plugin encapsulates pod traffic between nodes, so the cloud sees node-to-node packets only.
- **Addresses from the cloud's own network.** The CNI plugin asks the cloud for addresses and gives them to pods directly. On GCP the CCM's node IPAM controller has a part in this one too.

The second and third turn the route controller off with one CCM flag. `--configure-cloud-routes` defaults to `true`, and the AWS example manifest ships with `--configure-cloud-routes=false`.

The CNI plugin is the one component on this map that no Kubernetes SIG ships. The CNI specification is its own project, and the plugins come from vendors and from the clouds.

[Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers who calls a CNI plugin, where pod CIDRs come from and what each of the three models costs.

## 5. Control plane to nodes

`kube-apiserver` opens connections toward the nodes for `kubectl logs`, `kubectl exec`, port-forwarding, admission webhooks served from pods, and aggregated APIs. When the control plane and the nodes share a network, those go direct. A cloud that hosts its customers' control planes outside the customers' networks has no route for them.

The [API server network proxy](https://github.com/kubernetes-sigs/apiserver-network-proxy), also called Konnectivity, turns the direction around. An agent in the node network dials a server next to `kube-apiserver` and keeps the connection open, and `kube-apiserver` sends its node-bound connections down it. Three things are installed: the server, an agent DaemonSet, and an `EgressSelectorConfiguration` file, passed to `kube-apiserver` with `--egress-selector-config-file`, that routes its `cluster` connections to the server.

Unlike the CCM, there is one implementation for every cloud and nothing to write. [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/) covers the protocol, agent authentication and running more than one server.

## 6. Volumes

A `PersistentVolumeClaim` whose `StorageClass` names a driver that is not running stays `Pending`. Cloud disks come from a CSI driver, which is two workloads: a controller that calls the cloud's API to create and attach disks, and a node plugin that mounts them. The Kubernetes-facing half is shared. SIG Storage's [`kubernetes-csi`](https://kubernetes-csi.github.io/docs/sidecar-containers.html) maintains the sidecar containers. Four watch the API and call the driver (`external-provisioner`, `external-attacher`, `external-resizer`, `external-snapshotter`), `node-driver-registrar` registers the driver with the kubelet, and `livenessprobe` reports its health.

The per-cloud half is a SIG Cloud Provider subproject on AWS, Azure and GCP. OCI's driver ships from the same repo as its CCM. What a user sees is a `StorageClass` whose `provisioner` names the driver, such as `ebs.csi.aws.com`.

With `volumeBindingMode: WaitForFirstConsumer` the disk is held back until the scheduler has picked a Node for the pod, so it is created in that Node's zone. The zone comes from labels the kubelet writes from the driver's `NodeGetInfo` answer. The CCM comes into it as well. A node plugin with no instance metadata reads the zone from the label the CCM wrote: OCI's only path, the EBS driver's fallback. And when the driver and the CCM both write `topology.kubernetes.io/zone`, the values have to be equal or the kubelet refuses to register the driver.

[Inside a CSI driver](/blog/inside-a-csi-driver/) follows one volume from the claim to the mount and names the call at each step.

## 7. Image pulls

A cloud's private registry hands out short-lived credentials, and the kubelet has no code to fetch them. Since v1.26 (stable) the kubelet [runs an exec plugin](https://kubernetes.io/docs/tasks/administer-cluster/kubelet-credential-provider/) for images that match a pattern. Two kubelet flags set it up: `--image-credential-provider-bin-dir` for the directory holding the binary, and `--image-credential-provider-config` for a `CredentialProviderConfig` file that maps image patterns such as `*.dkr.ecr.*.amazonaws.com` to a plugin.

The kubelet's half is in `kubernetes/kubernetes`: the feature is a SIG Node KEP (KEP-2133), and its package, `pkg/credentialprovider`, carries the `sig/auth` label. The plugins ship from the CCM repos, which are SIG Cloud Provider's. The binary and both flags have to be on the node before the kubelet starts, so this one belongs in the node image, not in a manifest applied later.

[Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/) covers the exec protocol, the cache and the order credentials are tried in.

## 8. Capacity

Nothing in upstream Kubernetes adds a node when pods do not fit. SIG Autoscaling owns two projects that do, and both need per-cloud code.

[Cluster Autoscaler](https://github.com/kubernetes/autoscaler/tree/master/cluster-autoscaler) resizes node groups the cloud already has. Its README lists one provider per cloud, plus some that are not a cloud. `clusterapi` scales Cluster API's machine sets, so a cloud with a Cluster API provider writes no autoscaler code. `externalgrpc` calls a provider over gRPC, and `kwok` is for testing.

[Karpenter](https://github.com/kubernetes-sigs/karpenter) creates VMs itself, choosing each one from the pending pods' requirements. The core is a library, and each cloud implements its `CloudProvider` interface: create, delete, get and list VMs, and return the catalogue of instance types. Its README links providers for fifteen targets, each in its own repo.

The autoscalers and the CCM meet on the Node. Cluster Autoscaler taints a Node `ToBeDeletedByClusterAutoscaler` before it removes it, and Karpenter labels a Node it is draining for exclusion from external load balancers. The Service controller leaves both out of the set it sends to the cloud, but only the label triggers a sync. [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/) covers when a tainted Node leaves.

[Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers both loops and the interface a cloud implements for each.

## What fills each component on four clouds

This is the list from the introduction, written down for the four clouds this series reads. The network proxy and an overlay pod network are the same on all four and are left out.

- **AWS.** Machines: `cluster-api-provider-aws`. CCM: `aws-cloud-controller-manager`, from [`cloud-provider-aws`](https://github.com/kubernetes/cloud-provider-aws). Pod addresses from the VPC: `amazon-vpc-cni-k8s`. Volumes: `ebs.csi.aws.com`, from `aws-ebs-csi-driver`. Image pulls: `ecr-credential-provider`. Capacity: Cluster Autoscaler's `aws` provider, or `karpenter-provider-aws`.
- **Azure.** Machines: `cluster-api-provider-azure`. CCM: `cloud-controller-manager` and `cloud-node-manager`, from [`cloud-provider-azure`](https://github.com/kubernetes-sigs/cloud-provider-azure). Pod addresses from the VNet: `azure-container-networking`. Volumes: `disk.csi.azure.com`, from `azuredisk-csi-driver`. Image pulls: `acr-credential-provider`. Capacity: the `azure` provider, or `karpenter-provider-azure`.
- **GCP.** Machines: `cluster-api-provider-gcp`. CCM: `cloud-controller-manager`, from [`cloud-provider-gcp`](https://github.com/kubernetes/cloud-provider-gcp), registered as `gce`. Pod addresses from the VPC: alias IP ranges, through the CCM's `node-ipam-controller`. Volumes: `pd.csi.storage.gke.io`, from `gcp-compute-persistent-disk-csi-driver`. Image pulls: `auth-provider-gcp`. Capacity: the `gce` provider, or `karpenter-provider-gcp`.
- **OCI.** Machines: `cluster-api-provider-oci`. CCM: [`oci-cloud-controller-manager`](https://github.com/oracle/oci-cloud-controller-manager), in Oracle's org. Volumes: `blockvolume.csi.oraclecloud.com`, from the CCM repo. Image pulls: no plugin in the CCM repo at `v1.36.0`. Capacity: the `oci` provider, or `karpenter-provider-oci`.

## One field joins the components

`spec.providerID` on the Node is how the other components find the VM behind it. Two components can write the field and five read it.

![Writers and readers of a Node's spec.providerID. Writers: a kubelet started with --provider-id, when the Node registers, or the CCM's cloud-node-controller, only while the field is empty. With no ID from either, the taint stays and the CCM logs an error. Readers, and what each shows when no Node matches: Cluster API keeps the Machine at Provisioned. Cluster Autoscaler counts the VM as unregistered and deletes it after --max-node-provision-time, default 15m. Karpenter leaves the NodeClaim's Registered condition Unknown, reason NodeNotFound. The CCM's node lifecycle controller finds the VM by it. The Service controller resyncs every load balancer when the value changes.](./images/k8s-cloud-provider-id.svg)

*Who writes `spec.providerID`, who reads it, and what each reader shows when no Node matches.*

`kube-apiserver` rejects a change to the field once it is set, so the first writer wins. With no ID from either writer, and a CCM provider that implements `InstancesV2`, the CCM leaves the `uninitialized` taint on and logs an error that ends with:

```text
cloud provider does not set node provider ID for node <name>
```

The format is per cloud: `aws:///<zone>/<instance-id>` on AWS, `oci://` and the instance OCID on OCI. A neocloud fixes its format first. Its Cluster API infrastructure provider, CCM provider, autoscaler provider and any `--provider-id` flag have to produce the same bytes.

## The order they come up in

A new Node carries two `NoSchedule` taints, and each later component waits for something an earlier one writes.

![Six install steps in order, each with what works afterwards. Node image and machines, sections 1 and 7: Nodes register NotReady with the uninitialized and not-ready taints. Cloud controller manager, sections 2 and 3: spec.providerID, addresses and zone labels set, uninitialized taint removed, LoadBalancer Services get an address. Pod network, section 4: CNI config loaded, Nodes Ready, not-ready taint removed, ordinary pods schedule. Those two come up in either order unless Node Ready needs the CCM. API server network proxy, section 5, only when the networks are split: kubectl logs and exec, webhooks and aggregated APIs in pods. CSI driver, section 6: PersistentVolumeClaims bind. Autoscaler, section 8: node count follows pending pods.](./images/k8s-cloud-bringup-order.svg)

*What to install, in order, and what starts working after each step.*

The kubelet adds `uninitialized`, and the CCM removes it. `kube-apiserver` adds `node.kubernetes.io/not-ready` to every new Node through the `TaintNodesByCondition` admission plugin, on by default. `kube-controller-manager` removes it when the Node is `Ready`, which needs a CNI config on the node. So the CCM and the pod network both start on a tainted Node, and their tolerations decide which goes first.

The [upstream example CCM manifest](https://kubernetes.io/docs/tasks/administer-cluster/running-cloud-controller/) tolerates `uninitialized`, with the comment "this is required so CCM can bootstrap itself". The AWS, Azure, GCP and OCI example manifests set `hostNetwork: true`, so the CCM does not wait for a pod address. With the one toleration the CCM starts after a CNI config has made the Node `Ready`. That is enough unless the Node cannot become `Ready` without the CCM. GCP is the example: the CCM's node IPAM controller sets the Node's pod CIDR, and a CNI config rendered from that CIDR waits for it. So GCP's manifest tolerates `not-ready` too. Under cloud routes either order works, because the Node becomes `Ready` without its route.

A CCM DaemonSet missing a toleration gets no pod on that Node, not a `Pending` one. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers running it. A CNI plugin's DaemonSet has to tolerate both taints and run on the host network, as Flannel's does.

The rest wait for Nodes that are initialized and `Ready`. The proxy's agent DaemonSet in the kubernetes.io setup files is off the host network and tolerates only `CriticalAddonsOnly`. OCI's CSI node plugin reads its zone from the label the CCM wrote. Both autoscalers find a new Node by `spec.providerID`.

Three more start-up taints depend on what else is installed, and a DaemonSet meant for every new Node tolerates those too:

- **`node.kubernetes.io/network-unavailable`.** `kube-controller-manager` adds it while the `NetworkUnavailable` condition is `True` and removes it afterwards. The CCM's route controller writes that condition.
- **`node.cluster.x-k8s.io/uninitialized`.** Cluster API's kubeadm bootstrap provider adds it to a worker's join configuration. The Machine controller removes it once it has matched the Node.
- **`karpenter.sh/unregistered`**, effect `NoExecute`. The Karpenter provider has the kubelet register with it. Karpenter removes it once it has matched the Node to its `NodeClaim`.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

Each symptom points at one component, and that component's post has the checks:

- **Nodes keep the `uninitialized` taint and have no `spec.providerID`.** No CCM is running, or its provider cannot find the VM: [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Cluster API Machines stay at `Provisioned`.** The same cause, or a provider ID in another format: [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/).
- **A Service's `EXTERNAL-IP` stays `<pending>`, or a deleted Service stays in `Terminating`.** The Service controller is not running or its cloud call fails: [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/).
- **Nodes are `NotReady` with `cni plugin not initialized`.** No pod network: [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/).
- **Pods run, and `kubectl logs` and `kubectl exec` fail.** `kube-apiserver` cannot reach the kubelet: [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/).
- **A claim stays `Pending` with an `ExternalProvisioning` event.** No CSI driver answers for the class's `provisioner`: [Inside a CSI driver](/blog/inside-a-csi-driver/).
- **`ImagePullBackOff` on private images only.** The kubelet has no registry credentials: [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/).
- **Pods stay `Pending` with `FailedScheduling` and no Node is added.** No autoscaler is acting: [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/).

## What this map leaves out

A production cluster needs four more things that this post does not cover:

- **Credentials for the components themselves.** The CCM, the CSI controller and the autoscaler each call the cloud's API and need an identity there. How they get one is per cloud, and [Inside a CSI driver](/blog/inside-a-csi-driver/) shows it for one controller.
- **Ingress and Gateway API controllers.** The CCM handles Services only. Layer 7 needs a separate controller per cloud, such as `aws-load-balancer-controller` in SIG Cloud Provider's AWS subproject.
- **DNS records.** `external-dns` is a SIG Network subproject.
- **GPUs and other devices.** Device plugins and DRA drivers come from the hardware vendors.

The names in this post were checked against `k8s.io/cloud-provider` `v0.38.0`, Kubernetes `v1.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904`, `oci-cloud-controller-manager` `v1.36.0`, Cluster API `v1.15.1`, Karpenter `v1.16.0`, Cluster Autoscaler `1.37.0`, `aws-ebs-csi-driver` `v1.70.0`, Flannel `v0.29.0` and a 2026-12-23 copy of `sigs.yaml` from `kubernetes/community`, on 2026-12-26. Each component post lists the versions it was read from. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
