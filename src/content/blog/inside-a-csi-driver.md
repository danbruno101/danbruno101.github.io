---
title: "Inside a CSI driver"
description: "How a CSI driver gives upstream Kubernetes cloud disks: the three gRPC services, the sidecars that call them, the API objects a driver registers, one volume from claim to mount, zone topology, resize, snapshots, credentials, and what to check when a claim stays Pending or a volume will not attach."
pubDate: 2026-12-24T06:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 6
---

A `PersistentVolumeClaim` on a cluster with no storage driver stays `Pending`. `kubectl describe pvc` shows one event repeating, with reason `ExternalProvisioning` (one line in the source, wrapped here):

```text
Waiting for a volume to be created either by the external provisioner
'ebs.csi.aws.com' or manually by the system administrator. If volume creation
is delayed, please verify that the provisioner is running and correctly registered.
```

Every pod that mounts the claim stays `Pending` with it. When the disk exists and the driver is broken further along, the pod is scheduled and sits in `ContainerCreating` with a `FailedAttachVolume` or `FailedMount` event.

No binary built from `kubernetes/kubernetes` creates the disk. The [volume types reference](https://kubernetes.io/docs/reference/storage/volume-types/) lists the in-tree `awsElasticBlockStore` and `azureDisk` drivers as removed in v1.27 and `gcePersistentDisk` in v1.28, with all operations redirected to `ebs.csi.aws.com`, `disk.csi.azure.com` and `pd.csi.storage.gke.io`. In v1.38.0 the redirect has no feature gate, so a `StorageClass` that still says `provisioner: kubernetes.io/aws-ebs` waits for the CSI driver like any other.

The component is a Container Storage Interface (CSI) driver. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) places it among the other components a builder adds to upstream Kubernetes. This post opens it up, for three readers:

- **Platform teams** installing one driver per cloud and debugging claims that do not bind.
- **Neoclouds** writing a driver for their own disk API.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, tracing a stuck volume to one sidecar and one RPC.

Everything below was read from the CSI spec `v1.14.0`, Kubernetes `v1.38.0`, `external-provisioner` `v6.4.1`, `external-attacher` `v4.13.1`, `external-resizer` `v2.3.1`, `external-snapshotter` `v8.7.1`, `node-driver-registrar` `v2.18.1`, `livenessprobe` `v2.20.1` and `aws-ebs-csi-driver` `v1.70.0`. The EBS driver is the running example. Other drivers are named where they differ.

## Three services on one socket

