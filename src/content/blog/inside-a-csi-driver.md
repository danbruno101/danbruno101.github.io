---
title: "Inside a CSI driver"
description: "How a CSI driver gives upstream Kubernetes cloud disks: the three gRPC services, the sidecars that call them, the API objects a driver registers, one volume from claim to mount, zone topology, resize, snapshots, credentials, and what to check when a claim stays Pending or a volume will not attach."
pubDate: 2026-12-24T06:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 6
---

A `PersistentVolumeClaim` whose `StorageClass` names a driver that is not running stays `Pending`. `kubectl describe pvc` shows one event with reason `ExternalProvisioning`, repeated every 15 seconds (the PV controller's `--pvclaimbinder-sync-period`). The message is one line in the source, wrapped here:

```text
Waiting for a volume to be created either by the external provisioner
'ebs.csi.aws.com' or manually by the system administrator. If volume creation
is delayed, please verify that the provisioner is running and correctly registered.
```

Every pod that mounts the claim stays `Pending` with it. When the disk exists and the driver is broken further along, the pod is scheduled and sits in `ContainerCreating` with a `FailedAttachVolume` or `FailedMount` event.

No binary built from `kubernetes/kubernetes` creates the disk. The [volume types reference](https://kubernetes.io/docs/reference/storage/volume-types/) lists the in-tree `awsElasticBlockStore` and `azureDisk` drivers as removed in v1.27 and `gcePersistentDisk` in v1.28, with all operations redirected to `ebs.csi.aws.com`, `disk.csi.azure.com` and `pd.csi.storage.gke.io`. In `v1.38.0` the redirect has no feature gate, so a `StorageClass` that still says `provisioner: kubernetes.io/aws-ebs` waits for the CSI driver like any other.

The component is a Container Storage Interface (CSI) driver. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) shows where it sits among the components a cloud needs around upstream Kubernetes. This post follows one volume through it, for three readers:

- **Platform teams** installing one driver per cloud and debugging claims that do not bind.
- **Neoclouds** writing a driver for their own disk API.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, tracing a stuck volume to one sidecar and one RPC.

Everything below was read from the CSI spec `v1.14.0`, Kubernetes `v1.38.0`, the SIG Storage sidecars and `aws-ebs-csi-driver` `v1.70.0`, which is the running example. The last paragraph lists every tag.

## Three services on one socket

A CSI driver is one binary that serves gRPC on a Unix socket. The [CSI spec](https://github.com/container-storage-interface/spec/blob/master/spec.md) defines "three sets of RPCs", and a driver reports capabilities to say which optional ones it implements:

- **`Identity`**, in every copy of the driver. `GetPluginInfo` returns the driver's name, such as `ebs.csi.aws.com`. `GetPluginCapabilities` says whether volumes are tied to a topology (`VOLUME_ACCESSIBILITY_CONSTRAINTS`). `Probe` is the health check.
- **`Controller`**, the half that calls the cloud's API from any machine. `ControllerGetCapabilities` and `ValidateVolumeCapabilities` are required. Each pair after that sits behind a capability: `CreateVolume` and `DeleteVolume` (`CREATE_DELETE_VOLUME`), `ControllerPublishVolume` and `ControllerUnpublishVolume` (`PUBLISH_UNPUBLISH_VOLUME`), `ControllerExpandVolume` (`EXPAND_VOLUME`), `CreateSnapshot` and `DeleteSnapshot` (`CREATE_DELETE_SNAPSHOT`).
- **`Node`**, the half that runs on the machine where the volume is used. `NodeGetCapabilities`, `NodePublishVolume` and `NodeUnpublishVolume` are required. `NodeStageVolume` and `NodeUnstageVolume` (`STAGE_UNSTAGE_VOLUME`) and `NodeExpandVolume` are optional. `NodeGetInfo` is required once the controller has `PUBLISH_UNPUBLISH_VOLUME`.

"Publish" is the spec's word for attach on the controller side and for mount on the node side. The spec says of these calls "This operation MUST be idempotent", because the caller retries after a timeout without knowing whether the first call landed.

## What runs where

The same binary is deployed twice, as a controller Deployment and as a node DaemonSet. SIG Storage's sidecar containers sit between it and the Kubernetes API.

![Anatomy of a CSI driver install. A controller Deployment holds five SIG Storage sidecars and the driver's controller container on one Unix socket. The sidecars watch kube-apiserver and the driver calls the cloud's disk API. On each Node a DaemonSet pod holds node-driver-registrar, liveness-probe and the driver's node container, which the kubelet finds through a registration socket.](./images/csi-driver-anatomy.svg)

*Blue is written per cloud. Grey is the same code on every cloud.*

**The controller Deployment** holds the driver in controller mode and one sidecar per job. Each sidecar watches one kind of object and turns a change into an RPC on the shared socket:

- `external-provisioner` watches `PersistentVolumeClaim` and calls `CreateVolume` and `DeleteVolume`.
- `external-attacher` watches `VolumeAttachment` and calls `ControllerPublishVolume` and `ControllerUnpublishVolume`.
- `external-resizer` watches claims for a larger request and calls `ControllerExpandVolume`.
- `external-snapshotter` watches `VolumeSnapshotContent` and calls `CreateSnapshot` and `DeleteSnapshot`.
- `livenessprobe` serves `/healthz` by calling `Probe`.

The EBS manifest (`deploy/kubernetes/base/controller.yaml`) names the first four containers `csi-provisioner`, `csi-attacher`, `csi-resizer` and `csi-snapshotter`, and runs two replicas with `--leader-election=true` on those four, so one copy of each acts.

**The node DaemonSet** holds the driver in node mode, `node-driver-registrar` and `livenessprobe`. Two `hostPath` volumes put the driver's socket and the registration socket where the kubelet can reach them. From the EBS `node.yaml`, environment variables inlined:

```yaml
- name: node-driver-registrar
  args:
  - --csi-address=/csi/csi.sock
  - --kubelet-registration-path=/var/lib/kubelet/plugins/ebs.csi.aws.com/csi.sock
```

Both flags name the driver's socket: `--csi-address` by its path inside the registrar's container, `--kubelet-registration-path` by its path on the host.

`node-driver-registrar` asks the driver for its name with `GetPluginInfo` and creates `<driver name>-reg.sock` in the kubelet's plugin registration directory, `plugins_registry` under the kubelet root (`/var/lib/kubelet` by default). The kubelet's plugin watcher finds the socket, is given the host path, and calls `NodeGetInfo` there. It writes the answer to the Node first (the annotation `csi.volume.kubernetes.io/nodeid` and the topology labels), then to the Node's `CSINode`.

The kubelet reports the result back over the registration socket. On a failure the registrar logs "Registration process failed with error, restarting registration container" with the kubelet's reason and exits, and the driver gets no entry in `CSINode`.

`kube-controller-manager` and `kube-scheduler` never open a driver socket or call a cloud: they write API objects and a sidecar reacts. The kubelet is the one upstream binary that speaks CSI, and only to the `Node` service on its own machine.

The node container runs `privileged: true` with `/var/lib/kubelet` mounted `mountPropagation: Bidirectional`, because the mounts it makes have to appear on the host.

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

- `attachRequired: true` is why steps 6 and 7 of the walk below exist. When `false`, no `VolumeAttachment` is created and the kubelet goes straight to mounting. With no `CSIDriver` object at all, attach is not skipped.
- `nodeAllocatableUpdatePeriodSeconds`: how often the kubelet refreshes the attach limit in `CSINode`. The minimum is 10.
- `fsGroupPolicy`: `ReadWriteOnceWithFSType` (the default), `File` or `None`. It decides whether the kubelet changes the volume's ownership to the pod's `fsGroup`.
- `podInfoOnMount`: when `true`, the kubelet adds five keys to the volume context of `NodePublishVolume`: the pod's name, namespace, UID and service account name, and `csi.storage.k8s.io/ephemeral`.
- `storageCapacity`: when `true`, the scheduler checks `CSIStorageCapacity` objects before it picks a Node.

**`CSINode`** is one object per Node, with the Node's name. The kubelet writes it from the `NodeGetInfo` answer:

```yaml
apiVersion: storage.k8s.io/v1
kind: CSINode
metadata:
  name: ip-10-0-1-7.eu-west-1.compute.internal
spec:
  drivers:
  - name: ebs.csi.aws.com
    nodeID: i-0abc1234def567890     # the cloud's name for this VM
    topologyKeys:
    - kubernetes.io/os
    - topology.ebs.csi.aws.com/zone
    - topology.kubernetes.io/zone
    allocatable:
      count: 25                     # max_volumes_per_node, value illustrative
```

`nodeID` goes to `ControllerPublishVolume`, and `topologyKeys` names the Node labels the provisioner reads. `allocatable.count` is the attach limit the scheduler's `NodeVolumeLimits` plugin enforces. It passes a Node whose `CSINode` does not list the driver, so a pod can land on a new Node before the node plugin registers. `preventPodSchedulingIfMissing: true` in the `CSIDriver` (default `false`) makes the scheduler reject that Node. It needs the `VolumeLimitScaling` feature gate (beta, on by default from v1.37).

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

`provisioner` has to equal the name the driver returns from `GetPluginInfo`. `volumeBindingMode` defaults to `Immediate` and `reclaimPolicy` to `Delete`. `parameters` is the driver's own API.

![Nine numbered steps from claim to mount, each with the actor and what it writes. Four steps send an RPC to the driver: external-provisioner calls CreateVolume, external-attacher calls ControllerPublishVolume, and the kubelet calls NodeStageVolume and then NodePublishVolume.](./images/csi-volume-lifecycle.svg)

*Each step, who takes it, what it writes, and the RPC it sends to the driver.*

1. A user creates a claim that names the class and a pod that mounts it. Under `WaitForFirstConsumer` the PV controller only records an event: `WaitForFirstConsumer`, or `WaitForPodScheduled` once it sees the pod.
2. `kube-scheduler` picks a Node for the pod, and its `VolumeBinding` plugin annotates the claim with `volume.kubernetes.io/selected-node`.
3. The PV controller sees that annotation, sets `volume.kubernetes.io/storage-provisioner` to the driver's name, and records the `ExternalProvisioning` event.
4. `external-provisioner` sees its driver's name on the claim and calls `CreateVolume` with the name `pvc-<claim UID>`, the size, the class's `parameters` and a topology requirement. It then writes a `PersistentVolume` with the same name:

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
6. The attach/detach controller creates a `VolumeAttachment` named `csi-` plus a SHA-256 hash, and waits up to 2 minutes for its status.
7. `external-attacher` reads `nodeID` from the Node's `CSINode`, puts its finalizer on the `VolumeAttachment`, calls `ControllerPublishVolume`, and sets `status.attached: true`. The attach/detach controller then lists the volume in the Node's `status.volumesAttached`.
8. The kubelet waits for the volume to appear there, reads the `VolumeAttachment`, and calls `NodeStageVolume` with a staging path under `plugins/kubernetes.io/csi/<driver>/` in its root directory. The EBS driver formats the device if it has no filesystem and mounts it there.
9. The kubelet calls `NodePublishVolume` with a path under the pod's own directory, the driver bind-mounts the staged filesystem onto it, and the container starts.

Under `Immediate`, provisioning starts before any pod exists and the provisioner picks the preferred zone by a hash of the claim's name. The pod then has to follow the disk.

## Taking it apart

Deletion runs the chain backwards, and a finalizer holds each object until its step is done.

- **Pod deleted.** The kubelet calls `NodeUnpublishVolume`, then `NodeUnstageVolume`.
- **Detach.** The attach/detach controller deletes the `VolumeAttachment`. `external-attacher`'s finalizer holds it until `ControllerUnpublishVolume` succeeds. [Cluster API](/blog/inside-cluster-api-and-kubeadm/) and [Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) both wait for this step before they delete a VM.
- **Claim deleted.** `kubernetes.io/pvc-protection` keeps the claim while a pod uses it. After that the volume's phase becomes `Released`.
- **Volume deleted.** `external-provisioner` acts on a `Released` volume whose `persistentVolumeReclaimPolicy` is `Delete`. It calls `DeleteVolume`, removes its finalizer and the object goes away. With `Retain` it does nothing, and the disk and the `PersistentVolume` both stay.

A `PersistentVolume` stuck in `Terminating` still carries at least one of three finalizers. `kube-controller-manager` owns the first, and each says what has not finished:

```text
kubernetes.io/pv-protection                          # still Bound to a claim
external-attacher/ebs-csi-aws-com                    # a VolumeAttachment names it
external-provisioner.volume.kubernetes.io/finalizer  # DeleteVolume has not succeeded
```

## Topology

A cloud disk lives in one zone and attaches only to VMs in that zone. The zone has to travel from the Node into `CreateVolume` and back onto the volume. This is where a CSI driver depends on the cloud controller manager (CCM).

![How a Node's zone reaches the disk. The cloud controller manager and the kubelet both write topology.kubernetes.io/zone on the Node, and the kubelet lists the driver's keys in CSINode. external-provisioner reads them and calls CreateVolume with a requisite and a preferred list. The driver creates the disk in the first preferred zone, and the PersistentVolume gets a matching node affinity.](./images/csi-zone-topology.svg)

*Two writers label the Node. The provisioner reads the labels the driver listed in `CSINode`.*

The CCM writes `topology.kubernetes.io/zone` when it initializes the Node, which [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers. The kubelet writes the topology segments the driver returns from `NodeGetInfo`. Drivers began with a key of their own: `topology.ebs.csi.aws.com/zone`, `topology.disk.csi.azure.com/zone`, `topology.gke.io/zone`. The EBS driver at `v1.70.0` reports its own key and `topology.kubernetes.io/zone` together, marks its own key deprecated, and returns only the well-known key on the volume.

`external-provisioner` reads the keys from the selected Node's `CSINode` and their values from Node labels, and sends two lists as `accessibility_requirements`. The `requisite` list holds every zone the volume may go in: the class's `allowedTopologies`, or else every zone where the driver has registered on a Node. The `preferred` list holds the same zones with the selected Node's first. Only with `--strict-topology` (default `false`) does the request carry the selected Node's zone alone. The spec tells the driver to try `preferred` in order and to fail the call when nothing in `requisite` works. A driver that takes `requisite[0]` can put the disk in a zone the selected Node is not in.

The zone the driver answers with becomes the volume's `spec.nodeAffinity`. From then on the scheduler places a pod that uses the claim only on a Node whose labels match.

The CCM is involved in three places:

- **Where the node plugin learns its zone.**
  - **EBS.** With the base manifest (`hostNetwork: false`) the node plugin cannot reach IMDSv2 at its default hop limit of 1, the install doc says, so it depends on what the CCM writes. It falls back to the Node object (`--metadata-sources`, default `imds,kubernetes`). There it needs `spec.providerID` and the instance type, region and zone labels, which the same doc says the AWS CCM typically sets.
  - **EBS on a Node the CCM has not initialized.** The DaemonSet tolerates every taint, so its pod can start that early. Without IMDS, the `ebs-plugin` container logs `Retrieving Kubernetes metadata failed` with a reason such as `node providerID empty, cannot parse`, and exits.
  - **OCI.** The node driver reads only the Node. Without a zone label there it fails `NodeGetInfo` with "Failed to get availability domain of node from kube api server."
- **Agreement on the string.** The kubelet refuses a registration whose topology value differs from a label already on the Node, with `detected topology value collision`. It checks only against a label that exists, and the CCM sets its label at initialization whatever is there. So a driver that registers first with a different string succeeds, the CCM overwrites the label, and the collision appears at the next registration, after a driver or kubelet restart.
- **`allowedTopologies`.** The scheduler matches it against Node labels, so a class keyed on the well-known label matches nothing on Nodes no CCM has labeled.

## Resize and snapshots

Both features are one more sidecar calling optional RPCs.

**Resize** needs `allowVolumeExpansion: true` on the class. Raising `spec.resources.requests.storage` on a bound claim makes `external-resizer` record `Resizing` and call `ControllerExpandVolume`, which grows the disk in the cloud. A failure is `VolumeResizeFailed` with the driver's error. When the answer has `node_expansion_required` set, the resizer records `FileSystemResizeRequired` and puts the `FileSystemResizePending` condition on the claim. The kubelet then calls `NodeExpandVolume` and records `FileSystemResizeSuccessful` or `FileSystemResizeFailed`. The kubelet acts only on a Node where a pod uses the volume, so a claim no pod uses keeps the condition. Without node expansion the resizer finishes alone, with `VolumeResizeSuccessful`.

**Snapshots** are not in the core API. The `external-snapshotter` repo ships the `VolumeSnapshotClass`, `VolumeSnapshot` and `VolumeSnapshotContent` CRDs in `snapshot.storage.k8s.io` and a `snapshot-controller`. Both are installed once per cluster, and the README asks distributors to bundle them. `snapshot-controller` watches `VolumeSnapshot` and `VolumeSnapshotContent`, and the sidecar watches only the content objects.

## Credentials

Only the controller changes anything in the cloud, so only it needs a cloud identity. The EBS docs say "Only the controller (`ebs-csi-controller-sa`) needs AWS credentials" and list EKS Pod Identity, IAM roles for service accounts and a `Secret` as ways to supply them. The node DaemonSet needs no cloud credentials, only the identity of its own VM. [Running it](/blog/inside-the-cloud-controller-manager/#running-it) lists where each cloud's CCM gets its identity.

## What a cloud has to write

A neocloud writes the three services against its own disk API and reuses everything grey in the first diagram.

- **The smallest useful driver.** `Identity`, the two required controller calls, the create and delete pair, the controller publish pair, `NodeGetCapabilities`, the node stage and publish pairs, and `NodeGetInfo`. That last call returns a node ID the controller can map to a VM, a zone segment and `max_volumes_per_node`. A value of 0 means no limit: the kubelet writes no `allocatable` and the scheduler does not count.
- **One zone string.** Report the zone under `topology.kubernetes.io/zone` with the value the CCM writes. A key of the driver's own has to sit under the driver's domain, as `topology.ebs.csi.aws.com/zone` does. The kubelet writes the labels, and the `NodeRestriction` admission plugin rejects a `kubernetes.io` or `k8s.io` key that is not on the kubelet's own list.
- **Deadlines.** Each caller gives an RPC a time limit: 2 minutes in the kubelet, `--timeout` in each sidecar. The EBS manifest raises three of the defaults:
  - `external-provisioner`: 10s, raised to 60s.
  - `external-resizer`: 10s, raised to 60s. The 10s is `--resize-timeout`. An explicit `--timeout` overrides it.
  - `external-attacher`: 15s, raised to 6m.
  - `external-snapshotter`: 1m, unchanged.
- **Retries.** When the limit passes, the sidecar sends the same request again, backing off from `--retry-interval-start` (1s) to `--retry-interval-max` (5m by default, 30m in the EBS manifest for all but the attacher).
- **`CreateVolume` by gRPC code.** What `external-provisioner` does next depends on the code the driver returns:
  - `DeadlineExceeded`, `Unavailable`, `Aborted` or `Canceled`: the operation may still be running, so the same request comes again with the same `name`. The second call has to return the volume the first one started.
  - `ResourceExhausted`, for a topology-aware driver and a claim with a selected Node: the provisioner removes `volume.kubernetes.io/selected-node` and the scheduler picks again. This is the code for a zone that is out of capacity.
  - `InvalidArgument`: retries are slowed down, and the `ProvisioningFailed` event starts "Volume provisioning failed with infeasible error. Retries will be delayed."
  - Any other code: this attempt is over, and the provisioner retries with backoff.
- **Attach and detach.** `external-attacher` handles every failed `ControllerPublishVolume` the same way: it writes `status.attachError`, keeps its finalizer and retries with backoff. When a `VolumeAttachment` that carries the finalizer is deleted, it calls `ControllerUnpublishVolume` whether or not the attach finished. That call has to succeed for a volume that never attached and for a VM that is gone. The spec says the plugin "MUST reply `0 OK`" when the volume is not attached to that node.
- **The manifests.** A Deployment, a DaemonSet, the `CSIDriver` object and RBAC for each sidecar.

In [`sigs.yaml`](https://github.com/kubernetes/community/blob/master/sigs.yaml), every sidecar in this post is under SIG Storage's `kubernetes-csi` subproject, and the kubelet's CSI client in `pkg/volume` is under its `volumes` subproject. `aws-ebs-csi-driver`, `azuredisk-csi-driver` and `gcp-compute-persistent-disk-csi-driver` are under SIG Cloud Provider's `provider-aws`, `provider-azure` and `provider-gcp` subprojects. OCI's driver is not listed: it is built from `oracle/oci-cloud-controller-manager`, the same repo as OCI's CCM.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# The events on a Pending claim
kubectl describe pvc <claim>

# Whether the driver is registered on the Node, with which keys and what limit
kubectl get csinode <node> -o yaml

# What the driver said about the attach
kubectl get volumeattachment <name> -o jsonpath='{.status.attachError.message}'

# What the attach/detach controller has told the kubelet is attached
kubectl get node <node> -o jsonpath='{.status.volumesAttached}'

# Which of the two controller pods holds each sidecar's lease (the HOLDER column)
kubectl -n kube-system get lease

# That pod's sidecar log (csi-provisioner, csi-attacher, csi-resizer, csi-snapshotter)
kubectl -n kube-system logs <holder pod> -c csi-attacher
```

- **Check first: the node plugin is not registered.** `kubectl get csinode <node>` has no entry for the driver. Either `node-driver-registrar` is in `CrashLoopBackOff` and its log has the kubelet's reason, or the driver's node container never came up (see the EBS metadata failure under [Topology](#topology)).
- **Step 1: claim `Pending`, `WaitForFirstConsumer`.** Not a failure: no pod uses the claim yet. With `WaitForPodScheduled`, read the pod's `FailedScheduling` event.
- **Step 3: claim `Pending`, only `ExternalProvisioning` events.** Nothing answers to that provisioner name. The driver is not installed, its controller pod is not running, or `provisioner` in the class differs from the driver's name. A working provisioner adds a `Provisioning` event.
- **Step 4: claim `Pending`, `ProvisioningFailed`.** The message is the driver's error, which is where a missing cloud permission shows. `no topology key found for node` comes from the provisioner: the selected Node's `CSINode` lists no keys for this driver.
- **Step 5: pod `Pending`, a volume reason in `FailedScheduling`.** The first message below means the disk's zone has no Node the pod fits on. The second means the candidates are at `allocatable.count`.

  ```text
  node(s) didn't match PersistentVolume's node affinity
  node(s) exceed max volume count
  ```

- **Steps 6 and 7: pod `ContainerCreating`, `FailedAttachVolume`.** The event has one of two shapes (the second is one line in the source):

  ```text
  AttachVolume.Attach failed for volume "pvc-…" : <error>

  Waiting for detach for volume "pvc-…" Volume is already exclusively attached
  to one node, waiting on detach before it can be attached to another node
  ```

  In the first shape the `VolumeAttachment` exists and `<error>` says who failed. "timed out waiting for external-attacher of ebs.csi.aws.com CSI driver" means nobody acted on the object within 2 minutes. It has no `status.attachError` and no `external-attacher/` finalizer, so look for the attacher's leader. Any other text is `status.attachError.message`: `does not contain driver ebs.csi.aws.com` when the node plugin is not registered on that Node, otherwise the driver's gRPC error. The second shape comes from the attach/detach controller before it creates anything: it still counts the volume as attached to another Node, which the next section covers.
- **Step 7 at the attach limit: pod `Failed`, reason `VolumeAttachmentLimitExceeded`.** The EBS driver answers `ResourceExhausted` with "Attachment limit exceeded", and `external-attacher` records the code in `status.attachError.errorCode`. When the `CSIDriver` sets `nodeAllocatableUpdatePeriodSeconds`, the kubelet in `v1.38.0` waits 2m3s, calls `NodeGetInfo` again, rewrites `allocatable.count` and rejects the pod.
- **Steps 8 and 9: pod `ContainerCreating`, `FailedMount`.** `MountVolume.MountDevice failed` is `NodeStageVolume` and `MountVolume.SetUp failed` is `NodePublishVolume`. The kubelet's log and the driver's node container on that Node have the rest. "not found in the list of registered CSI drivers" means the kubelet has no socket for the driver.

### A volume still attached to a dead Node

The symptom is a replacement pod with the `Waiting for detach` event while the old Node's VM is gone. The attach/detach controller detaches only when two things hold.

**No pod on that Node needs the volume.** A pod stops counting when it is gone from the API or its phase is `Failed` or `Succeeded`. So does a pod with a deletion timestamp and no running container. A pod that was running when its Node died and is now stuck `Terminating` meets none of those, and no timeout changes that. While a pod still counts, the replacement pod's event ends `Volume is already used by pod(s) <names>`.

**The Node no longer lists the volume in `status.volumesInUse`.** The kubelet writes that field, and a dead kubelet never clears it. Three things waive this check:

- **Six minutes on a Node that is not `Ready`.** The constant is `ReconcilerMaxWaitForUnmountDuration`, and the controller logs "maxWaitForUnmountDuration expired, force detaching". `--disable-force-detach-on-timeout` (default `false`) turns this one off.
- **The `node.kubernetes.io/out-of-service` taint.** No wait.
- **Deletion of the Node object.** In `v1.38.0` the controller clears the mounted state at once. Deleting the Node of a dead VM is the job of `cloud-node-lifecycle-controller` in [the CCM](/blog/inside-the-cloud-controller-manager/).

`kube-controller-manager` counts the first two in one metric, by `reason`:

```text
attach_detach_controller_attachdetach_controller_forced_detaches{reason="timeout"}
attach_detach_controller_attachdetach_controller_forced_detaches{reason="out-of-service"}
```

Deleting the Node also settles the first check:

1. The pod garbage collector in `kube-controller-manager` waits 40 seconds for the Node's name to come back, then force-deletes the pods bound to it with the condition `DisruptionTarget`, reason `DeletionByPodGC`.
2. With the pods gone, the attach/detach controller deletes the `VolumeAttachment`.
3. `CSINode` was garbage-collected with the Node that owned it, so `external-attacher` cannot read `nodeID` there. It falls back to the annotation `csi.alpha.kubernetes.io/node-id`, which it put on the `VolumeAttachment` before the attach, and calls `ControllerUnpublishVolume` with that. Until the driver answers OK for a VM that no longer exists, the object stays, with `status.detachError` set.

## Where each reader goes next

Each reader meets the driver at a different point: installing it, writing it or supporting it.

- **Platform teams.** Install the driver after the CCM unless its node plugin can reach instance metadata. With the EBS base manifest it cannot, and OCI's node driver reads only the Node. The zone labels and `spec.providerID` have to be on the Node first. Its images are pulled like any others, so on a private registry read [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/) next.
- **Neoclouds.** Write `NodeGetInfo` and `CreateVolume` against the zone string the CCM uses, return the gRPC codes the sidecars act on, and reuse the sidecars unchanged. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers what each autoscaler knows about volumes.
- **Hyperscaler engineers.** Start from the event reason, find its step under [When it does not work](#when-it-does-not-work), and read the log of the sidecar that owns it. The labels and the Node deletion the driver depends on are in [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).

The names in this post were checked against the CSI spec `v1.14.0`, Kubernetes `v1.38.0`, `k8s.io/cloud-provider` `v0.38.0`, `external-provisioner` `v6.4.1` with `sig-storage-lib-external-provisioner` `v13.1.0`, `external-attacher` `v4.13.1`, `external-resizer` `v2.3.1`, `external-snapshotter` `v8.7.1`, `node-driver-registrar` `v2.18.1`, `livenessprobe` `v2.20.1`, `aws-ebs-csi-driver` `v1.70.0`, `azuredisk-csi-driver` `v1.36.4`, `gcp-compute-persistent-disk-csi-driver` `v1.30.1`, `oci-cloud-controller-manager` `v1.36.0`, Cluster API `v1.15.1` and Karpenter `v1.16.0` on 2026-12-26. Nothing here was run on a live cluster for this post. If a driver behaves differently from what is described, I'd like to hear about it in `#sig-storage` on Kubernetes Slack.
