---
title: "Inside Cluster API and kubeadm"
description: "How kubeadm turns a VM into a Node and how Cluster API creates the VMs: the init and join phases, bootstrap tokens, the kubelet flags that face the cloud, Cluster API's objects and provider contracts, how a Machine is matched to its Node, and what to check when a Machine never reaches Running."
pubDate: 2026-12-24T11:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 1
---

A cluster built with Cluster API and no cloud controller manager fails in a way that looks like a Cluster API bug. The VMs are in the cloud console, and `kubectl get nodes` in the new cluster lists them. In the management cluster every Machine sits at `Provisioned` and none reaches `Running`. A control plane that asked for three replicas stays at one. Cluster API finds a Machine's Node by comparing `spec.providerID` on the two objects, and nothing has written that field on the Nodes.

Take the whole job away and the failure is plainer. There are VMs and no Nodes, because nothing started a kubelet on them with credentials for the cluster.

`kubeadm` turns a machine into a Node. Cluster API creates the machines and runs `kubeadm` on them. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) places both among the other components a builder adds to upstream Kubernetes. This post opens them up, for three readers:

- **Platform teams** creating clusters on more than one cloud with the same tooling.
- **Neoclouds** writing a Cluster API infrastructure provider for their own cloud.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who want to see how upstream creates a Node and what it expects from the cloud's other components.

Everything below was read from `kubeadm` `v1.38.0` and Cluster API `v1.15.1`.

## Two tools, one job