A CSI driver is one binary that serves gRPC on a Unix socket. The [CSI spec](https://github.com/container-storage-interface/spec/blob/master/spec.md) defines "three sets of RPCs", and a driver reports capabilities to say which optional ones it implements:

- **`Identity`**, in every copy of the driver. `GetPluginInfo` returns the driver's name, such as `ebs.csi.aws.com`. `GetPluginCapabilities` says whether volumes are tied to a topology (`VOLUME_ACCESSIBILITY_CONSTRAINTS`). `Probe` is the health check.
- **`Controller`**, the half that calls the cloud's API from any machine. Each pair sits behind a capability: `CreateVolume` and `DeleteVolume` (`CREATE_DELETE_VOLUME`), `ControllerPublishVolume` and `ControllerUnpublishVolume` (`PUBLISH_UNPUBLISH_VOLUME`), `ControllerExpandVolume` (`EXPAND_VOLUME`), `CreateSnapshot` and `DeleteSnapshot` (`CREATE_DELETE_SNAPSHOT`).
- **`Node`**, the half that runs on the machine where the volume is used. `NodePublishVolume` and `NodeUnpublishVolume` are required. `NodeStageVolume` and `NodeUnstageVolume` (`STAGE_UNSTAGE_VOLUME`) and `NodeExpandVolume` are optional. `NodeGetInfo` is required once the controller has `PUBLISH_UNPUBLISH_VOLUME`.

"Publish" is the spec's word for attach on the controller side and for mount on the node side. The spec says of these calls "This operation MUST be idempotent", because the caller retries after a timeout without knowing whether the first call landed.

`csi.proto` at `v1.14.0` also defines `GroupController` and `SnapshotMetadata`. A disk mounts without either.

## What runs where

The same binary is deployed twice, as a controller Deployment and as a node DaemonSet. SIG Storage's sidecar containers sit between it and the Kubernetes API.

![Anatomy of a CSI driver install. A controller Deployment holds five SIG Storage sidecars and the driver's controller container on one Unix socket. The sidecars watch kube-apiserver and the driver calls the cloud's disk API. On each Node a DaemonSet pod holds node-driver-registrar, liveness-probe and the driver's node container, which the kubelet finds through a registration socket and calls over the driver socket.](./images/csi-driver-anatomy.svg)

*Blue is written per cloud. Grey is the same code on every cloud.*

**The controller Deployment** holds the driver in controller mode and one sidecar per job. Each sidecar watches one kind of object and turns a change into an RPC on the shared socket:

- `external-provisioner` watches `PersistentVolumeClaim` and calls `CreateVolume` and `DeleteVolume`.
- `external-attacher` watches `VolumeAttachment` and calls `ControllerPublishVolume` and `ControllerUnpublishVolume`.
- `external-resizer` watches claims for a larger request and calls `ControllerExpandVolume`.
- `external-snapshotter` watches `VolumeSnapshotContent` and calls `CreateSnapshot` and `DeleteSnapshot`.
- `livenessprobe` serves `/healthz` by calling `Probe`.

The EBS manifest (`deploy/kubernetes/base/controller.yaml`) puts the socket in an `emptyDir` mounted at `/var/lib/csi/sockets/pluginproxy/`. It runs two replicas with `--leader-election=true` on the four controller sidecars, so one copy of each acts.

**The node DaemonSet** holds the driver in node mode, `node-driver-registrar` and `livenessprobe`. The driver's socket sits on a `hostPath` so the kubelet can reach it. From the EBS `node.yaml`, with its environment variables inlined:

```yaml
containers:
- name: node-driver-registrar
  args:
  - --csi-address=/csi/csi.sock
  - --kubelet-registration-path=/var/lib/kubelet/plugins/ebs.csi.aws.com/csi.sock
volumes:
- name: plugin-dir          # mounted at /csi
  hostPath:
    path: /var/lib/kubelet/plugins/ebs.csi.aws.com/
- name: registration-dir    # mounted at /registration
  hostPath:
    path: /var/lib/kubelet/plugins_registry/
```

`node-driver-registrar` asks the driver for its name with `GetPluginInfo` and creates `/registration/<driver name>-reg.sock`. On the host that file is in the kubelet's plugin registration directory, `plugins_registry` under the kubelet root (`/var/lib/kubelet` by default). The kubelet's plugin watcher finds the socket, learns the driver's own socket path from it, and calls `NodeGetInfo` there. The registrar's README says it "does not interact with the Kubernetes API".

That gives the division of work. `kube-controller-manager` and `kube-scheduler` never open a driver socket and never call a cloud. They write API objects, a sidecar reacts, and the driver makes the cloud call. The kubelet is the one upstream binary that speaks CSI, and only to the `Node` service on its own machine.

The node container runs `privileged: true` with `/var/lib/kubelet` mounted `mountPropagation: Bidirectional`, because the mounts it makes have to appear on the host. Every container here is an image, so on a private registry the first pull depends on [the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/).

## The objects a driver registers

Three kinds in `storage.k8s.io/v1` hold what Kubernetes knows about a driver.

**`CSIDriver`** is one object per driver, installed with its manifests. This is the EBS one:

```yaml
apiVersion: storage.k8s.io/v1
kind: CSIDriver
metadata:
  name: ebs.csi.aws.com
spec:
  attachRequired: true
  podInfoOnMount: false
  nodeAllocatableUpdatePeriodSeconds: 10
  fsGroupPolicy: File
```

- `attachRequired`: when `false`, no `VolumeAttachment` is created and the kubelet goes straight to mounting. With no `CSIDriver` object at all, attach is not skipped.
- `podInfoOnMount`: when `true`, the kubelet adds the pod's name, namespace and UID to `NodePublishVolume`.
- `fsGroupPolicy`: `ReadWriteOnceWithFSType` (the default), `File` or `None`. It decides whether the kubelet changes the volume's ownership to the pod's `fsGroup`.
- `storageCapacity`: when `true`, the scheduler checks `CSIStorageCapacity` objects before it picks a Node.
- `nodeAllocatableUpdatePeriodSeconds`: how often the kubelet refreshes the attach limit in `CSINode`. The minimum is 10.
- `preventPodSchedulingIfMissing`: when `true`, the scheduler rejects a Node whose `CSINode` has no entry for this driver. It defaults to `false`.

**`CSINode`** is one object per Node, with the Node's name. The kubelet writes it from the `NodeGetInfo` answer:

```yaml
apiVersion: storage.k8s.io/v1
kind: CSINode
metadata:
  name: ip-10-0-1-7.eu-west-1.compute.internal
spec:
  drivers:
  - name: ebs.csi.aws.com
    nodeID: i-0abc1234def567890     # the cloud's name for this machine
    topologyKeys:
    - kubernetes.io/os
    - topology.ebs.csi.aws.com/zone
    - topology.kubernetes.io/zone
    allocatable:
      count: 25                     # max_volumes_per_node, value illustrative
```

`nodeID` is what `external-attacher` passes to `ControllerPublishVolume`. `topologyKeys` names the Node labels the provisioner reads, and the kubelet writes those labels on the Node in the same step. `allocatable.count` is the attach limit the scheduler's `NodeVolumeLimits` plugin enforces.

**`VolumeAttachment`** is one object per volume and Node pair. The attach/detach controller in `kube-controller-manager` creates it and `external-attacher` completes it. `spec` holds `attacher` (the driver name), `nodeName` and `source.persistentVolumeName`. `status` holds `attached`, `attachmentMetadata` (what `ControllerPublishVolume` returned), `attachError` and `detachError`.

## One volume, from claim to mount

What a user sees of the driver is a `StorageClass`:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: block
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
reclaimPolicy: Delete
allowVolumeExpansion: true
parameters:
  type: gp3
allowedTopologies:
- matchLabelExpressions:
  - key: topology.kubernetes.io/zone
    values: ["eu-west-1a", "eu-west-1b"]
```

`provisioner` has to equal the name the driver returns from `GetPluginInfo`. `volumeBindingMode` defaults to `Immediate` and `reclaimPolicy` to `Delete`. `parameters` is the driver's own API. `allowedTopologies` limits which Nodes qualify, by label.

![Nine numbered steps from claim to mount, each with the actor and what it writes. Four steps send an RPC to the driver: external-provisioner calls CreateVolume, external-attacher calls ControllerPublishVolume, and the kubelet calls NodeStageVolume and then NodePublishVolume.](./images/csi-volume-lifecycle.svg)

*Each step, who takes it, what it writes, and the RPC it sends to the driver.*

1. A claim names the class. Under `WaitForFirstConsumer` the PV controller waits. The claim's event is `WaitForFirstConsumer`, or `WaitForPodScheduled` once a pod references it.
2. `kube-scheduler` picks a Node for the pod, and its `VolumeBinding` plugin annotates the claim with `volume.kubernetes.io/selected-node`.
3. The PV controller sees that annotation, sets `volume.kubernetes.io/storage-provisioner` to the driver's name, and records the `ExternalProvisioning` event from the top of this post.
4. `external-provisioner` sees a claim annotated with its driver's name and calls `CreateVolume` with the size, the class's `parameters` and the selected Node's topology. It then writes a `PersistentVolume` named `pvc-<claim UID>`:

   ```yaml
   spec:
     csi:
       driver: ebs.csi.aws.com
       volumeHandle: vol-0def5678abc123456
     persistentVolumeReclaimPolicy: Delete
     nodeAffinity:
       required:
         nodeSelectorTerms:
         - matchExpressions:
           - key: topology.kubernetes.io/zone
             operator: In
             values: ["eu-west-1a"]
   ```

5. The PV controller binds claim and volume, and the scheduler binds the pod to the Node.
6. The attach/detach controller creates a `VolumeAttachment` named `csi-` plus a SHA-256 of the volume handle, driver name and Node name.
7. `external-attacher` reads `nodeID` from the Node's `CSINode`, calls `ControllerPublishVolume`, and sets `status.attached: true`.
8. The kubelet reads the `VolumeAttachment` and calls `NodeStageVolume` with a staging path under `plugins/kubernetes.io/csi/<driver>/` in its root directory. The EBS driver formats the device if it has no filesystem and mounts it there.
9. The kubelet calls `NodePublishVolume` with a path under the pod's own directory, the driver bind-mounts the staged filesystem onto it, and the container starts.

Under `Immediate`, provisioning starts before any pod exists and the provisioner picks the preferred zone by a hash of the claim's name. The pod then has to follow the disk.

## Taking it apart

Deletion runs the chain backwards, and a finalizer holds each object until its step is done.

- **Pod deleted.** The kubelet calls `NodeUnpublishVolume`, then `NodeUnstageVolume`.
- **Detach.** The attach/detach controller deletes the `VolumeAttachment`. `external-attacher` holds it with the finalizer `external-attacher/ebs-csi-aws-com` until `ControllerUnpublishVolume` succeeds. It puts the same finalizer on the `PersistentVolume`.
- **Claim deleted.** `kubernetes.io/pvc-protection` keeps the claim while a pod uses it. After that the volume's phase becomes `Released`.
- **Volume deleted.** `external-provisioner` acts on a `Released` volume whose `persistentVolumeReclaimPolicy` is `Delete`. It calls `DeleteVolume`, removes its finalizer and the object goes away. With `Retain` it does nothing, and the disk and the `PersistentVolume` both stay.

The provisioner's finalizer is too long for a sentence:

```text
external-provisioner.volume.kubernetes.io/finalizer
```

A `PersistentVolume` stuck in `Terminating` still carries one of these, and which one says which sidecar has not finished.

## Topology

A cloud disk lives in one zone and attaches only to instances in that zone. So the zone has to travel from the Node into `CreateVolume` and back onto the volume. This is where a CSI driver depends on the cloud controller manager (CCM).

![How a Node's zone reaches the disk. The cloud controller manager writes topology.kubernetes.io/zone and spec.providerID on the Node. The kubelet adds the driver's own zone label and lists the keys in CSINode. external-provisioner reads them and calls CreateVolume. The driver creates the disk in that zone, and the PersistentVolume gets a matching node affinity.](./images/csi-zone-topology.svg)

*Two writers label the Node. The provisioner reads the labels the driver listed in `CSINode`.*

Two components put zone labels on a Node. The CCM writes `topology.kubernetes.io/zone` when it initializes the Node, which [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers. The kubelet writes the topology segments the driver returns from `NodeGetInfo`. Drivers began with a key of their own: `topology.ebs.csi.aws.com/zone`, `topology.disk.csi.azure.com/zone`, `topology.gke.io/zone`. The EBS driver at `v1.70.0` reports its own key and `topology.kubernetes.io/zone` together, marks its own key deprecated, and returns only the well-known key on the volume.

`external-provisioner` reads the keys from the selected Node's `CSINode`, reads their values from the Node's labels, and sends them as `accessibility_requirements`. The driver answers with the zone it used, and the provisioner turns that into `spec.nodeAffinity`. From then on the scheduler places a pod that uses the claim only on a Node whose labels match. With no such Node the pod stays `Pending`.

The CCM is involved in three places:

- **Where the node plugin learns its zone.** The EBS node container tries instance metadata first and falls back to the Node object (`--metadata-sources`). The fallback parses the instance ID out of `spec.providerID` and takes the zone from the label the CCM wrote. OCI's node driver has only that path. It reads `topology.kubernetes.io/zone` from the Node and fails `NodeGetInfo` with "Failed to get availability domain of node from kube api server."
- **Agreement on the string.** The kubelet refuses to register a driver whose topology value differs from a label already on the Node, with "detected topology value collision". A driver and a CCM that both write `topology.kubernetes.io/zone` have to produce the same value.
- **`allowedTopologies`.** The scheduler matches it against Node labels, so a class keyed on the well-known label matches nothing on Nodes no CCM has labeled.

The same facts limit an autoscaler. A pending pod whose claim is bound to a disk in one zone needs a new Node in that zone, and `allocatable.count` caps the volumes per Node. Cluster Autoscaler's FAQ recommends one node group per zone for this reason. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers how each one handles volume topology and attach limits.

## Resize and snapshots

Both features are one more sidecar calling optional RPCs.

**Resize** needs `allowVolumeExpansion: true` on the class. Raising `spec.resources.requests.storage` on a bound claim makes `external-resizer` call `ControllerExpandVolume`, which grows the disk in the cloud. When the answer has `node_expansion_required` set, the resizer puts the `FileSystemResizePending` condition on the claim, and the kubelet calls `NodeExpandVolume` to grow the filesystem. The claim's events are `Resizing`, `FileSystemResizeRequired`, then `VolumeResizeSuccessful` or `VolumeResizeFailed`.

**Snapshots** are not in the core API. The `external-snapshotter` repo ships the `VolumeSnapshotClass`, `VolumeSnapshot` and `VolumeSnapshotContent` CRDs in `snapshot.storage.k8s.io` and a `snapshot-controller`. Both are installed once per cluster, whatever drivers it has, and the README asks distributors to bundle them. `snapshot-controller` watches `VolumeSnapshot` and `VolumeSnapshotContent`. The `csi-snapshotter` sidecar in each driver's controller pod watches only the content objects and calls `CreateSnapshot`.

## Credentials

The controller is the only part that changes anything in the cloud, so it is the only part that needs a cloud identity. The EBS docs put it as "Only the controller (`ebs-csi-controller-sa`) needs AWS credentials" and list EKS Pod Identity, IAM roles for service accounts and a `Secret` as ways to supply them.

The node DaemonSet needs no cloud credentials. It needs to know which instance it is on, from instance metadata or from the Node object. How the controller's identity is granted is per cloud, as it is for the CCM.

## What a neocloud writes

A neocloud writes the three services against its own disk API. Everything grey in the first diagram is reused as it is.

- **The smallest useful driver.** `Identity`, the create and delete pair, the controller publish pair, the node stage and publish pairs, and `NodeGetInfo`. That last call returns a node ID the controller can map to an instance, a zone segment and `max_volumes_per_node`.
- **One zone string.** Report the zone under `topology.kubernetes.io/zone` with the value the CCM writes, or the kubelet rejects the registration.
- **Idempotent calls.** The sidecars retry with backoff, from `--retry-interval-start` (1s) up to `--retry-interval-max` (5m). `external-attacher` does not treat a timed-out `ControllerPublishVolume` as final, because the attach may still be in progress.
- **The manifests.** A Deployment, a DaemonSet, the `CSIDriver` object and RBAC for each sidecar.

Ownership follows the same split. In [`sigs.yaml`](https://github.com/kubernetes/community/blob/master/sigs.yaml), every sidecar named in this post is under SIG Storage's `kubernetes-csi` subproject. The kubelet's CSI client in `pkg/volume` is SIG Storage's `volumes` subproject. `aws-ebs-csi-driver`, `azuredisk-csi-driver` and `gcp-compute-persistent-disk-csi-driver` are under SIG Cloud Provider's `provider-aws`, `provider-azure` and `provider-gcp` subprojects. OCI's driver is not in `sigs.yaml`. It is built from `oracle/oci-cloud-controller-manager`, the same repo as its CCM.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# The events on a Pending claim
kubectl describe pvc <claim>

# Whether the driver is registered on the Node, with which keys and what limit
kubectl get csinode <node> -o yaml

# What the driver said about the attach
kubectl get volumeattachment <name> -o jsonpath='{.status.attachError.message}'

# The sidecar that owns the step (container names from the EBS manifest)
kubectl -n kube-system logs deploy/ebs-csi-controller -c csi-provisioner
kubectl -n kube-system logs deploy/ebs-csi-controller -c csi-attacher
```

- **Claim `Pending`, only `ExternalProvisioning` events.** Nothing answers to that provisioner name. The driver is not installed, its controller pod is not running, or `provisioner` in the class differs from the driver's name. A working provisioner adds a `Provisioning` event of its own.
- **Claim `Pending`, `WaitForFirstConsumer`.** Not a failure: no pod uses the claim yet. `WaitForPodScheduled` means a pod uses it and is not scheduled yet, so read the pod's `FailedScheduling` event.
- **Claim `Pending`, `ProvisioningFailed`.** The message is the driver's error, which is where a missing cloud permission shows. `no topology key found for node` comes from the provisioner: the selected Node's `CSINode` lists no keys for this driver.
- **Pod `Pending`, a volume reason in `FailedScheduling`.** The first message below means the disk's zone has no Node the pod fits on. The second means the candidates are at `allocatable.count`.

  ```text
  node(s) didn't match PersistentVolume's node affinity
  node(s) exceed max volume count
  ```

- **Pod `ContainerCreating`, `FailedAttachVolume`.** The event starts `AttachVolume.Attach failed for volume` and ends with `status.attachError.message`. The EBS driver answers `ResourceExhausted` with "Attachment limit exceeded" at the limit. An error ending `does not contain driver ebs.csi.aws.com` means the node plugin never registered there. "Volume is already exclusively attached to one node" means an older `VolumeAttachment` still holds the disk.
- **Pod `ContainerCreating`, `FailedMount`.** `MountVolume.MountDevice failed` is `NodeStageVolume` and `MountVolume.SetUp failed` is `NodePublishVolume`. The kubelet's log and the driver's node container on that Node have the rest. "not found in the list of registered CSI drivers" means the kubelet has no socket for the driver.
- **A volume stays attached to a Node whose VM is gone.** The attach/detach controller wants a detach only once the pod is gone from the API or terminated. It then refuses while the Node still reports the volume as mounted. For a Node that is not `Ready` it force-detaches after `ReconcilerMaxWaitForUnmountDuration`, a constant of 6 minutes, and logs "maxWaitForUnmountDuration expired, force detaching". `--disable-force-detach-on-timeout` (default `false`) turns that off. Two things skip the wait in v1.38.0. One is the `node.kubernetes.io/out-of-service` taint. The other is deletion of the Node object, after which the controller clears the mounted state at once. Deleting the Node of a dead VM is the CCM's job.

`kube-controller-manager` counts forced detaches per reason (`timeout` or `out-of-service`) in one metric:

```text
attachdetach_controller_forced_detaches
```

## Where each reader goes next

The sidecars and the Kubernetes objects are the same under every driver. What differs per reader is whether the driver is installed, written or supported.

- **Platform teams.** Install the driver after the CCM, because the zone labels and `spec.providerID` have to be on the Node first. Read [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) for how the Nodes that run the DaemonSet come up.
- **Neoclouds.** Write `NodeGetInfo` and `CreateVolume` against the zone string the CCM uses, make every call idempotent, and reuse the sidecars unchanged. Then read [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/), because the attach limit the driver reports decides where new capacity can go.
- **Hyperscaler engineers.** Start from the event reason, find the step in the nine above, and read that sidecar's log. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers the labels the driver depends on.

The names in this post were checked against the CSI spec `v1.14.0`, Kubernetes `v1.38.0`, `external-provisioner` `v6.4.1`, `external-attacher` `v4.13.1`, `external-resizer` `v2.3.1`, `external-snapshotter` `v8.7.1`, `node-driver-registrar` `v2.18.1`, `livenessprobe` `v2.20.1`, `aws-ebs-csi-driver` `v1.70.0`, `azuredisk-csi-driver` `v1.36.4`, `gcp-compute-persistent-disk-csi-driver` `v1.30.1` and `oci-cloud-controller-manager` `v1.36.0` on 2026-12-24. Nothing here was run on a live cluster for this post. If a driver behaves differently from what is described, I'd like to hear about it in `#sig-storage` on Kubernetes Slack.
