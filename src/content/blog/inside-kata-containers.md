---
title: "Inside Kata Containers"
description: "How Kata Containers 4.5.0 runs each pod in its own virtual machine: the shim, the hypervisors, the guest kernel and the agent, how the virtual machine is sized, the RuntimeClass objects and overhead the Helm chart creates, what a node needs, how it compares with gVisor, and what to check when a pod does not start."
pubDate: 2026-12-28T15:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 5
---

Every container that `runc` starts on a node makes its syscalls to that node's kernel: "containers are processes running on a shared kernel" ([Multi-tenancy](https://v1-37.docs.kubernetes.io/docs/concepts/security/multi-tenancy/#sandboxing-containers)). `uname -r` prints the same version in every pod on the node. A kernel bug one container can reach is in the kernel all of them use.

A pod with `runtimeClassName: kata-qemu-runtime-rs` prints a different version. The project's test pod runs `uname -r`, and "The kernel version printed is the Kata guest kernel, normally different from the host kernel" ([installation](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/installation.md)).

Kata Containers is a low-level runtime that starts one virtual machine (VM) for each pod and runs the pod's containers inside it, on a guest kernel. To the kubelet and containerd it is a pod like any other.

The Certified Kubernetes Security Specialist (CKS) curriculum named Kata Containers until v1.29. Today its status is implied by the curriculum: "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)". [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. Where seccomp filters a container's syscalls at the host kernel and gVisor answers them in user space, Kata hands them to a second Linux kernel. This post follows a pod from its `RuntimeClass` to a process in a guest, for three readers:

- **Platform teams** who have to decide which nodes can run it, which hypervisor to use and what each pod costs.
- **CKS candidates** who need to recognise a VM-based sandbox, read its `RuntimeClass` and find out why a pod does not start.
- **Application teams** whose pod moves to a Kata `RuntimeClass` and who want to know what changes inside it.

Everything below was read from Kata Containers `4.5.0`, gVisor `release-20261228.0`, containerd `v2.4.4` and Kubernetes `v1.37.4`; the full list is at the end.

## Where the CKS puts it

The [curriculum](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) puts sandboxing in the domain Minimize Microservice Vulnerabilities, which is 20% of the exam. The line reads "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)". The v1.29 line it replaced read "Use container runtime sandboxes in multi-tenant environments (e.g. gvisor, kata containers)" ([What changed since v1.29](/blog/kubernetes-security-tools-and-the-cks/#what-changed-since-v129)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for Kata. The pages a candidate can open are under `kubernetes.io/docs/`: [Runtime Class](https://v1-37.docs.kubernetes.io/docs/concepts/containers/runtime-class/), "Sandboxing containers" in Multi-tenancy, and [Pod Overhead](https://v1-37.docs.kubernetes.io/docs/concepts/scheduling-eviction/pod-overhead/), whose example is a `kata-fc` `RuntimeClass` with `120Mi` and `250m` of overhead. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) name no Kata release. The curriculum names no hypervisor and no handler. What a candidate works with is `RuntimeClass`, which [Inside gVisor](/blog/inside-gvisor/) covers.

## Where the virtual machine sits

For a pod with a Kata `RuntimeClass`, containerd starts `containerd-shim-kata-v2` where it would start the `runc` shim. There is one shim process per pod. The shim reads a TOML file, starts a virtual machine monitor (VMM) and passes every later request for that pod to an agent inside the guest ([architecture](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/README.md)).

![One node. The kubelet calls containerd over CRI, and containerd looks the handler up and starts the shim at runtime_path. On the host side of one pod are containerd-shim-kata-v2 (runtime-rs, one process per pod), virtiofsd (one per VM), QEMU (the VMM, one process per pod) and the pod network namespace, where two TC filters join eth0 and tap0_kata. Beside them is the virtual machine, one per pod: kata-agent, containers A and B with their own namespaces, the guest kernel and the guest image. The shim reaches the agent with ttRPC over vsock, virtiofsd reaches the VM over virtio-fs, and the network namespace over virtio-net. Below is the host kernel with KVM at /dev/kvm and the vhost_vsock and vhost_net modules. The pod's syscalls stop at the guest kernel, and the host kernel sees QEMU's.](./images/kata-where-it-sits.svg)

*One pod on a Kata node: three host processes, one VM and a guest kernel between the containers and the host kernel.*

- **The shim.** `4.5.0` ships two implementations under one binary name. "Since the 4.0.0 release `runtime-rs` is the default and recommended choice. The Go runtime is still shipped and supported, but **deprecated**" (installation). The Rust shim is `/opt/kata/runtime-rs/bin/containerd-shim-kata-v2` and the Go shim is `/opt/kata/bin/containerd-shim-kata-v2`.
- **The VMM.** QEMU, Cloud Hypervisor and Firecracker are separate processes that the shim starts. Dragonball "runs in the same process as the Rust-based containerd shim" ([hypervisors](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/hypervisors.md)). The chart's `defaultShim` is `qemu-runtime-rs` on all four architectures it lists. Each VMM needs a hypervisor in the host kernel: KVM, or the Microsoft Hypervisor for the Azure configurations.
- **The guest kernel.** A Linux kernel the project builds, pinned at `v6.18.62` in [`versions.yaml`](https://github.com/kata-containers/kata-containers/blob/4.5.0/versions.yaml).
- **The guest image.** A root filesystem that holds systemd and the agent. It is not the workload's image. For QEMU under `runtime-rs` it is a compressed EROFS image attached as a `virtio-blk-pci` device ([`Makefile`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/runtime-rs/Makefile)).
- **The agent.** systemd starts `kata-agent` in the guest, and "Only a single agent process is run for each VM created". The shim calls it with ttRPC over a vsock, on port `1024`. Its service has `CreateSandbox`, `CreateContainer`, `StartContainer`, `ExecProcess` and `WaitProcess` ([`agent.proto`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/libs/protocols/protos/agent.proto)).

## One pod, one virtual machine

"Kata Containers represents a Kubelet pod as a VM" ([Kubernetes support](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/kubernetes.md)). containerd marks each request with the annotation `io.kubernetes.cri.container-type`. For a pod sandbox the shim starts a VM. For a container it calls the agent of the VM that already exists.

Inside the guest, the agent builds each container the way `runc` does on a host: the guest kernel creates the namespaces and cgroups (architecture). The VM is the boundary around the pod. The containers of one pod share the guest kernel, as they would share the host kernel under `runc`. Three settings in a pod manifest change meaning:

- **`seccompProfile`.** `disable_guest_seccomp` is `true` in the defaults of both runtimes, and the configuration file says what that does: "If set to true, seccomp is not applied within the guest". The profile a pod asks for ([What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets)) is not passed to the agent.
- **`privileged: true`.** "The container runs with elevated capabilities within the guest" ([limitations](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/Limitations.md)). The chart sets `privileged_without_host_devices = true` in containerd's entry for every handler, so the host's devices are not passed into the VM.
- **`hostNetwork: true`.** It "is not supported" (limitations).

## How a pod starts

The path from the kubelet to the first process crosses five actors.

![A sequence diagram with five lifelines: kubelet, containerd, Kata shim, QEMU and kata-agent in the guest. The nine numbered arrows are the nine steps listed below, from RunPodSandbox with the handler, through the shim loading its TOML file and starting the VMM, to the shim calling CreateContainer, StartContainer and WaitProcess on the agent over vsock port 1024.](./images/kata-pod-start-sequence.svg)

*From `RunPodSandbox` to a process in the guest. Steps 1 to 6 happen once per pod, steps 7 to 9 once per container.*

1. The kubelet resolves `runtimeClassName` to a handler and sends it with `RunPodSandbox`.
2. containerd looks the handler up in its runtimes table and starts the shim at `runtime_path`, with the `ConfigPath` option.
3. The shim loads the TOML file and its `config.d` drop-ins, and sizes the VM from annotations containerd puts on the sandbox, such as `io.kubernetes.cri.sandbox-cpu-quota` and `io.kubernetes.cri.sandbox-memory`.
4. The shim starts the VMM with the guest kernel, the guest image and the virtio devices for files, packets and the vsock.
5. The guest boots and systemd starts `kata-agent`.
6. The shim connects to the agent on vsock port `1024` and calls `CreateSandbox`.
7. The kubelet creates and starts each container through containerd, which calls the same shim.
8. The shim calls `CreateContainer` and `StartContainer` on the agent.
9. The shim waits on `WaitProcess`. `ReadStdout` and `ReadStderr` carry the process's output back to the host.

**Files.** Without a block-based snapshotter, the container's root filesystem is a directory on the host that the guest mounts through virtio-fs. For that, "the runtime starts one `virtiofsd` daemon (that runs in the host context) for each VM created" ([storage](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/storage.md)). With the devicemapper snapshotter, the block device itself is attached to the VM.

**Packets.** The CNI plugin sets up the pod's network namespace as it does for any pod, with a veth named `eth0`. Kata creates a TAP device for the VM, `tap0_kata`, and two TC filters that redirect traffic between the two ([networking](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/networking.md)). `tcfilter` is the default `internetworking_model`.

## How the virtual machine is sized

Each handler has its own configuration file, and the chart passes its path to the shim as `ConfigPath`. For `kata-qemu-runtime-rs`:

```text
/opt/kata/share/defaults/kata-containers/runtime-rs/runtimes/qemu-runtime-rs/
  configuration-qemu-runtime-rs.toml
```

The shim then applies every `.toml` file in the `config.d/` directory next to it, in alphabetical order ([runtime configuration](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/runtime-configuration.md)). With no `ConfigPath`, `runtime-rs` takes the first of these that exists ([`default.rs`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/libs/kata-types/src/config/default.rs)):

```text
/etc/kata-containers/runtime-rs/configuration.toml
/usr/share/defaults/kata-containers/runtime-rs/configuration.toml
/opt/kata/share/defaults/kata-containers/runtime-rs/configuration.toml
```

The settings that size the VM, with the values the `runtime-rs` `Makefile` substitutes for QEMU at `4.5.0`:

```toml
[hypervisor.qemu]
default_vcpus = 1
default_memory = 2048        # MiB
overhead_vcpus = 0.2
overhead_memory = 32         # MiB

[runtime]
static_sandbox_resource_mgmt = true
sandbox_cgroup_only = true
```

With `static_sandbox_resource_mgmt`, the shim fixes the VM's size before boot ([sizing](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/how-to/how-to-size-sandbox-overhead-runtime-rs.md)):

- **No limits on any container.** The VM gets `default_vcpus` and `default_memory`: 1 vCPU and 2048 MiB.
- **CPU and memory limits.** `vm_vcpus` is the sum of the CPU limits plus `overhead_vcpus`, rounded up. `vm_memory` is the sum of the memory limits plus `overhead_memory`. Limits of 1.5 CPUs and `600Mi` give 2 vCPUs and 632 MiB.
- **One limit only.** "once any limit exists, overhead logic applies to both dimensions". A pod with a CPU limit and no memory limit gets a guest with `0 + overhead_memory`, which is 32 MiB on these defaults.

The same document says workload CPU and memory limits "**must** be set". A pod can also ask for a size with `io.katacontainers.config.hypervisor.default_memory` or `default_vcpus`. The shim accepts a hypervisor annotation only when `enable_annotations` lists its name, and both are on the default list ([pod annotations](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/pod-annotations.md)).

## What the chart adds to the cluster

The project's installer is the `kata-deploy` Helm chart. It "creates one `RuntimeClass` per enabled shim" (installation). A `RuntimeClass` maps a name in the pod to a handler in the container runtime ([Inside gVisor](/blog/inside-gvisor/)). For `qemu-runtime-rs` the [template](https://github.com/kata-containers/kata-containers/blob/4.5.0/tools/packaging/kata-deploy/helm-chart/kata-deploy/templates/runtimeclasses.yaml) produces the object below, written out here by hand from the template and the default values, not rendered with `helm`:

```yaml
kind: RuntimeClass
apiVersion: node.k8s.io/v1
metadata:
  name: kata-qemu-runtime-rs
  labels:
    app.kubernetes.io/managed-by: kata-deploy
    kata-deploy/instance: "default"
  annotations:
    katacontainers.io/kata-version: "4.5.0"
handler: kata-qemu-runtime-rs
overhead:
  podFixed:
    memory: "320Mi"
    cpu: "250m"
scheduling:
  nodeSelector:
    katacontainers.io/kata-runtime: "true"
    kata-deploy.katacontainers.io/default: "true"
```

- **`handler`** equals the name: `kata-` plus the shim. On each node, `kata-deploy` writes a containerd entry with the same name into the drop-in `/opt/kata/containerd/config.d/kata-deploy.toml`, with `runtime_type`, `runtime_path` and `options.ConfigPath`.
- **`overhead.podFixed`** is added to the pod at admission, and the scheduler and the kubelet count it on top of the containers' requests and limits (Pod Overhead).
- **`scheduling.nodeSelector`** is merged into the pod's own `nodeSelector` at admission (Runtime Class). The dispatcher sets `katacontainers.io/kata-runtime` to `true` on a node only once the node's install Job has succeeded, the node is `Ready` again and its `status.runtimeHandlers` lists the handlers the release installed.

The default [`values.yaml`](https://github.com/kata-containers/kata-containers/blob/4.5.0/tools/packaging/kata-deploy/helm-chart/kata-deploy/values.yaml) defines eight shims, so a default install creates eight classes: `kata-qemu-runtime-rs`, `kata-qemu`, `kata-clh-runtime-rs`, `kata-clh`, `kata-dragonball`, `kata-clh-azure-runtime-rs`, `kata-clh-azure` and `kata-openvmm-azure-runtime-rs`. The two QEMU shims list `amd64`, `arm64`, `s390x` and `ppc64le`. The other six list `amd64` only. "For a general-purpose deployment, start with `kata-qemu-runtime-rs`" ([RuntimeClass guide](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/kata-deploy-runtimeclasses.md)).

No class named `kata` exists unless `runtimeClasses.createDefault` is `true`. Even then, `defaultShim` "does not choose the runtime for pods that omit `runtimeClassName`". Those pods keep the container runtime's default handler.

The template holds an overhead table with 27 entries, among them the shims that only an opt-in profile enables.

![A horizontal bar chart of the 27 entries in the kata-deploy chart's overhead table at 4.5.0, grouped by memory and CPU. 120Mi and 250m: 1 (remote). 130Mi and 250m: 8 (clh, clh-azure, openvmm-azure-runtime-rs, dragonball, fc, stratovirt), 6 of them in a default install. 160Mi and 250m: 1 (qemu-coco-dev). 320Mi and 250m: 5 (qemu, qemu-nvidia-cpu, qemu-coco-dev-runtime-rs), 2 of them in a default install. 1024Mi and 1.0: 2 (qemu-se). 2048Mi and 1.0: 4 (qemu-snp, qemu-tdx). 10240Mi and 1.0: 6 (qemu-nvidia-gpu).](./images/kata-runtimeclass-overhead.svg)

*`overhead.podFixed` per entry in the chart's table. A default install creates the eight classes in green.*

A comment in the template says why the QEMU shims declare `320Mi` and not `160Mi`. On `aarch64`, QEMU's own memory is about `160Mi` before any guest memory, and with `sandbox_cgroup_only` the VMM runs inside the pod's cgroup, so "a 160Mi overhead lets the VMM get OOM-killed for small-memory-limit pods".

## What a node needs

"Kata Containers runs on bare metal, or inside a VM that has nested virtualization enabled" (installation). On x86-64 the CPU has to expose Intel VT-x or AMD-V, and the node needs `/dev/kvm`. A cloud instance is itself a VM, and "**Nested virtualization** is required when the host is itself a VM": the provider's hypervisor has to expose those extensions to the instance. On hosts backed by the Microsoft Hypervisor, which the document says includes some Azure instance types, the device is `/dev/mshv` and the `clh-azure` classes use it.

The install Job also loads kernel modules. On x86-64 it requires `vhost` and `vhost_net`. It requires `vhost_vsock` when a QEMU shim is enabled: "QEMU is the only shim that talks to the guest through the host's /dev/vhost-vsock; the rest tunnel VSOCK over a UNIX socket" ([`main.rs`](https://github.com/kata-containers/kata-containers/blob/4.5.0/tools/packaging/kata-deploy/binary/src/main.rs)). The installation document asks for Kubernetes v1.22 or newer and recommends containerd `v2.1.x` or newer.

The README's check for one host is `kata-runtime check`, and its success message in the source is `System is capable of running Kata Containers`. `kata-runtime` belongs to the deprecated Go build. `kata-ctl check all` is its Rust counterpart ([`kata-ctl`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/tools/kata-ctl/README.md)).

## Kata and gVisor

Both projects put a second kernel between a container and the host kernel. The Kubernetes documentation names the pair without naming the projects: "Virtual machines and userspace kernels are two popular approaches to sandboxing." The differences below are the ones each project's own documentation states.

- **The boundary.** Kata "provides a second layer of isolation on top of those provided by traditional-containers", and "The hardware virtualization interface is the basis of this additional layer" ([threat model](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/threat-model/threat-model.md)). gVisor's boundary is a process: "an application kernel that implements a Linux-like interface", which is "not a VM in the everyday sense of the term" ([README](https://github.com/google/gvisor/blob/release-20261228.0/README.md)).
- **The kernel the workload sees.** In Kata it is a Linux kernel, "providing only those services required by a container workload" ([guest assets](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/guest-assets.md)). In gVisor "if a kernel feature isn't reimplemented in gVisor, then the sandboxed workload cannot use it" ([introduction](https://github.com/google/gvisor/blob/release-20261228.0/g3doc/architecture_guide/intro_to_gvisor.md)), and "there are (and always will be) unimplemented features and bugs" ([compatibility](https://github.com/google/gvisor/blob/release-20261228.0/g3doc/user_guide/compatibility.md)).
- **What the node needs.** Kata needs hardware virtualization, nested when the node is a VM. gVisor's default platform, `systrap`, "does not require virtualization support from the host and is therefore well-suited to run *inside* a virtual machine" (introduction).
- **Resources.** A Kata VM gets its vCPUs and memory before boot under the default static sizing. gVisor's documentation says of VMs that "they come at a steep cost in terms of resource overhead and efficiency". Of gVisor it says "there are no changes to the fundamental resource model" ([performance](https://github.com/google/gvisor/blob/release-20261228.0/g3doc/architecture_guide/performance.md)).

Neither set of documents publishes a figure that compares the two, and this post has none.

## In production

Two decisions come first: how Kata reaches the nodes and how each VM is sized.

**How it is installed.** The installation document gives one command, shown here with the version pinned:

```bash
CHART="oci://ghcr.io/kata-containers/kata-deploy-charts/kata-deploy"
helm install kata-deploy "${CHART}" --version 4.5.0
```

`deploymentMode` defaults to `job`. A dispatcher Job runs as a Helm hook and creates one install Job per selected node. That Job copies the artifacts to `/opt/kata`, writes the containerd drop-in and exits: "there is **no always-on component**" ([Helm configuration](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/helm-configuration.md)). The dispatcher runs only on `helm install`, `helm upgrade` and `helm uninstall`. A node that joins later has no Kata until the next `helm upgrade`, or until the reconcile `CronJob` runs when `job.reconcile.enabled` is `true` (default `false`). `deploymentMode: daemonset` keeps the older behaviour, with a privileged pod on every node for the life of the release.

**The configuration that matters.** Change settings with a drop-in, not in the base file: `shims.<shim>.dropIn` in the chart becomes `config.d/50-user-overrides.toml` for that shim. Set CPU and memory limits on every container that runs under Kata, for the sizing reason above. On a cluster with more than one architecture, give the `amd64`-only shims a `runtimeClass.nodeSelector`. "RuntimeClasses are cluster-wide and do not schedule by architecture" (`values.yaml`), so a `kata-clh` pod can land on an `arm64` node that has no such handler.

**What it costs.** Each pod is charged the class's `podFixed` on top of its containers: `320Mi` and `250m` for QEMU, `130Mi` and `250m` for Cloud Hypervisor and Dragonball. The project says it cannot ship one correct value, because the real overhead depends on the hypervisor, the file sharing and the image (sizing). Each pod also boots a kernel before its first container starts. The project's documents at `4.5.0` give no start time in seconds. They rank the hypervisors: "Fastest startup time" goes to Dragonball and Firecracker ([virtualization](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/virtualization.md)).

**What it cannot do.** The limitations document lists what a pod loses:

- `hostNetwork`, and joining another container's network namespace.
- `volumeMounts[].subPath`: it "is not supported by Kata Containers at the moment".
- `checkpoint` and `restore`.
- Host devices in a privileged container.

Kata also leaves the host kernel in the path. The VMM is a host process that makes syscalls and uses KVM, and with KVM all VMs "share the same host kernel" (threat model). Cloud Hypervisor, Firecracker and Dragonball run under their own seccomp filter by default. QEMU does not, except in the NVIDIA configurations ([seccomp](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/how-to/how-to-use-seccomp-with-runtime-rs.md)). A tool that reads syscalls from the host kernel, such as Falco ([Inside Falco](/blog/inside-falco/)), sees the VMM's calls and not the workload's.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Which classes exist, with their handlers.
kubectl get runtimeclass

# Which nodes may run Kata pods, and which failed the install.
kubectl get nodes -l katacontainers.io/kata-runtime=true
kubectl get nodes -l kata-deploy-job-dispatcher/result=failed

# The handlers the container runtime on one node reports.
kubectl get node <node> -o jsonpath='{.status.runtimeHandlers[*].name}'

# The dispatcher's reason for a failed node, kept as an Event on the Node.
kubectl get events -n default --field-selector involvedObject.kind=Node

# The kubelet's events for a pod that does not start.
kubectl describe pod <pod>

# On the node: is hardware virtualization there, and can this host run Kata.
ls -l /dev/kvm
/opt/kata/bin/kata-runtime check

# On the node: the runtime-rs shim's log, written to journald as "kata".
journalctl -q -o cat -a -t kata
```

- **`helm install` fails and names a node.**
  - On x86-64 the per-node Job stops before it changes the node. Its message reads `this node has no usable virtualization backend: neither /dev/kvm nor /dev/mshv is present`.
  - Look at the Event on the `Node`, or the annotation `kata-deploy-job-dispatcher/error`. On a cloud instance, check that the instance type offers nested virtualization.
- **The API server rejects the pod.**
  - The `RuntimeClass` admission plugin returns `pod rejected: RuntimeClass "<name>" not found`. The pod names a class the chart did not create, such as `kata` with `createDefault: false`.
  - A pod that sets `overhead` itself is rejected with `Pod's Overhead doesn't match RuntimeClass's defined Overhead` when the values differ.
- **The pod stays `Pending`.**
  - The class's `nodeSelector` asks for `katacontainers.io/kata-runtime=true` and no node with room carries it. In `job` mode a node added after the last `helm upgrade` has no such label.
  - The scheduler adds `podFixed` to the requests: `320Mi` more for a QEMU class.
- **The pod is scheduled and no sandbox is created.**
  - The kubelet records a `Warning` event with reason `FailedCreatePodSandBox`. When containerd has no entry for the handler, the message carries `no runtime for "<handler>" is configured`.
  - A `RuntimeClass` created by hand, or an `amd64`-only class on another architecture, points at a node where `kata-deploy` wrote no such entry. Read `/opt/kata/containerd/config.d/kata-deploy.toml` on the node.
- **The sandbox fails after the shim starts.**
  - The `runtime-rs` shim writes to journald with the identifier `kata`. The Go shim's messages appear in the containerd log ([Developer Guide](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/Developer-Guide.md)).
  - Set `enable_debug = true` under `[hypervisor.qemu]`, `[agent.kata]` and `[runtime]` in a drop-in, reproduce, then run `kata-collect-data.sh`, the script the project asks for in an issue.
- **A pod with a CPU limit and no memory limit cannot run its workload.**
  - The VM "is sized with `overhead_memory` only, which is almost certainly too small to run a real workload" (sizing).
  - Set both limits on every container.

## Where each reader goes next

The next step depends on what the reader has to decide.

- **Platform teams.** Check `/dev/kvm` on one node of every pool before installing the chart. Then compare what a user-space kernel asks of a node: [In production](/blog/inside-gvisor/#in-production).
- **CKS candidates.** Practise writing a `RuntimeClass` with `handler`, `overhead` and `scheduling` from the Runtime Class and Pod Overhead pages. Then move to pod-to-pod encryption in the same domain: [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/).
- **Application teams.** Set CPU and memory limits on every container, and drop `hostNetwork` and `subPath` before moving a pod to a Kata class. Where the nodes cannot run VMs, read about the sandbox that needs no virtualization: [Inside gVisor](/blog/inside-gvisor/).

The names in this post were checked against Kata Containers `4.5.0` and its `kata-deploy` chart, gVisor `release-20261228.0`, containerd `v2.4.4`, Kubernetes `v1.37.4` and the Kubernetes v1.37 documentation on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. No Kata binary was run and the chart was not rendered: the one program run was a script that counts the entries of the chart's overhead table. If Kata behaves differently from what is described, I'd like to hear about it in the project's [Slack workspace](https://katacontainers.slack.com/) or its [issue tracker](https://github.com/kata-containers/kata-containers/issues).