The job has two halves. Something creates a VM, and something turns that VM into a Node. `kubeadm` does the second half only, and its [reference page](https://kubernetes.io/docs/reference/setup-tools/kubeadm/) says so: "By design, it cares only about bootstrapping, not about provisioning machines."

Three things `kubeadm` leaves out matter on a cloud:

- **Machines.** It runs on a host that already exists, with a container runtime and a kubelet installed.
- **A pod network.** The `addon` phase installs CoreDNS and `kube-proxy` and no CNI plugin. The Node stays `NotReady` until one is installed, which is the subject of [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/).
- **Anything cloud-specific.** The same page puts "cloud-specific addons" out of scope, so there is no cloud controller manager (CCM) and no CSI driver.

Cluster API does the first half and drives the second. It is a set of CRDs and controllers that run in one cluster and create others. It creates VMs through a per-cloud provider and hands each VM a script that runs `kubeadm`. Its core installs no CNI plugin and no CCM either. The [quick start](https://cluster-api.sigs.k8s.io/user/quick-start) makes each a separate step.

## What `kubeadm init` does

`kubeadm init` runs on the first control plane machine as an ordered list of phases. Each one can be run alone with `kubeadm init phase <name>`. In `v1.38.0` the list is:

```text
preflight          certs               kubeconfig
etcd               control-plane       kubelet-start
wait-control-plane upload-config       upload-certs
mark-control-plane bootstrap-token     kubelet-finalize
addon              show-join-command
```

Four of them leave something behind that a joining node depends on:

- **`certs`** creates the cluster CA. Every join verifies the control plane against it.
- **`upload-config`** stores the cluster's configuration in two ConfigMaps in `kube-system`, `kubeadm-config` and `kubelet-config`. Every later `kubeadm join` reads them.
- **`mark-control-plane`** labels the Node `node-role.kubernetes.io/control-plane` and adds a `NoSchedule` taint with the same key.
- **`bootstrap-token`** creates a token, the `cluster-info` ConfigMap in `kube-public`, and the RBAC rules that let a token holder request a kubelet certificate.

A bootstrap token is a Secret named `bootstrap-token-<id>` in `kube-system`, of type `bootstrap.kubernetes.io/token`. The one `kubeadm init` creates is valid for 24 hours by default.

## What `kubeadm join` does

`kubeadm join` has to build trust in two directions with one short secret. The new machine has to trust the control plane, which is discovery. The control plane has to trust the new machine, which is the kubelet's TLS bootstrap.

![Sequence diagram of kubeadm join on a worker. In the preflight phase kubeadm reads the cluster-info ConfigMap from kube-public without verifying TLS, checks its JWS signature with the bootstrap token, pins the CA with caCertHashes, then reads cluster-info again over verified TLS and reads kubeadm-config. In the kubelet-start phase it writes bootstrap-kubelet.conf, config.yaml and kubeadm-flags.env and starts the kubelet. In the kubelet-wait-bootstrap phase the kubelet sends a CertificateSigningRequest using the token, receives a client certificate and creates the Node. kubeadm then deletes bootstrap-kubelet.conf.](./images/kubeadm-join-sequence.svg)

*A worker joining with a bootstrap token. A control plane join adds the `control-plane-prepare`, `etcd-join` and `control-plane-join` phases around these.*

1. `kubeadm` fetches `cluster-info` from `kube-public` with no credentials and without verifying the server's certificate.
2. The ConfigMap carries a JWS signature made with the token. `kubeadm` checks it, then compares the CA inside against `caCertHashes`, a list of `sha256:` hashes of the CA's public key.
3. It fetches `cluster-info` a second time over TLS verified with that CA, and fails if the two copies differ. Then it reads `kubeadm-config`, signed in as the token.
4. It writes `/etc/kubernetes/bootstrap-kubelet.conf` (a kubeconfig holding the token), the kubelet's `config.yaml` and `kubeadm-flags.env` under `/var/lib/kubelet`, and starts the kubelet.
5. The kubelet sends a `CertificateSigningRequest`. The token puts it in this group, and the RBAC rules from `bootstrap-token` let the `kube-controller-manager` approve requests from it automatically:

   ```text
   system:bootstrappers:kubeadm:default-node-token
   ```

6. The kubelet stores the signed certificate, writes `/etc/kubernetes/kubelet.conf` pointing at it, and creates its Node.
7. `kubeadm` waits for `kubelet.conf` (five minutes by default), then deletes `bootstrap-kubelet.conf`.

Leaving `caCertHashes` empty needs `unsafeSkipCAVerification: true`. The token then proves which cluster signed `cluster-info`, and anyone else who holds the token can impersonate the control plane.

## The kubelet flags that face the cloud

Every kubelet setting that ties a Node to its cloud is a command-line flag, and `kubeadm` passes flags through one field. `nodeRegistration.kubeletExtraArgs` exists in both `InitConfiguration` and `JoinConfiguration`. In the `v1beta4` config API it is a list of name and value pairs:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: JoinConfiguration
discovery:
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

`kubeadm` writes them to `/var/lib/kubelet/kubeadm-flags.env` as one variable, `KUBELET_KUBEADM_ARGS`, which the kubelet's systemd drop-in sources. Each flag hands work to another component:

- **`--cloud-provider=external`** makes the kubelet register its Node with the taint below and leave the cloud details to the CCM. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers what happens next.

  ```text
  node.cloudprovider.kubernetes.io/uninitialized
  ```

- **`--provider-id`** puts the instance's ID in `spec.providerID` at registration. The CCM then starts from an ID instead of searching by Node name, and Cluster API can match the Machine before the CCM has run.
- **`--image-credential-provider-bin-dir` and `--image-credential-provider-config`** point the kubelet at the plugin that fetches registry credentials. [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/) covers the plugin and its config file.

`--cloud-provider` and the two credential provider flags have no field in `KubeletConfiguration`, so they cannot come from the shared `kubelet-config` ConfigMap. They are per-node flags, set at bootstrap or not at all.

`v1beta4` is the only config version `kubeadm init` and `kubeadm join` accept in `v1.38.0`. The source tree also holds a `kubeadm.k8s.io/v1` package. It is marked experimental, and the flag that allows it, `--allow-experimental-api`, exists only on `kubeadm config migrate` and `kubeadm config validate`.

## Cluster API's objects

Cluster API keeps every cluster it creates as objects in a management cluster, and one controller reconciles each kind. The cluster being created is the workload cluster.

![Diagram of the Cluster API objects behind one worker Node. In the management cluster a Cluster refers to a KubeadmControlPlane through controlPlaneRef and to a FooCluster through infrastructureRef. A MachineDeployment creates a MachineSet, which creates a Machine. The KubeadmControlPlane creates the control plane Machines. The Machine refers to a KubeadmConfig through bootstrap.configRef and to a FooMachine through infrastructureRef. The KubeadmConfig creates a Secret holding the bootstrap data. The FooMachine controller reads the Secret and creates the VM in the cloud with it as user data. The VM runs kubeadm join and becomes a Node in the workload cluster, and the Machine refers to that Node through status.nodeRef, matched by spec.providerID.](./images/capi-object-chain.svg)

*`Foo` stands for the cloud: `AWSCluster` and `AWSMachine`, `GCPCluster` and `GCPMachine`.*

The objects come from four sets of controllers:

- **Core** owns `Cluster`, `MachineDeployment`, `MachineSet`, `Machine` and `MachineHealthCheck`, in the group `cluster.x-k8s.io`. A `MachineDeployment` is to Machines what a Deployment is to Pods.
- **A bootstrap provider** turns a Machine into a script. The `kubeadm` one owns `KubeadmConfig` and writes cloud-init or Ignition.
- **A control plane provider** runs the control plane. `KubeadmControlPlane` creates the control plane Machines one at a time and manages their etcd members.
- **An infrastructure provider** owns everything that calls the cloud: one object for the cluster's shared infrastructure and one per machine.

The first three ship from the `cluster-api` repo. The fourth is the per-cloud part.

In `v1.15.1` every CRD named above serves two versions. `v1beta2` is the storage version, and `v1beta1` is still served and marked deprecated. References changed shape between them. A `v1beta2` reference is `apiGroup`, `kind` and `name`, with no version:

```yaml
apiVersion: cluster.x-k8s.io/v1beta2
kind: Machine
spec:
  clusterName: my-cluster
  version: v1.38.0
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

Core finds the version to read from a label on the provider's CRD, such as `cluster.x-k8s.io/v1beta2: v1beta2`. A provider CRD without that label cannot be referenced.

## What an infrastructure provider implements

Core never imports a provider's types. It reads a few agreed fields from whatever object a reference points at, and those fields are the contract. The [`InfraMachine` contract](https://cluster-api.sigs.k8s.io/developer/providers/contracts/infra-machine) at contract version `v1beta2` has these rules for the machine object:

- **`spec.providerID`**, mandatory. Per the contract it "must match the provider ID as seen on the node object corresponding to this machine".
- **`status.initialization.provisioned`**, mandatory. The provider sets it to `true` once the VM exists.
- **`status.addresses`**, optional. Core copies it to the Machine.
- **`status.failureDomain`**, optional. The provider has to place the VM in the Machine's `spec.failureDomain` and can report where it landed.
- **`status.conditions`**, optional. A `Ready` condition is mirrored to the Machine as `InfrastructureReady`.

The cluster object has its own contract: `spec.controlPlaneEndpoint` when the provider supplies the API server's endpoint, `status.failureDomains`, and the same `status.initialization.provisioned`. Each machine kind also needs a template kind (`FooMachineTemplate`), which a `MachineSet` clones for every Machine.

The older `v1beta1` contract used `status.ready` in place of `status.initialization.provisioned`. Core `v1.15.1` still reads it, and the contract page says compatibility "will be removed tentatively in April 2027". That matters for the existing providers. The latest releases I checked all declare contract `v1beta1` in their `metadata.yaml`:

- **AWS:** [`cluster-api-provider-aws`](https://github.com/kubernetes-sigs/cluster-api-provider-aws) `v2.13.1`, a SIG Cluster Lifecycle subproject.
- **Azure:** [`cluster-api-provider-azure`](https://github.com/kubernetes-sigs/cluster-api-provider-azure) `v1.29.0`, a SIG Cluster Lifecycle subproject.
- **GCP:** [`cluster-api-provider-gcp`](https://github.com/kubernetes-sigs/cluster-api-provider-gcp) `v1.14.0`, a SIG Cluster Lifecycle subproject.
- **OCI:** [`cluster-api-provider-oci`](https://github.com/oracle/cluster-api-provider-oci) `v0.26.1`, in Oracle's org. `sigs.yaml` lists it under SIG Cloud Provider's `provider-oci` subproject.

A neocloud writes this one provider and reuses core, the bootstrap provider and `KubeadmControlPlane` as they are.

## One Machine from creation to Node

Bringing up one worker takes seven steps across five actors, and the Machine's `status.phase` records how far it got.

![Seven steps with the Machine phase after each. One: the MachineSet controller clones the templates and creates a Machine, a KubeadmConfig and a FooMachine, phase Pending. Two: the bootstrap provider creates a bootstrap token, renders cloud-init into a Secret and sets status.initialization.dataSecretCreated, phase Provisioning. Three: the infrastructure provider creates the VM with the Secret as user data and sets spec.providerID and status.initialization.provisioned, phase Provisioned. Four: cloud-init runs kubeadm join and the kubelet registers a Node with two uninitialized taints. Five: the cloud controller manager writes spec.providerID and zone labels on the Node and removes its taint. The phase stays Provisioned through steps three to five. Six: the Machine controller finds the Node with the same spec.providerID, sets status.nodeRef and removes the Cluster API taint, phase Running. Seven: the CNI plugin makes the Node Ready and the Machine's NodeReady and Ready conditions turn True.](./images/capi-machine-bringup.svg)

*Green steps are Cluster API, blue steps are per-cloud code. The phase column shows where a Machine waits.*

**The bootstrap Secret.** The `kubeadm` bootstrap provider fills in what a person would type. It creates a bootstrap token in the workload cluster (15 minutes by default, set with `--bootstrap-token-ttl`, and refreshed while the Machine has no Node). It computes `caCertHashes` from the cluster CA and takes the endpoint from the Cluster. It renders a `v1beta4` `JoinConfiguration` into cloud-init and stores it in a Secret under the key `value`. The script writes the config to a file and runs one command, shown here on two lines:

```text
kubeadm join --config /run/kubeadm/kubeadm-join-config.yaml
  && echo success > /run/cluster-api/bootstrap-success.complete
```

**The VM.** The infrastructure provider waits for the Machine's `spec.bootstrap.dataSecretName`, reads that Secret and gets its content to the instance as user data. The content holds a valid join token, and user data is readable from inside the instance. `cluster-api-provider-aws` therefore stores it in AWS Secrets Manager by default. Its user data is a script that downloads the content and deletes it. The code is `resolveUserData` in `awsmachine_controller.go`.

**The match.** Core copies `spec.providerID` from the infrastructure object to the Machine, then looks for the Node. This is the lookup in `machine_controller_noderef.go`:

```go
func (r *Reconciler) getNode(ctx context.Context, c client.Reader,
	providerID string) (*corev1.Node, error) {
	nodeList := corev1.NodeList{}
	if err := c.List(ctx, &nodeList,
		client.MatchingFields{index.NodeProviderIDField: providerID}); err != nil {
		return nil, err
	}
	// ... falls back to listing all Nodes and comparing node.Spec.ProviderID
}
```

It is an exact string comparison. `cluster-api-provider-aws` builds `aws:///<zone>/<instance-id>`, which is the format the AWS CCM writes. The two strings come from two codebases, and a neocloud writing both has to make them agree byte for byte. OCI's cluster template does not wait for the CCM. It sets the flag in the kubelet's arguments, filled in by cloud-init from instance metadata:

```yaml
kubeletExtraArgs:
  cloud-provider: external
  provider-id: oci://{{ ds["id"] }}
```

(That template uses the `v1beta1` `KubeadmConfig`, where the arguments are a map.)

**Two taints.** A worker's Node starts with the CCM's taint and with `node.cluster.x-k8s.io/uninitialized`, which the bootstrap provider adds to the join configuration. The Machine controller removes the second one once it has matched the Node and synced its labels. Until both are gone, only pods that tolerate them schedule there.

## Health checks and rollouts

A Machine is replaced, not repaired. Both health checking and upgrades rest on that.

A `MachineHealthCheck` selects Machines by label and says what unhealthy means. This one follows the example in the Cluster API book:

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
      status: "False"
      timeoutSeconds: 300
    - type: Ready
      status: Unknown
      timeoutSeconds: 300
  remediation:
    triggerIf:
      unhealthyLessThanOrEqualTo: 40%
```

`nodeStartupTimeoutSeconds` covers a Machine that never gets a Node, and 600 is its default when the field is left out. An unhealthy Machine gets `HealthCheckSucceeded=False`, and its `MachineSet` or `KubeadmControlPlane` deletes it and creates another. `triggerIf` stops remediation when more than that share of the selected Machines is unhealthy at once.

A change to a `MachineDeployment`'s template creates a new `MachineSet`, and the controller moves replicas across. The defaults are `maxSurge: 1` and `maxUnavailable: 0`, so one new Machine has to be available before one old Machine goes. A Kubernetes upgrade is the same rollout with a new `spec.template.spec.version`. `KubeadmControlPlane` does it for control plane Machines from its own `spec.version`, also with `maxSurge: 1`.

Deleting a Machine runs in a fixed order: drain the Node, wait for its volumes to detach, delete the infrastructure object, delete the bootstrap config, delete the Node object. Core deletes the Node object itself, after the VM is gone, and does not wait for the CCM's lifecycle controller to do it.

Deciding the replica count is outside Cluster API. Cluster Autoscaler's `clusterapi` provider changes `replicas` on a `MachineDeployment`, `MachineSet` or `MachinePool`. Karpenter's AWS and Azure providers call the cloud API themselves and create no Machine. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers both.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# The tree of objects with their Ready conditions (management cluster)
clusterctl describe cluster my-cluster --show-conditions all

# Phase, provider ID and Node per Machine
kubectl get machines -o custom-columns=\
'NAME:.metadata.name,PHASE:.status.phase,ID:.spec.providerID,NODE:.status.nodeRef.name'

# On the VM: what cloud-init and kubeadm printed
less /var/log/cloud-init-output.log
journalctl -u kubelet
```

- **Machine stuck at `Pending`.** No bootstrap Secret yet. The `KubeadmConfig` has `DataSecretAvailable=False` with a message such as "Waiting for Cluster control plane to be initialized". Workers wait for the first control plane Machine.
- **Machine stuck at `Provisioning`.** The infrastructure provider has not reported the VM. Core logs "Waiting for infrastructure provider to set" with the field name, and the cause is in the conditions on the `FooMachine` and in that provider's log: quota, a bad image, missing permissions.
- **Machine stuck at `Provisioned`.** The VM exists and core has found no Node for it. `NodeReady` and `NodeHealthy` on the Machine are `Unknown` with reason `InspectionFailed` and this message:

  ```text
  Waiting for a Node with spec.providerID <id> to exist
  ```

  Then look in the workload cluster, because two causes share that message.
- **No Node for that VM.** `kubeadm join` failed. On the VM the marker file from the bootstrap script is missing and `cloud-init-output.log` has the error. "could not find a JWS signature in the cluster-info ConfigMap for token ID" means `cluster-info` holds no signature for that token, which is what an expired token looks like.
- **A Node exists.** Compare `spec.providerID` on the Machine and on the Node. An empty one on the Node means no CCM has initialized it and the kubelet has no `--provider-id`. Two different strings mean the provider and the CCM disagree on the format.
- **Control plane stays at one replica.** `KubeadmControlPlane` will not add a second Machine until the first is matched. Its message names the Machine and says it "does not have a corresponding Node yet (Machine.status.nodeRef not set)".
- **Machines created and deleted every ten minutes.** A `MachineHealthCheck` is remediating Machines that never get a Node. The condition is `HealthCheckSucceeded=False` with reason `NodeStartupTimeout`. Fix the provider ID problem above. Raising the timeout hides it.
- **Machine `Running`, `NodeReady=False`.** The Machine's condition has reason `NodeNotReady` and repeats the Node's own message. "container runtime network not ready" means no CNI plugin is installed yet.

The Machine controller records a `SuccessfulSetNodeRef` event when the match succeeds, which is the line to look for after a fix.

## Where each reader goes next

`kubeadm` and Cluster API's core are the same on every cloud. What differs per reader is which side of the provider contract they are on.

- **Platform teams.** Put `cloud-provider: external` in the `kubeletExtraArgs` of every `initConfiguration` and `joinConfiguration`, and bake the credential provider binary into the node image. Then install the CCM before expecting any Machine to reach `Running`: [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Neoclouds.** Implement the `InfraMachine` and `InfraCluster` contracts at `v1beta2`, label the CRDs with the contract version, and write the provider ID in one format shared with the CCM. The CCM's side of that string is `InstanceMetadata`, in [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Hyperscaler engineers.** The upstream path sets the cloud-facing kubelet flags once, at bootstrap, and nothing reconciles them afterwards. Changing one in a template is a rollout that, by default, replaces every Machine. [Inside the kubelet credential provider](/blog/inside-the-kubelet-credential-provider/) follows the two flags that decide whether a new Node can pull its first image.

The names in this post were checked against `kubeadm` `v1.38.0`, Cluster API `v1.15.1`, `cluster-api-provider-aws` `v2.13.1`, `cluster-api-provider-azure` `v1.29.0`, `cluster-api-provider-gcp` `v1.14.0` and `cluster-api-provider-oci` `v0.26.1` on 2026-12-24. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#cluster-api` on Kubernetes Slack.
