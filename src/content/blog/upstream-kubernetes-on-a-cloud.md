---
title: "Upstream Kubernetes doesn't know which cloud it runs on"
description: "A map of every component a builder adds to connect upstream Kubernetes to a cloud: machines, the cloud controller manager, pod networking, the API server network proxy, CSI drivers, credential providers and autoscalers, with the SIG that owns each."
pubDate: 2026-12-23T12:00:00Z
---

Install upstream Kubernetes on cloud VMs with `kubeadm` and a CNI, and the cluster comes up. Pods run and Services get cluster IPs. Three things show that the cluster has no idea it is on a cloud:

- `kubectl get node -o yaml` shows no `spec.providerID` and no `topology.kubernetes.io/zone` or `topology.kubernetes.io/region` label.
- A Service of `type: LoadBalancer` keeps `EXTERNAL-IP` at `<pending>`.
- Terminate an instance from the cloud console and its Node object stays in the API, `NotReady`, until someone deletes it.

None of that is a bug. Since v1.31 [removed the in-tree cloud providers](https://kubernetes.io/blog/2024/05/20/completing-cloud-provider-migration/), no binary built from `kubernetes/kubernetes` calls a cloud's API. Each job that needs the cloud belongs to a separate component, and a managed service such as GKE, AKS, EKS or OKE installs all of them for every cluster it creates. On a cluster a team builds itself, installing them is that team's job.

This post is the map: eight jobs, the component that does each one, and the SIG that owns it. Two components get their own post:

- [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/)
- [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/)

Three groups end up needing this map:

- **Platform teams** porting their own Kubernetes to a cloud provider, often to more than one, so they control the cluster themselves. For them it lists what the managed service used to install.
- **Neoclouds** building a managed Kubernetes offering. For them it separates what to write from what to reuse.
- **Engineers at the hyperscalers** on the GKE, AKS, EKS and OKE teams. For them it is the lay of the land: which upstream project and which SIG sits under each part of the service they support.

## Eight jobs

Upstream Kubernetes leaves eight jobs to whoever builds the cluster. The map below groups them by the SIG that owns the component for each job, because the owner decides where a bug report or a design question goes.

![Eight job cards grouped by owning SIG. SIG Cloud Provider has four: node identity and cleanup and load balancers, both done by the cloud controller manager, control plane to nodes, done by the API server network proxy, and image pulls, done by a kubelet credential provider. SIG Cluster Lifecycle has machines, done by Cluster API and kubeadm. Outside the Kubernetes SIGs is the pod network, done by a CNI plugin or the CCM's routes. SIG Storage and SIG Cloud Provider share volumes, done by a CSI driver and its sidecars. SIG Autoscaling has capacity, done by Cluster Autoscaler or Karpenter.](./images/k8s-cloud-jobs-by-sig.svg)

*Each job and the component that does it, grouped by owner. Ownership as listed in [`sigs.yaml`](https://github.com/kubernetes/community/blob/master/sigs.yaml) in `kubernetes/community`.*

Jobs 2 and 3 are one binary, the cloud controller manager (CCM), so there are seven components to install. Only `kubeadm` ships in a Kubernetes release. Everything else on the map is installed separately.

SIG Cloud Provider owns the components for four of the eight jobs: the CCM library and the per-cloud CCM repos, the network proxy and the credential providers. It shares volumes with SIG Storage. The per-cloud CSI drivers are SIG Cloud Provider subprojects, and the sidecars they run with are SIG Storage's. A question about any of those goes to `#sig-cloud-provider` on Kubernetes Slack. Machines go to SIG Cluster Lifecycle and capacity to SIG Autoscaling.

## 1. Machines

Something has to create the VMs, install a kubelet on them and join them to the cluster. `kubeadm` does the joining. [Cluster API](https://cluster-api.sigs.k8s.io/) does the creating, through one infrastructure provider per cloud: `cluster-api-provider-aws`, `cluster-api-provider-azure` and `cluster-api-provider-gcp` are SIG Cluster Lifecycle subprojects.

One kubelet flag decides whether the rest of this map applies. `--cloud-provider=external` tells the kubelet that another component will fill in the cloud details. With `kubeadm` (`v1beta4` config) it is set per node:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: JoinConfiguration
nodeRegistration:
  kubeletExtraArgs:
  - name: cloud-provider
    value: external
```

A neocloud writing its own Cluster API provider implements the [`InfraMachine` contract](https://cluster-api.sigs.k8s.io/developer/providers/contracts/infra-machine) (contract version `v1beta2`). Two of its rules matter for the rest of this post. The provider sets `status.initialization.provisioned` once the VM exists. It also sets `spec.providerID`, which per the contract "must match the provider ID as seen on the node object corresponding to this machine". The component that writes that string on the Node is the CCM, so the two have to agree on its format.

## 2. Node identity and cleanup

A kubelet started with `--cloud-provider=external` registers its Node with a taint:

```yaml
spec:
  taints:
  - key: node.cloudprovider.kubernetes.io/uninitialized
    value: "true"
    effect: NoSchedule
```

The scheduler places only pods that tolerate the taint on that Node until a CCM removes it. The CCM looks the instance up in the cloud's API, writes what it finds onto the Node, and then removes the taint. Afterwards the Node looks like this:

```yaml
apiVersion: v1
kind: Node
metadata:
  labels:
    node.kubernetes.io/instance-type: <instance type>   # CCM
    topology.kubernetes.io/region: <region>             # CCM
    topology.kubernetes.io/zone: <zone>                 # CCM
spec:
  providerID: <provider>://<instance id>                # CCM
status:
  addresses: [...]                                      # CCM
```

Topology spread constraints and zonal volume placement read those labels, and Cluster API matches a Machine to its Node on `spec.providerID`. So the flag and the CCM come as a pair: with the flag and no CCM, every Node stays tainted and ordinary pods sit in `Pending`.

The CCM also cleans up. When the instance behind a Node is gone from the cloud, the CCM deletes the Node object. Without it, the Node for a terminated VM stays in the API as `NotReady` until someone deletes it.

Each cloud ships its own CCM on a shared library, [`k8s.io/cloud-provider`](https://github.com/kubernetes/cloud-provider):

- **AWS:** `aws-cloud-controller-manager`, from [cloud-provider-aws](https://github.com/kubernetes/cloud-provider-aws).
- **Azure:** `cloud-controller-manager` and `cloud-node-manager`, from [cloud-provider-azure](https://github.com/kubernetes-sigs/cloud-provider-azure).
- **GCP:** `cloud-controller-manager`, from [cloud-provider-gcp](https://github.com/kubernetes/cloud-provider-gcp).
- **OCI:** [oci-cloud-controller-manager](https://github.com/oracle/oci-cloud-controller-manager), in Oracle's org.
- **Other clouds:** CCMs exist for [OpenStack](https://github.com/kubernetes/cloud-provider-openstack), [vSphere](https://github.com/kubernetes/cloud-provider-vsphere), [Alibaba Cloud](https://github.com/kubernetes/cloud-provider-alibaba-cloud) and [Huawei Cloud](https://github.com/kubernetes-sigs/cloud-provider-huaweicloud).

A cloud with no CCM yet writes one Go interface and reuses the controllers. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers the interface, each controller's loop and how the four providers above differ.

## 3. Load balancers

A Service of `type: LoadBalancer` asks for an address that clients outside the cluster can reach. No upstream binary creates one, so on a cluster without a CCM the Service keeps `EXTERNAL-IP` at `<pending>`.

The CCM installed for job 2 does this job as well, with a second controller in the same binary, so there is nothing more to install. For each such Service it has the cloud create a load balancer with the cluster's Nodes behind it, then writes the address back to the Service:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  finalizers:
  - service.kubernetes.io/load-balancer-cleanup   # CCM
spec:
  type: LoadBalancer
  selector:
    app: web
  ports:
  - port: 443
status:
  loadBalancer:
    ingress:
    - ip: <address>                               # CCM
```

The finalizer keeps the Service object in the API until the cloud load balancer is deleted. While the Service exists, the CCM updates the load balancer's backends each time a Node joins or leaves.

Two things differ per cloud, and one is outside this job:

- **Annotations.** The Service API covers ports and selectors. Whether the load balancer is internal, and which kind the cloud creates, is set by an annotation that one provider reads, such as `service.beta.kubernetes.io/aws-load-balancer-type` or `service.beta.kubernetes.io/azure-load-balancer-internal`. A manifest moved between clouds needs those rewritten.
- **The address.** Some clouds return an IP in `status.loadBalancer.ingress` and some return a hostname.
- **Layer 7.** The CCM handles Services only. Ingress and Gateway API need a separate controller per cloud.

[The `service-lb-controller` section](/blog/inside-the-cloud-controller-manager/#service-lb-controller-load-balancers) of the CCM post covers which Nodes go behind the load balancer, what triggers a sync and how to hand a Service to a different controller.

## 4. Pod network

Pods on one node have to reach pods on another, and the cloud's network only knows the nodes' addresses. There are three ways to close that gap, and the choice decides whether the CCM is involved:

- **Routes in the cloud's route table.** Each Node gets a pod CIDR, and the CCM's route controller tells the cloud which instance sits behind it. This is the only one of the three that uses the CCM.
- **An overlay.** The CNI plugin encapsulates pod traffic between nodes, so the cloud sees node-to-node packets only.
- **Addresses from the cloud's own network.** The CNI plugin asks the cloud for addresses and gives them to pods directly.

The second and third turn the route controller off with one CCM flag. The AWS example manifest ships that way:

```yaml
args:
- --cloud-provider=aws
# Set --configure-cloud-routes=true if required by your CNI
- --configure-cloud-routes=false
```

The CNI plugin is the one component on this map that no Kubernetes SIG ships. The CNI specification is its own project, and the plugins come from vendors and from the clouds.

## 5. Control plane to nodes

`kube-apiserver` opens connections toward the nodes for `kubectl logs`, `kubectl exec`, port-forwarding, admission webhooks served from pods, and aggregated APIs. When the control plane and the nodes share a network, those go direct. A provider that hosts its customers' control planes outside the customers' networks has no route for them.

The [API server network proxy](https://github.com/kubernetes-sigs/apiserver-network-proxy), also called Konnectivity, turns the direction around. An agent in the node network dials a server next to `kube-apiserver` and keeps the connection open, and `kube-apiserver` sends its node-bound connections down it. One file switches it on, passed with `--egress-selector-config-file`:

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

Unlike the CCM, there is one implementation for every cloud and nothing to write. A `kubeadm` cluster whose control plane nodes sit on the workers' network can skip it. [Inside the API server network proxy](/blog/inside-the-apiserver-network-proxy/) covers the protocol, agent authentication and running more than one server.

## 6. Volumes

A `PersistentVolumeClaim` on a cluster with no storage driver stays `Pending`. Cloud disks come from a CSI driver, which is two workloads: a controller that calls the cloud's API to create and attach disks, and a node plugin that mounts them. The Kubernetes-facing half is shared. SIG Storage's [`kubernetes-csi`](https://kubernetes-csi.github.io/docs/sidecar-containers.html) maintains the sidecar containers that watch the API and call the driver: `external-provisioner`, `external-attacher`, `external-resizer`, `external-snapshotter`, `node-driver-registrar` and `livenessprobe`.

The per-cloud half sits in SIG Cloud Provider's subprojects: `aws-ebs-csi-driver`, `azuredisk-csi-driver` and `gcp-compute-persistent-disk-csi-driver`. OCI's driver ships from the same repo as its CCM. What a user sees is a `StorageClass` that names the driver:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: block
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
```

`WaitForFirstConsumer` holds the disk back until the pod has a Node, so the disk is created in that Node's zone. That depends on job 2: a Node without zone labels gives the scheduler nothing to match a zonal disk against.

## 7. Image pulls

A cloud's private registry hands out short-lived credentials, and the kubelet has no code to fetch them. Since v1.26 (stable) the kubelet [runs an exec plugin](https://kubernetes.io/docs/tasks/administer-cluster/kubelet-credential-provider/) for images that match a pattern. Two kubelet flags set it up: `--image-credential-provider-bin-dir` for the directory holding the binary, and `--image-credential-provider-config` for a file like this:

```yaml
apiVersion: kubelet.config.k8s.io/v1
kind: CredentialProviderConfig
providers:
- name: ecr-credential-provider
  matchImages:
  - "*.dkr.ecr.*.amazonaws.com"
  defaultCacheDuration: "12h"
  apiVersion: credentialprovider.kubelet.k8s.io/v1
```

The plugins ship from the CCM repos: `ecr-credential-provider` from cloud-provider-aws, `acr-credential-provider` from cloud-provider-azure and `auth-provider-gcp` from cloud-provider-gcp. The binary and both flags have to be on the node before the kubelet starts, so this one belongs in the node image, not in a manifest applied later.

## 8. Capacity

Nothing in upstream Kubernetes adds a node when pods do not fit. SIG Autoscaling owns two projects that do, and both need per-cloud code.

[Cluster Autoscaler](https://github.com/kubernetes/autoscaler/tree/master/cluster-autoscaler) resizes node groups the cloud already has. Its README lists one provider per cloud, including AWS, Azure, GCE and OCI, plus two that are not a cloud: `clusterapi`, which scales Cluster API's machine sets, and `externalgrpc`.

[Karpenter](https://github.com/kubernetes-sigs/karpenter) creates instances one at a time from the pending pods' requirements. The core is a library, and each cloud implements its `CloudProvider` interface:

```go
type CloudProvider interface {
	Create(context.Context, *v1.NodeClaim) (*v1.NodeClaim, error)
	Delete(context.Context, *v1.NodeClaim) error
	Get(context.Context, string) (*v1.NodeClaim, error)
	List(context.Context) ([]*v1.NodeClaim, error)
	GetInstanceTypes(context.Context, *v1.NodePool) ([]*InstanceType, error)
	// ...
}
```

Its README links providers for AWS, Azure, GCP, OCI and Cluster API, each in its own repo.

The autoscalers and the CCM meet on the Node. Before Cluster Autoscaler removes a node it adds the `ToBeDeletedByClusterAutoscaler` taint, and the CCM's Service controller leaves a Node with that taint out of the set it sends to the cloud's load balancers.

## The order they come up in

The components depend on each other, and the taint from job 2 decides the order.

![Six steps in order. Machines and the node image, then the cloud controller manager, then the pod network, then the API server network proxy where the networks are split, then the CSI driver, then the autoscaler. Next to each step is what starts working once it is in place.](./images/k8s-cloud-bringup-order.svg)

*What to install, in order, and what starts working after each step.*

The CCM is the tight spot. It has to run on Nodes that are still tainted `uninitialized`, before any pod network exists. The [upstream example manifest](https://kubernetes.io/docs/tasks/administer-cluster/running-cloud-controller/) carries the toleration with the comment "this is required so CCM can bootstrap itself", and the AWS, Azure and OCI example manifests all set `hostNetwork: true`. A CCM Deployment with neither sits in `Pending` on the Nodes it is there to initialize.

## What this map leaves out

The eight jobs get a cluster to the point where pods schedule, pull images, mount disks and receive traffic. A production cluster needs four more things that this post does not cover:

- **Credentials for the components themselves.** The CCM, the CSI controller and the autoscaler each call the cloud's API and need an identity there. How they get one is per cloud.
- **Ingress and Gateway API controllers.** A Service of `type: LoadBalancer` is the only load balancer the CCM handles. Layer 7 is a separate controller per cloud. `aws-load-balancer-controller` is one, in SIG Cloud Provider's AWS subproject.
- **DNS records.** `external-dns` is a SIG Network subproject.
- **GPUs and other devices.** Device plugins and DRA drivers come from the hardware vendors.

## Where each reader starts

The eight jobs are the same for all three groups named at the top of this post. The first step differs. A platform team installs components that already exist. A neocloud writes the per-cloud half of them. A hyperscaler engineer already runs all of them and needs to find the upstream code under each one.

- **Platform teams.** Go through the eight jobs for each target cloud and write down the component next to each one. Jobs 1, 4 and 8 are choices. Jobs 2, 3, 6 and 7 have one answer per cloud. Job 5 applies only where the control plane cannot reach the node network.
- **Neoclouds.** The code to write is a CCM (one interface), a CSI driver, a Cluster API infrastructure provider, and either a Cluster Autoscaler provider or a Karpenter provider. The network proxy, the CSI sidecars and both autoscaler cores are reused as they are.
- **Hyperscaler engineers.** The managed service's node identity, load balancers, disks and image pulls each map to one upstream repo in the map at the top of this post. Start with [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) for how the other providers implement the same interface.

The names in this post were checked against `k8s.io/cloud-provider` `v0.38.0`, `kubeadm` `v1.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `oci-cloud-controller-manager` `v1.36.0` and the `main` branches of Cluster API, Karpenter and Cluster Autoscaler on 2026-12-23. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
