---
title: "Inside Cluster API and kubeadm"
description: "How kubeadm turns a VM into a Node and how Cluster API creates the VMs: the init and join phases, bootstrap tokens, the kubelet flags that face the cloud, Cluster API's objects and provider contracts, how a Machine is matched to its Node, and what to check when a Machine never reaches Running."
pubDate: 2026-12-24T11:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 1
---

A cluster built with Cluster API and no cloud controller manager (CCM) fails in a way that looks like a Cluster API bug. The VMs are in the cloud console, and `kubectl get nodes` in the new cluster lists them. In the management cluster, the one that runs Cluster API, every Machine sits at `Provisioned` and none reaches `Running`. A control plane that asked for three replicas stays at one. Cluster API finds a Machine's Node by comparing `spec.providerID` on the two objects, and nothing has written that field on the Nodes.

Remove Cluster API and `kubeadm` as well and the failure is plainer. There are VMs and no Nodes, because nothing started a kubelet on them with credentials for the cluster.

`kubeadm` turns a VM into a Node. Cluster API creates the VMs and runs `kubeadm` on them. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) sets both beside the other components a cloud has to supply. This post follows one VM from creation to a matched Node, for three readers:

- **Platform teams** creating clusters on more than one cloud with the same tooling.
- **Neoclouds** writing a Cluster API infrastructure provider for their own cloud.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who want to see how upstream creates a Node and what it expects from the cloud's other components.

Everything below was read from Kubernetes `v1.38.0` (`kubeadm`, the kubelet and `kube-apiserver`), Cluster API `v1.15.1` and `k8s.io/cloud-provider` `v0.38.0`.

## Two tools, one job

The job has two halves. Something creates a VM, and something turns that VM into a Node. `kubeadm` does the second half only, and its [reference page](https://kubernetes.io/docs/reference/setup-tools/kubeadm/) says so: "By design, it cares only about bootstrapping, not about provisioning machines."

Three things `kubeadm` leaves out matter on a cloud:

- **VMs.** It runs on a host that already exists, with a container runtime and a kubelet installed.
- **A pod network.** The `addon` phase installs CoreDNS and `kube-proxy` and no CNI plugin. The Node stays `NotReady` until one is installed, which is the subject of [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/).
- **Anything cloud-specific.** The same page puts "cloud-specific addons" out of scope, so there is no CCM and no CSI driver.

The host boots from a node image built ahead of time, and [`image-builder`](https://github.com/kubernetes-sigs/image-builder), a SIG Cluster Lifecycle subproject, builds one with Packer and Ansible.

Cluster API does the first half and drives the second. It is a set of CRDs and controllers that run in one cluster and create others. It creates VMs through a per-cloud infrastructure provider and hands each VM a script that runs `kubeadm`. Cluster API itself installs no CNI plugin and no CCM either. The [quick start](https://cluster-api.sigs.k8s.io/user/quick-start) makes each a separate step.

## What `kubeadm init` does

`kubeadm init` runs on the first control plane node as an ordered list of phases. Each can be run alone with `kubeadm init phase <name>`. In `v1.38.0` the list is:

```text
preflight          certs               kubeconfig
etcd               control-plane       kubelet-start
wait-control-plane upload-config       upload-certs
mark-control-plane bootstrap-token     kubelet-finalize
addon              show-join-command
```

Four of them leave something the rest of the cluster depends on:

- **`certs`** creates the cluster CA. Every join verifies the control plane against it.
- **`upload-config`** stores the cluster's configuration in two ConfigMaps in `kube-system`, `kubeadm-config` and `kubelet-config`. Every later `kubeadm join` reads them.
- **`mark-control-plane`** adds a `NoSchedule` taint keyed `node-role.kubernetes.io/control-plane` and two labels, each with an empty value: that same key and the one below. The second label keeps control plane Nodes out of Service load balancers, as [Inside the service load balancer controller](/blog/inside-the-service-load-balancer-controller/) explains.

  ```text
  node.kubernetes.io/exclude-from-external-load-balancers
  ```

- **`bootstrap-token`** creates a token, the `cluster-info` ConfigMap in `kube-public`, and the RBAC rules that let a token holder request a kubelet certificate.

A bootstrap token is a Secret named `bootstrap-token-<id>` in `kube-system`, of type `bootstrap.kubernetes.io/token`. The one `kubeadm init` creates is valid for 24 hours by default.

## What `kubeadm join` does

`kubeadm join` has to build trust in two directions with one short secret. The new node has to trust the control plane, which is discovery. The control plane has to trust the new node, which is the kubelet's TLS bootstrap.

![Sequence diagram of kubeadm join on a worker, in eight numbered steps. In the preflight phase kubeadm reads the cluster-info ConfigMap from kube-public without verifying TLS, checks its JWS signature with the bootstrap token, pins the CA with caCertHashes, then reads cluster-info again over verified TLS and reads kubeadm-config and kubelet-config. In the kubelet-start phase it writes bootstrap-kubelet.conf, config.yaml and kubeadm-flags.env and starts the kubelet. In the kubelet-wait-bootstrap phase the kubelet sends a CertificateSigningRequest using the token, receives a client certificate once the kube-controller-manager approves the request, and creates the Node. kubeadm waits for kubelet.conf, then deletes bootstrap-kubelet.conf.](./images/kubeadm-join-sequence.svg)

*A worker joining with a bootstrap token. A control plane join adds five phases around these: `control-plane-prepare` and `check-etcd` before the kubelet starts, `etcd-join` after it, and `control-plane-join` and `wait-control-plane` at the end.*

1. `kubeadm` fetches `cluster-info` from `kube-public` with no credentials and without verifying the server's certificate.
2. The ConfigMap carries a JWS signature made with the token. `kubeadm` checks it, then compares the CA inside against `caCertHashes`, a list of `sha256:` hashes of the CA's public key.
3. It fetches `cluster-info` a second time over TLS verified with that CA, and fails if the two copies differ. Then, signed in as the token, it reads `kubeadm-config` and `kubelet-config`.
4. It writes `/etc/kubernetes/bootstrap-kubelet.conf` (a kubeconfig holding the token), then `config.yaml` (the content of `kubelet-config`) and `kubeadm-flags.env` under `/var/lib/kubelet`, and starts the kubelet.
5. The kubelet sends a `CertificateSigningRequest`. The token puts it in this group, and the RBAC rules from `bootstrap-token` let the `kube-controller-manager` approve requests from it automatically:

   ```text
   system:bootstrappers:kubeadm:default-node-token
   ```

6. The kubelet stores the signed certificate and writes `/etc/kubernetes/kubelet.conf` pointing at it.
7. The kubelet creates its Node, with the taints from its flags.
8. `kubeadm` waits for the kubelet's health endpoint (four minutes by default), then for `kubelet.conf` (five minutes). It deletes `bootstrap-kubelet.conf` on the way out whether or not the wait succeeded.

An empty `caCertHashes` needs `unsafeSkipCAVerification: true`, and then anyone who holds the token can impersonate the control plane.

## The kubelet flags that face the cloud

`kubeadm` passes every cloud-facing kubelet setting as a command-line flag, through one field. `nodeRegistration.kubeletExtraArgs` exists in both `InitConfiguration` and `JoinConfiguration`. In `v1beta4`, the only config version `kubeadm init` and `kubeadm join` accept in `v1.38.0`, it is a list of name and value pairs:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: JoinConfiguration
discovery:                   # join steps 1 to 3
  bootstrapToken:
    apiServerEndpoint: <control plane endpoint>:6443
    token: <id>.<secret>
    caCertHashes:
    - sha256:<hash of the CA public key>
nodeRegistration:
  kubeletExtraArgs:
  - name: cloud-provider
    value: external
  - name: provider-id
    value: <provider>://<instance id>
  - name: image-credential-provider-bin-dir
    value: <directory holding the plugin binary>
  - name: image-credential-provider-config
    value: <path to the CredentialProviderConfig file>
```

`kubeadm` writes the extra arguments to `/var/lib/kubelet/kubeadm-flags.env` as one variable, `KUBELET_KUBEADM_ARGS`. A systemd drop-in, `10-kubeadm.conf`, passes that variable to the kubelet. The `kubeadm` package installs it and the `kubeadm` command [never touches it](https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/kubelet-integration/), so a node image built without the package needs an equivalent unit.

Each flag hands work to another component:

- **`--cloud-provider=external`** makes the kubelet register its Node with the taint below and leave the cloud details to the CCM. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers what happens next.

  ```text
  node.cloudprovider.kubernetes.io/uninitialized
  ```

- **`--provider-id`** puts the VM's ID in `spec.providerID` at registration. The CCM then starts from an ID instead of searching by Node name, and Cluster API can match the Machine before the CCM has run.
- **`--image-credential-provider-bin-dir` and `--image-credential-provider-config`** point the kubelet at the plugin that fetches registry credentials. [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/) covers the plugin and its config file.

`--cloud-provider` and the two credential provider flags exist only as flags. `--provider-id` also exists as `providerID` in `KubeletConfiguration`, but its value differs per node, so the shared `kubelet-config` ConfigMap cannot carry it. All four are set per node, at bootstrap or not at all.

## Cluster API's objects

Cluster API keeps every cluster it creates as objects in a management cluster, and one controller reconciles each kind. The cluster being created is the workload cluster.

![Diagram of the Cluster API objects behind one worker Node. In the management cluster a Cluster refers to a KubeadmControlPlane through controlPlaneRef and to a FooCluster through infrastructureRef. A MachineDeployment creates a MachineSet, which creates a Machine. The KubeadmControlPlane creates the control plane Machines. The Machine refers to a KubeadmConfig through bootstrap.configRef and to a FooMachine through infrastructureRef. The KubeadmConfig creates a Secret holding the bootstrap data. The FooMachine controller reads the Secret that the Machine names in spec.bootstrap.dataSecretName and creates the VM in the cloud with it as user data. The VM runs kubeadm join and becomes a Node in the workload cluster, whose spec.providerID comes from the kubelet or the CCM. The Machine refers to that Node through status.nodeRef, matched by spec.providerID.](./images/capi-object-chain.svg)

*`Foo` stands for the cloud: `AWSCluster` and `AWSMachine`, `GCPCluster` and `GCPMachine`.*

The objects come from four sets of controllers:

- **Core** owns `Cluster`, `MachineDeployment`, `MachineSet`, `Machine` and `MachineHealthCheck`, in the group `cluster.x-k8s.io`.
- **A bootstrap provider** turns a Machine into a script. The `kubeadm` one owns `KubeadmConfig` and writes cloud-init. (Ignition is an alpha option behind the `KubeadmBootstrapFormatIgnition` feature gate.)
- **A control plane provider** runs the control plane. `KubeadmControlPlane` creates the control plane Machines one at a time and manages their etcd members.
- **An infrastructure provider** owns everything that calls the cloud: one object for the cluster's shared infrastructure and one per VM.

In `v1.15.1` every CRD named above serves two versions. `v1beta2` is the storage version, and `v1beta1` is still served and marked deprecated. References changed shape between them. A `v1beta2` reference is `apiGroup`, `kind` and `name`, with no version:

```yaml
apiVersion: cluster.x-k8s.io/v1beta2
kind: Machine
spec:
  bootstrap:
    configRef:
      apiGroup: bootstrap.cluster.x-k8s.io
      kind: KubeadmConfig
      name: my-cluster-md-0-x7k2p
  infrastructureRef:
    apiGroup: infrastructure.cluster.x-k8s.io
    kind: FooMachine
    name: my-cluster-md-0-x7k2p
```

## What a cloud has to write

A neocloud writes one infrastructure provider and reuses core, the bootstrap provider and `KubeadmControlPlane` as they are. Core never imports the infrastructure provider's types. It reads a few agreed fields from whatever object a reference points at, and those fields are the contract. The [`InfraMachine` contract](https://cluster-api.sigs.k8s.io/developer/providers/contracts/infra-machine) at contract version `v1beta2` has these rules for the `FooMachine` object:

- **`spec.providerID`**, mandatory. Per the contract it "must match the provider ID as seen on the node object corresponding to this machine".
- **`status.initialization.provisioned`**, mandatory. The provider sets it to `true` once the VM exists.
- **`status.addresses`**, optional. Core copies it to the Machine.
- **`status.failureDomain`**, optional. The provider has to place the VM in the Machine's `spec.failureDomain` and can report where it landed.
- **`status.conditions`**, optional. A `Ready` condition is mirrored to the Machine as `InfrastructureReady`.

The `FooCluster` object has its own contract: `spec.controlPlaneEndpoint` when the provider supplies the endpoint of `kube-apiserver`, `status.failureDomains`, and the same `status.initialization.provisioned`. Each `FooMachine` kind also needs a template kind (`FooMachineTemplate`), which a `MachineSet` clones for every Machine.

The contract's reconciliation workflow gives the provider's controller three steps, and core takes the fourth:

1. The controller exits early until its object has a Machine owner, the Cluster's infrastructure is ready and the Machine's `spec.bootstrap.dataSecretName` is set.
2. It reads that Secret, which has two keys: `value` holds the payload and `format` says `cloud-config` or `ignition`.
3. It creates the VM, sets `spec.providerID` and reports `provisioned`.
4. Core checks `status.initialization.provisioned` first and looks at `spec.providerID` only once that is `true`. When both are set, it copies the ID, the addresses and the failure domain to the Machine in one pass.

A provider that reports `provisioned: true` before it knows the VM's ID leaves the Machine at `Provisioning`.

A reference carries no version, so core finds the version to read from a label on the provider's CRD. The key is `cluster.x-k8s.io/<contract version>`. The value lists the CRD versions that implement that contract, joined with underscores. The AWS CRDs at `v2.13.1` carry `cluster.x-k8s.io/v1beta1` with the value `v1beta1_v1beta2`.

Core `v1.15.1` looks for a `v1beta2` label first, falls back to `v1beta1`, and reads the object at the highest version listed. With no matching label, the reconcile fails with an error that starts "cannot find any versions matching contract versions".

The `v1beta1` contract used `status.ready` in place of `status.initialization.provisioned`. Core `v1.15.1` still reads it, and the contract page says compatibility "will be removed tentatively in April 2027". The latest releases I checked all declare contract `v1beta1` in their `metadata.yaml`:

- [`cluster-api-provider-aws`](https://github.com/kubernetes-sigs/cluster-api-provider-aws) `v2.13.1`
- [`cluster-api-provider-azure`](https://github.com/kubernetes-sigs/cluster-api-provider-azure) `v1.29.0`
- [`cluster-api-provider-gcp`](https://github.com/kubernetes-sigs/cluster-api-provider-gcp) `v1.14.0`
- [`cluster-api-provider-oci`](https://github.com/oracle/cluster-api-provider-oci) `v0.26.1`

A team running one of them is on the compatibility path and should watch for that provider's `v1beta2` release. A team writing a new one should not copy `status.ready`, `status.failureReason` or `status.failureMessage` from an existing provider. Core copies the last two to the Machine's `status.deprecated.v1beta1` and nothing acts on them.

## One Machine from creation to Node

Bringing up one worker takes seven steps, and the Machine's `status.phase` shows how far it got. Core derives the phase from fields: `Provisioning` once the bootstrap Secret exists, `Provisioned` once the Machine has a `spec.providerID`, `Running` once it has a `status.nodeRef`.

![Seven steps with the Machine phase after each. One: the MachineSet controller clones the templates and creates a Machine, a KubeadmConfig and a FooMachine, phase Pending. Two: the bootstrap provider creates a bootstrap token, renders cloud-init into a Secret and sets status.initialization.dataSecretCreated, phase Provisioning. Three: the infrastructure provider creates the VM with the Secret as user data and sets spec.providerID and status.initialization.provisioned, phase Provisioned. Four: cloud-init runs kubeadm join and the kubelet registers a Node with two uninitialized taints. Five: the cloud controller manager writes spec.providerID on the Node if the kubelet has not, adds zone labels and removes its taint. The phase stays Provisioned through steps three to five. Six: the Machine controller finds the Node with the same spec.providerID, sets status.nodeRef and removes the Cluster API taint, phase Running. Seven: the CNI plugin makes the Node Ready and the Machine's NodeReady and Ready conditions turn True.](./images/capi-machine-bringup.svg)

*Green steps are Cluster API, blue steps are per-cloud code. The phase column shows where a Machine waits.*

**The bootstrap Secret.** The `kubeadm` bootstrap provider creates a bootstrap token in the workload cluster, valid for 15 minutes by default (`--bootstrap-token-ttl`). It computes `caCertHashes` from the cluster CA and takes the endpoint from the Cluster. It renders a `v1beta4` `JoinConfiguration` into cloud-init and stores it in a Secret. The script writes the config to a file and runs one command, shown here on two lines:

```text
kubeadm join --config /run/kubeadm/kubeadm-join-config.yaml
  && echo success > /run/cluster-api/bootstrap-success.complete
```

The token outlives its TTL. The bootstrap provider looks again every third of the TTL (five minutes by default) and, while the Machine has no `nodeRef`, moves the expiry out to one full TTL. For a Machine that is never matched, the join token in its user data never expires.

**The VM.** The infrastructure provider gets the bootstrap Secret's content to the VM as user data. The content holds a valid join token. For a control plane Machine it also holds the cluster CA, etcd CA, front-proxy CA and service account private keys, which the bootstrap provider writes into cloud-init as files under `/etc/kubernetes/pki`. User data is readable from inside the VM, so `cluster-api-provider-aws` stores it in AWS Secrets Manager by default. Its user data is a script that downloads the content and deletes it (`resolveUserData` in `awsmachine_controller.go`). A new provider needs an equivalent.

**The match.** Core copies `spec.providerID` from the infrastructure object to the Machine on every reconcile. Then `getNode` in `machine_controller_noderef.go` lists the workload cluster's Nodes through an index on `spec.providerID` and takes the one with the same string.

It is an exact comparison of two strings that come from two codebases. The Node's string is [written once](/blog/upstream-kubernetes-on-a-cloud/#one-field-joins-the-components): by the kubelet if it was started with `--provider-id`, otherwise by the CCM's `cloud-node-controller` while the field is empty. `kube-apiserver` then rejects every change with "field cannot be modified once set".

A format mismatch cannot be patched on a live Node. The fix goes into the infrastructure provider, the CCM or the kubelet flag, and each affected Node has to be deleted and registered again, or its Machine replaced.

**The provider templates.** Each infrastructure provider's default cluster template picks one of the two writers:

- **OCI** (`v0.26.1`) uses the kubelet. Its `kubeletExtraArgs` carry `provider-id: oci://{{ ds["id"] }}`.
- **AWS, Azure and GCP** (`v2.13.1`, `v1.29.0`, `v1.14.0`) set only `cloud-provider: external` and leave the ID to the CCM. `cluster-api-provider-aws` builds `aws:///<zone>/<instance-id>` for the Machine, which is the format the AWS CCM writes on the Node.

Without an ID the CCM has to find the VM by the Node's name, so those three templates pin the name. The AWS one sets `nodeRegistration.name` to `'{{ ds.meta_data.local_hostname }}'`.

The `{{ }}` values are cloud-init Jinja, filled in from instance metadata. Every cloud-init payload Cluster API renders for `kubeadm` starts with the header `## template: jinja`. (All four templates use the `v1beta1` `KubeadmConfig`, where the arguments are a map.)

The AWS and GCP templates also deliver the CCM. Each carries a `ClusterResourceSet`, a Cluster API kind that selects Clusters by label (`ccm: external` in the AWS template). It applies a ConfigMap of CCM manifests to the new cluster, once by default (`strategy: ApplyOnce`). The Azure and OCI templates hold no CCM, so installing it is a separate step there.

**Two taints.** A worker's Node starts with the CCM's taint and with `node.cluster.x-k8s.io/uninitialized`, which the bootstrap provider adds to the join configuration. The Machine controller removes the second one once it has matched the Node and synced its labels. [The overview](/blog/upstream-kubernetes-on-a-cloud/) lists every start-up taint side by side.

**Why workers join anyway.** `KubeadmControlPlane` marks the control plane initialized when the `kubeadm-config` ConfigMap exists in the workload cluster, not when the first Machine has a `nodeRef`. The bootstrap provider releases worker join data on that signal, so in a cluster with no CCM the workers still join while every Machine stays at `Provisioned`.

## Health checks and rollouts

By default a Machine is replaced, not repaired, and both health checking and upgrades rest on that. (`v1.15.1` has an alpha `InPlaceUpdates` feature gate, off by default.)

A `MachineHealthCheck` selects Machines by label and says what unhealthy means. This one shortens the Cluster API book's example:

```yaml
apiVersion: cluster.x-k8s.io/v1beta2
kind: MachineHealthCheck
spec:
  clusterName: my-cluster
  selector:
    matchLabels:
      cluster.x-k8s.io/deployment-name: my-cluster-md-0
  checks:
    nodeStartupTimeoutSeconds: 600
    unhealthyNodeConditions:
    - type: Ready
      status: Unknown
      timeoutSeconds: 300
    - type: Ready
      status: "False"
      timeoutSeconds: 300
  remediation:
    triggerIf:
      unhealthyLessThanOrEqualTo: 40%
```

`nodeStartupTimeoutSeconds` covers a Machine that never gets a Node. Its default is 600 and `0` turns it off. An unhealthy Machine gets `HealthCheckSucceeded=False`, and its `MachineSet` or `KubeadmControlPlane` deletes it and creates another. `triggerIf` stops remediation when more than that share of the selected Machines is unhealthy at once. Without `triggerIf` there is no cap.

A change to a `MachineDeployment`'s template creates a new `MachineSet`, and the controller moves replicas across. With the defaults, `maxSurge: 1` and `maxUnavailable: 0`, one new Machine has to be available before one old Machine goes. A Kubernetes upgrade is the same rollout with a new `spec.template.spec.version`. `KubeadmControlPlane` does it for control plane Machines from its own `spec.version`, also with `maxSurge: 1`.

Deciding the replica count is outside Cluster API, and is the subject of [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/).

## Deleting a Machine

A Machine is deleted in a fixed order, and one that never matched a Node skips most of it. The order is: drain the Node, wait for its volumes to detach (the mechanism is in [Inside a CSI driver](/blog/inside-a-csi-driver/)), delete the infrastructure object, delete the bootstrap config, delete the Node object. Core deletes the Node object itself, after the VM is gone, and does not wait for the CCM's `cloud-node-lifecycle-controller` to do it.

The first two steps have no time limit: `nodeDrainTimeoutSeconds` and `nodeVolumeDetachTimeoutSeconds` under the Machine's `spec.deletion` default to 0.

The drain, the volume wait and the Node deletion all sit behind one check, `isDeleteNodeAllowed`. It tries the provider ID lookup once more and, if the Machine still has no `nodeRef`, skips all three. An unmatched Machine is deleted with no cordon and no drain, and its Node object stays in the workload cluster. If the cause was a provider ID mismatch, that Node was a working node and may have been running pods. With a CCM running, the node lifecycle controller deletes a Node that is not `Ready` once the cloud no longer has its VM. With no CCM nothing does.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

Start in the management cluster. The phase says which object to read next.

```bash
# Phase, provider ID and Node name per Machine
kubectl get machines -o wide

# The tree of objects with their conditions
clusterctl describe cluster my-cluster --show-conditions all
```

- **`Pending`.** No bootstrap Secret yet. The `KubeadmConfig` has `DataSecretAvailable=False` with a message such as "Waiting for Cluster control plane to be initialized". Workers wait for the first control plane Machine.
- **`Provisioning`.** The infrastructure provider has not reported the VM, or has reported it without an ID. Core logs "Waiting for infrastructure provider to set" with the field name. The cause is in the conditions on the `FooMachine` and in that provider's log: quota, a bad image, missing permissions.
- **`Provisioned`.** The VM exists and core has found no Node for it. `NodeReady` and `NodeHealthy` on the Machine are `Unknown` with reason `InspectionFailed` and this message:

  ```text
  Waiting for a Node with spec.providerID <id> to exist
  ```

  Until the Cluster's control plane is initialized, the two conditions read "Waiting for Cluster control plane to be initialized" instead. On the first control plane Machine that means `kubeadm init` has not finished or has failed.

- **`Running` with `NodeReady=False`.** The condition has reason `NodeNotReady` and repeats the Node's own message. "container runtime network not ready" means the container runtime has no usable CNI config: no CNI plugin is installed yet, or a config file does not parse.

A Machine stuck at `Provisioned` has one of four causes, and the workload cluster tells them apart.

```bash
# Workload cluster: provider ID and taints per Node
kubectl get nodes -o custom-columns=\
'NAME:.metadata.name,ID:.spec.providerID,TAINTS:.spec.taints[*].key'

# On the VM: what cloud-init and kubeadm printed
less /var/log/cloud-init-output.log

# On the VM: the kubelet's own log
journalctl -u kubelet
```

1. **No Node for that VM.** `kubeadm join` failed. On the VM the marker file from the bootstrap script is missing and `cloud-init-output.log` has the error. "could not find a JWS signature in the cluster-info ConfigMap for token ID" means the token expired or was deleted: `cluster-info` has no `jws-kubeconfig-<token id>` key for it. "failed to request the cluster-info ConfigMap" means the endpoint was unreachable: a load balancer or firewall problem.
2. **A Node with an empty ID.** No CCM has initialized it and the kubelet has no `--provider-id`. The Node still carries the CCM's taint, and without `--node-ip` its `status.addresses` holds a `Hostname` entry and no `InternalIP`.
3. **A Node with a different ID.** The infrastructure provider and the CCM, or the kubelet flag, disagree on the format. Fix the source and replace the Machine.
4. **Two Nodes with the same ID.** The lookup fails, and the Machine's Node conditions carry reason `InternalError` with the message "Please check controller logs for errors". The core controller's log has the error, "unexpectedly found more than one Node matching the providerID". The Machine gets a Warning event with reason "Failed to retrieve Node by ProviderID".

Two things follow from a Machine that stays unmatched.

- **The control plane stays at one replica.** `KubeadmControlPlane` will not add a second Machine until the first is matched. Its `ScalingUp` condition carries a generic line, "Waiting for control plane components to become healthy". The cause is in a Warning event on the `KubeadmControlPlane` with reason `ControlPlaneUnhealthy`. It names the Machine and says it "does not have a corresponding Node yet (Machine.status.nodeRef not set)".
- **Machines are created and deleted every ten minutes.** A `MachineHealthCheck` is remediating them. The condition is `HealthCheckSucceeded=False` with reason `NodeStartupTimeout` and a message that ends "Node failed to report startup in 10m0s". Each round leaves a Node behind. Fix the provider ID. Raising the timeout hides it.

After a fix, the Machine controller records a `SuccessfulSetNodeRef` event on the Machine. It also writes the annotation `cluster.x-k8s.io/machine` on the Node, which is the way back to its Machine.

## Where each reader goes next

Only the infrastructure provider changes from one cloud to the next, and each reader stands on a different side of its contract.

- **Platform teams.** Put `cloud-provider: external` in the `kubeletExtraArgs` of every `initConfiguration` and `joinConfiguration`, and bake the credential provider binary into the node image. Then get a CCM into the workload cluster before expecting any Machine to reach `Running`, and a CNI plugin first where the CCM's manifest does not tolerate `node.kubernetes.io/not-ready`: [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Neoclouds.** Implement the `InfraMachine` and `InfraCluster` contracts at `v1beta2`, label the CRDs with the contract version, keep bootstrap data out of plain user data, and write the provider ID in one format shared with the CCM. The CCM's side of that string is `InstanceMetadata`, in [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Hyperscaler engineers.** The upstream path rests on three things a managed service may do differently. A Node's `spec.providerID` is written once and never changed. A join token stays valid while its Machine is unmatched. Control plane bootstrap data carries the CA private keys. The two flags that decide whether a new Node can pull its first private image are in [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/).

The names in this post were checked against Kubernetes `v1.38.0`, Cluster API `v1.15.1`, `k8s.io/cloud-provider` `v0.38.0`, `cluster-api-provider-aws` `v2.13.1`, `cluster-api-provider-azure` `v1.29.0`, `cluster-api-provider-gcp` `v1.14.0`, `cluster-api-provider-oci` `v0.26.1`, `cloud-provider-aws` `v1.38.0` and the `image-builder` book on its `main` branch, on 2026-12-26. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#cluster-api` on Kubernetes Slack.
