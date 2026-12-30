---
title: "Inside Kata Containers"
description: "How Kata Containers 4.5.0 runs each pod in its own virtual machine: the shim, the hypervisors, the guest kernel and the agent, how the virtual machine is sized, the RuntimeClass objects and overhead the Helm chart creates, what a node needs, how it compares with gVisor, and what to check when a pod does not start."
pubDate: 2026-11-19
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 5
---

An attacker runs code in one container and exploits a bug in the node's kernel. Every other container that `runc` started on that node runs on the same kernel ([Multi-tenancy](https://v1-37.docs.kubernetes.io/docs/concepts/security/multi-tenancy/#sandboxing-containers)), so the attacker is now underneath all of them.

Kata Containers gives each pod a kernel of its own. It is a low-level runtime that starts one virtual machine (VM) for each pod and runs the pod's containers inside it, on a guest kernel. The same bug then gives the attacker one pod's guest, and the hypervisor still stands between that guest and the node ([threat model](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/threat-model/threat-model.md)).

`uname -r` shows the difference. Under `runc` it prints the node's version in every pod. In a pod with `runtimeClassName: kata-qemu-runtime-rs`, "The kernel version printed is the Kata guest kernel, normally different from the host kernel" ([installation](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/installation.md)).

The Certified Kubernetes Security Specialist (CKS) curriculum named Kata Containers until v1.29. Today it is implied by the curriculum, under "sandboxed containers". [The overview](/blog/kubernetes-security-tools-and-the-cks/) maps the series. Where [seccomp](/blog/inside-seccomp-on-kubernetes/) filters a container's syscalls at the host kernel and [gVisor](/blog/inside-gvisor/) answers them in user space, Kata hands them to a second Linux kernel. This post follows a pod from its `RuntimeClass` to a process in a guest, for three readers:

- **Platform teams** who have to decide which nodes can run it, which hypervisor to use and what each pod costs.
- **CKS candidates** who need to recognize a VM-based sandbox, read its `RuntimeClass` and find out why a pod does not start.
- **Application teams** whose pod moves to a Kata `RuntimeClass` and who want to know what changes inside it.

Everything below was read from Kata Containers `4.5.0`, gVisor `release-20261228.0`, containerd `v2.4.4` and Kubernetes `v1.37.4`; the full list is at the end.

## Where the CKS puts it

Kata Containers falls under the same curriculum line as gVisor, in the domain Minimize Microservice Vulnerabilities (20% of the exam), and [Inside gVisor](/blog/inside-gvisor/#where-the-cks-puts-it) has the full line and its history. The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for Kata. The pages a candidate can open are under `kubernetes.io/docs/`: [Runtime Class](https://v1-37.docs.kubernetes.io/docs/concepts/containers/runtime-class/), "Sandboxing containers" in Multi-tenancy, and [Pod Overhead](https://v1-37.docs.kubernetes.io/docs/concepts/scheduling-eviction/pod-overhead/). The Pod Overhead example is a `kata-fc` `RuntimeClass` with `120Mi` and `250m` of overhead. The curriculum names no hypervisor and no handler: a candidate works with the `RuntimeClass` object.

## Where the virtual machine sits

For a pod with a Kata `RuntimeClass`, containerd starts `containerd-shim-kata-v2`, one process per pod, where it would start the `runc` shim. The shim reads a TOML file, starts a virtual machine monitor (VMM) and passes every later request for that pod to an agent inside the guest ([architecture](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/README.md)).

![One node. The kubelet calls containerd over the Container Runtime Interface (CRI), and containerd starts the shim at runtime_path. The host side of one pod holds containerd-shim-kata-v2, virtiofsd, QEMU and the pod network namespace, where two TC filters join eth0 and tap0_kata. The virtual machine holds kata-agent, two containers, the guest kernel and the guest image. The shim reaches the agent with ttRPC over vsock, virtiofsd shares files over virtio-fs, and packets cross virtio-net. The host kernel below has KVM at /dev/kvm and the vhost_vsock and vhost_net modules.](./images/kata-where-it-sits.svg)

*One pod on a Kata node: three host processes, one VM and a guest kernel between the containers and the host kernel.*

- **The shim.** `4.5.0` ships two implementations under one binary name. "Since the 4.0.0 release `runtime-rs` is the default and recommended choice. The Go runtime is still shipped and supported, but **deprecated**" (installation). The Rust shim is in `/opt/kata/runtime-rs/bin/` and the Go shim in `/opt/kata/bin/`.
- **The VMM.** QEMU, Cloud Hypervisor and Firecracker are separate processes that the shim starts, and Dragonball runs inside the Rust shim's own process ([hypervisors](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/hypervisors.md)). The chart's `defaultShim` is `qemu-runtime-rs` on all four architectures it lists.
- **The guest kernel.** A Linux kernel the project builds, pinned at `v6.18.62` in [`versions.yaml`](https://github.com/kata-containers/kata-containers/blob/4.5.0/versions.yaml).
- **The guest image.** A root filesystem that holds systemd and the agent. It is not the workload's image. For QEMU under `runtime-rs` on x86-64 and arm64 it is a compressed EROFS image attached as a `virtio-blk-pci` device ([`Makefile`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/runtime-rs/Makefile)).
- **The agent.** systemd starts `kata-agent` in the guest, and "Only a single agent process is run for each VM created". The shim calls it with ttRPC over a vsock, on port `1024` ([`default.rs`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/libs/kata-types/src/config/default.rs)).

**Files.** Without a block-based snapshotter, the container's root filesystem is a directory on the host that the guest mounts through virtio-fs. For that, "the runtime starts one `virtiofsd` daemon (that runs in the host context) for each VM created" ([storage](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/storage.md)).

**Packets.** The CNI plugin sets up the pod's network namespace as it does for any pod, with a veth named `eth0`. Kata creates a TAP device for the VM, `tap0_kata`, and two TC filters that redirect traffic between the two ([networking](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/networking.md)).

## One pod, one virtual machine

"Kata Containers represents a Kubelet pod as a VM" ([Kubernetes support](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/kubernetes.md)). containerd marks each request with the annotation `io.kubernetes.cri.container-type`. For a pod sandbox the shim starts a VM. For a container it calls the agent of the VM that already exists.

Inside the guest, the agent builds each container the way `runc` does on a host: the guest kernel creates the namespaces and cgroups (architecture). The VM is the boundary around the pod. The containers of one pod share the guest kernel, as they would share the host kernel under `runc`. Three settings in a pod manifest change meaning:

- **`seccompProfile`.** `disable_guest_seccomp` is `true` in the defaults of both runtimes, and the configuration file says what that does: "If set to true, seccomp is not applied within the guest". The profile a pod asks for ([What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets)) is not passed to the agent. With `false`, it is passed and the agent applies it.
- **`privileged: true`.** "The container runs with elevated capabilities within the guest" ([limitations](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/Limitations.md)). The chart sets `privileged_without_host_devices = true` in containerd's entry for every handler, so the host's devices are not passed into the VM.
- **`hostNetwork: true`.** It "is not supported" (limitations).

## How a pod starts

The path from the kubelet to the first process crosses five actors.

![A sequence across the kubelet, containerd, the Kata shim, QEMU and kata-agent in the guest. The nine numbered arrows are the nine steps listed below, from RunPodSandbox with the handler to WaitProcess on the agent over vsock port 1024.](./images/kata-pod-start-sequence.svg)

*From `RunPodSandbox` to a process in the guest. Steps 1 to 6 happen once per pod, steps 7 to 9 once per container.*

1. The kubelet resolves `runtimeClassName` to a handler and sends it with `RunPodSandbox`.
2. containerd looks the handler up in its runtimes table and starts the shim at `runtime_path`, with the `ConfigPath` option.
3. The shim loads the TOML file and its `config.d` drop-ins, and sizes the VM from annotations containerd puts on the sandbox, such as `io.kubernetes.cri.sandbox-cpu-quota` and `io.kubernetes.cri.sandbox-memory`.
4. The shim starts the VMM with the guest kernel, the guest image and the virtio devices for files, packets and the vsock.
5. The guest boots and systemd starts `kata-agent`.
6. The shim dials the agent on vsock port `1024`, retrying for up to ten seconds by default, and calls `CreateSandbox`.
7. The kubelet creates and starts each container through containerd, which calls the same shim.
8. The shim calls `CreateContainer` and `StartContainer` on the agent.
9. `ReadStdout` and `ReadStderr` carry the process's output back to the host. When both streams end, the shim calls `WaitProcess` for the exit code.

## How the virtual machine is sized

Each handler has its own configuration file, and the chart passes its path to the shim as `ConfigPath`. For `kata-qemu-runtime-rs`:

```text
/opt/kata/share/defaults/kata-containers/runtime-rs/runtimes/qemu-runtime-rs/
  configuration-qemu-runtime-rs.toml
```

The shim then applies every `.toml` file in the `config.d/` directory next to it, in alphabetical order ([runtime configuration](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/runtime-configuration.md)).

The settings that size the VM, with the values the `runtime-rs` [`Makefile`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/runtime-rs/Makefile) substitutes for QEMU at `4.5.0`:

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

With `sandbox_cgroup_only`, the pod's Kata processes on the host run in the pod's cgroup, the VMM included. With `static_sandbox_resource_mgmt`, the shim fixes the VM's size before boot ([sizing](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/how-to/how-to-size-sandbox-overhead-runtime-rs.md)):

- **No limits on any container.** The VM gets `default_vcpus` and `default_memory`: 1 vCPU and 2048 MiB.
- **CPU and memory limits.** `vm_vcpus` is the sum of the CPU limits plus `overhead_vcpus`, rounded up. `vm_memory` is the sum of the memory limits plus `overhead_memory`. Limits of 1.5 CPUs and `600Mi` give 2 vCPUs and 632 MiB.
- **One limit only.** "once any limit exists, overhead logic applies to both dimensions". A pod with a CPU limit and no memory limit gets a guest with `0 + overhead_memory`, which is 32 MiB on these defaults.

The same document says workload CPU and memory limits "**must** be set".

A pod without limits can ask for another size with two [pod annotations](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/pod-annotations.md), `default_vcpus` and `default_memory`, under the prefix `io.katacontainers.config.hypervisor.`. The shim accepts a hypervisor annotation only when `enable_annotations` lists its name. Both are on the default list in the `Makefile`. Once a limit exists, the sizing above overwrites both.

## What the chart adds to the cluster

The project's installer is the `kata-deploy` Helm chart. It "creates one `RuntimeClass` per enabled shim" (installation). A `RuntimeClass` maps the name in the pod to a containerd handler. Admission copies its `overhead` into the pod's `spec.overhead` and merges its `nodeSelector` into the pod's own ([RuntimeClass, from the object to the handler](/blog/inside-gvisor/#runtimeclass-from-the-object-to-the-handler)).

For `qemu-runtime-rs` the [template](https://github.com/kata-containers/kata-containers/blob/4.5.0/tools/packaging/kata-deploy/helm-chart/kata-deploy/templates/runtimeclasses.yaml) produces the object below, written out by hand from the template and the default values:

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

- **`handler`** equals the name: `kata-` plus the shim. On each node, `kata-deploy` writes a containerd entry with the same name, with `runtime_type`, `runtime_path` and `options.ConfigPath`. The entry goes into a drop-in named `kata-deploy.toml`, whose directory depends on the containerd version and the distribution ([`config.rs`](https://github.com/kata-containers/kata-containers/blob/4.5.0/tools/packaging/kata-deploy/binary/src/config.rs)):
  - **2.2 or newer, with a `config.toml` that imports `/etc/containerd/conf.d/*.toml`** as the default configuration of `v2.4.4` does: `/etc/containerd/conf.d/`.
  - **2.0 or 2.1, or no such import:** `/opt/kata/containerd/config.d/`, and `kata-deploy` adds the file to the `imports` of `config.toml`.
  - **k3s and RKE2:** `config.toml.d/` or `config-v3.toml.d/` in the distribution's own containerd directory. The install fails if the rendered `config.toml` does not import that directory.
- **`overhead.podFixed`** is `320Mi` and `250m` for the two QEMU classes of a default install, and `130Mi` and `250m` for the other six. The template's table has 27 entries, up to `10240Mi` for the `qemu-nvidia-gpu` shims.
- **`scheduling.nodeSelector`** names two labels. A dispatcher Job, which the chart runs as a Helm hook, sets `katacontainers.io/kata-runtime` to `false` on a node before the node's install Job starts. It sets `true` only when three things hold:
  - the install Job has succeeded;
  - the node is `Ready` again;
  - the node's `status.runtimeHandlers` lists a handler the release installed.

The default [`values.yaml`](https://github.com/kata-containers/kata-containers/blob/4.5.0/tools/packaging/kata-deploy/helm-chart/kata-deploy/values.yaml) defines eight shims, so a default install creates eight classes:

- **For `amd64`, `arm64`, `s390x` and `ppc64le`:** `kata-qemu-runtime-rs` and `kata-qemu`.
- **For `amd64` only:** `kata-clh-runtime-rs`, `kata-clh`, `kata-dragonball`, `kata-clh-azure-runtime-rs`, `kata-clh-azure` and `kata-openvmm-azure-runtime-rs`.

"For a general-purpose deployment, start with `kata-qemu-runtime-rs`" ([RuntimeClass guide](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/kata-deploy-runtimeclasses.md)).

No class named `kata` exists unless `runtimeClasses.createDefault` is `true`. Even then, `defaultShim` "does not choose the runtime for pods that omit `runtimeClassName`".

`podFixed` and `overhead_memory` are two budgets. Kata adds `overhead_memory` to the guest's memory. Kubernetes counts `podFixed` on top of the pod's containers. [The same section of Inside gVisor](/blog/inside-gvisor/#runtimeclass-from-the-object-to-the-handler) says how it reaches requests and limits. `podFixed` has to cover the guest-side overhead and the host processes, "while Kata `overhead_*` accounts for the guest-side part only" (sizing).

![One container with a 600Mi memory limit under kata-qemu-runtime-rs, as two bars of equal width. The pod cgroup's limit is the container limit plus podFixed, 920Mi. The VM is the limit plus overhead_memory, 632 MiB, which leaves 288Mi for QEMU itself, the shim and virtiofsd. With no limit on any container the VM gets default_memory, 2048 MiB.](./images/kata-pod-memory-budget.svg)

*Two budgets for one pod: the cgroup limit Kubernetes computes and the VM size Kata computes.*

A comment in the template says why the QEMU shims declare `320Mi` and not `160Mi`. On `aarch64`, QEMU's own memory is about `160Mi` before any guest memory. There "a 160Mi overhead lets the VMM get OOM-killed for small-memory-limit pods".

## What a node needs

"Kata Containers runs on bare metal, or inside a VM that has nested virtualization enabled" (installation). On x86-64 the CPU has to expose Intel VT-x or AMD-V, and the node needs `/dev/kvm`. On a cloud instance, itself a VM, the provider has to expose those extensions. On hosts backed by the Microsoft Hypervisor the device is `/dev/mshv`, which the `clh-azure` classes use.

The install Job also loads kernel modules. On x86-64 it requires `vhost` and `vhost_net`. A QEMU shim also needs `vhost_vsock`: "QEMU is the only shim that talks to the guest through the host's /dev/vhost-vsock" ([`main.rs`](https://github.com/kata-containers/kata-containers/blob/4.5.0/tools/packaging/kata-deploy/binary/src/main.rs)). The installation document asks for Kubernetes v1.22 or newer and recommends containerd `v2.1.x` or newer.

`kata-runtime check` tests one host. It ships with the deprecated Go runtime, so only a node with a Go shim has it. Its Rust counterpart is `kata-ctl check all` ([`kata-ctl`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/tools/kata-ctl/README.md)), which `kata-deploy` installs only with `debug: true`.

## Kata and gVisor

Both projects put a second kernel between a container and the host kernel. The Kubernetes documentation names the pair without naming the projects: "Virtual machines and userspace kernels are two popular approaches to sandboxing."

- **The boundary.** Kata's is the hardware virtualization interface, "a second layer of isolation on top of those provided by traditional-containers" ([threat model](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/threat-model/threat-model.md)). gVisor's is a process: "an application kernel that implements a Linux-like interface" ([README](https://github.com/gvisor/gvisor/blob/release-20261228.0/README.md)).
- **The kernel the workload sees.** In Kata it is a Linux kernel built with only the services a container workload needs ([guest assets](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/architecture/guest-assets.md)). gVisor has only what it implements: "if a kernel feature isn't reimplemented in gVisor, then the sandboxed workload cannot use it" ([introduction](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/intro_to_gvisor.md)).
- **The pod's seccomp profile.** Kata drops it by default. gVisor loads it inside the sandbox: `--oci-seccomp` defaults to `true` ([`flags.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/config/flags.go)).
- **What the node needs.** Kata needs hardware virtualization, nested when the node is a VM. gVisor's default platform, `systrap`, "does not require virtualization support from the host" (introduction).
- **Resources.** A Kata VM gets its vCPUs and memory before boot, and its class charges a `podFixed`. gVisor's [performance guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/performance.md) says "there are no changes to the fundamental resource model".

Neither project publishes a figure that compares the two.

## In production

Two decisions come first: how Kata reaches the nodes and how each VM is sized.

**How it is installed.** The installation document gives one command, shown with the version pinned:

```bash
CHART="oci://ghcr.io/kata-containers/kata-deploy-charts/kata-deploy"
helm install kata-deploy "${CHART}" --version 4.5.0
```

`deploymentMode` defaults to `job`: the dispatcher Job creates one install Job per selected node. That Job loads the kernel modules, checks the host, copies the artifacts to `/opt/kata`, writes the containerd drop-in and restarts the container runtime. Then it exits: "there is **no always-on component**" ([Helm configuration](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/helm-configuration.md)). The restart "makes the node NotReady for a moment" (`values.yaml`). `job.parallelism` (default `100`) caps how many nodes do it at once.

A node that joins later has no Kata, because the dispatcher runs only on `helm install`, `helm upgrade` and `helm uninstall`. Run `helm upgrade --reuse-values` after adding nodes, or set `job.reconcile.enabled` to `true` (default `false`) for a `CronJob` that installs new nodes on a schedule.

`deploymentMode: daemonset` keeps the older behavior: a privileged pod on every node for the life of the release.

**The configuration that matters.** Change settings with a drop-in, not in the base file: `shims.<shim>.dropIn` in the chart becomes `config.d/50-user-overrides.toml` for that shim.

On a cluster with more than one architecture, give the `amd64`-only shims a `runtimeClass.nodeSelector`. "RuntimeClasses are cluster-wide and do not schedule by architecture" (`values.yaml`), so a `kata-clh` pod can land on an `arm64` node that has no such handler.

By default a pod author can set guest kernel parameters: `kernel_params` is on the default `enable_annotations` list, and `kata-deploy` has containerd forward the annotations on that list. On a cluster with tenants, narrow the list in the same drop-in. A list in a drop-in replaces the default one. This one, for a QEMU shim, keeps only the two size annotations:

```toml
[hypervisor.qemu]
enable_annotations = ["default_vcpus", "default_memory"]
```

**What it costs.** Each pod is charged the class's `podFixed`. The project says it cannot ship one correct value, because the real overhead depends on the hypervisor, the file sharing and the image (sizing). Its rough measure of the host side is the pod cgroup's `memory.current` minus the nominal VM size. Each pod boots a kernel before its first container starts. The project's documents at `4.5.0` give no start time in seconds, only a ranking: "Fastest startup time" goes to Dragonball and Firecracker ([virtualization](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/virtualization.md)).

**What it cannot do.** The limitations document lists what a pod loses, and a design document adds the last item:

- `hostNetwork`, and joining another container's network namespace.
- `volumeMounts[].subPath`: it "is not supported by Kata Containers at the moment".
- `checkpoint` and `restore`.
- Host devices in a privileged container.
- `inotify` events on host files shared through virtio-fs. A workaround covers ConfigMap and Secret mounts of at most eight files and 1 MB ([inotify](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/design/inotify.md)).

Kata also leaves the host kernel in the path. The VMM is a host process that makes syscalls and uses KVM, and with KVM all VMs "share the same host kernel" (threat model). Cloud Hypervisor, Firecracker and Dragonball run under their own seccomp filter by default. QEMU does not, except in the NVIDIA configurations ([seccomp](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/how-to/how-to-use-seccomp-with-runtime-rs.md)).

A tool that reads syscalls from the host kernel, such as Falco ([Inside Falco](/blog/inside-falco/)), sees the calls of the shim, the VMM and `virtiofsd`, and not the workload's. A file the workload opens on a shared directory reaches the host as a request that `virtiofsd` serves.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# From a workstation: the classes and their handlers.
kubectl get runtimeclass

# The nodes that may run Kata pods, and those that failed the install.
kubectl get nodes -l katacontainers.io/kata-runtime=true
kubectl get nodes -l kata-deploy-job-dispatcher/result=failed

# The handlers the container runtime on one node reports.
kubectl get node <node> -o jsonpath='{.status.runtimeHandlers[*].name}'

# The dispatcher's reason for a failed node: an Event on the Node, kept in "default".
kubectl get events -n default --field-selector involvedObject.kind=Node

# The kubelet's events for a pod that does not start.
kubectl describe pod <pod>

# A running pod: the overhead admission copied in, then the guest kernel.
kubectl get pod <pod> -o jsonpath='{.spec.overhead}'
kubectl exec <pod> -- uname -r

# On the node: is hardware virtualization there.
ls -l /dev/kvm

# The merged containerd configuration, drop-ins included: is the handler in it.
containerd config dump | grep '<handler>'

# Can this host run Kata. Installed only with a Go shim (qemu, clh, clh-azure).
/opt/kata/bin/kata-runtime check

# The runtime-rs shim's log, written to journald as "kata".
journalctl -q -o cat -a -t kata
```

- **`helm install` fails and names a node.**
  - On x86-64 the per-node Job fails in its `load-kernel-modules` stage, before it copies any artifact. Its message carries `neither /dev/kvm nor /dev/mshv is present`.
  - The same reason is on the `Node`: an Event with reason `JobFailed`, and the annotation `kata-deploy-job-dispatcher/error`. On a cloud instance, check the instance type for nested virtualization.
- **The API server rejects the pod.**
  - The message from the `RuntimeClass` admission plugin names the reason:
    ```text
    pod rejected: RuntimeClass "<name>" not found
    pod rejected: Pod's Overhead doesn't match RuntimeClass's defined Overhead
    ```
  - `not found`: the pod names a class the chart did not create, such as `kata` with `createDefault: false`.
  - `Pod's Overhead doesn't match`: the manifest sets its own `overhead` and the value differs from the class's. Remove the field, and admission fills it in.
- **The pod stays `Pending`.**
  - The class's `nodeSelector` asks for `katacontainers.io/kata-runtime=true` and no node with room carries it. A node added after the last `helm upgrade` has no such label.
  - The scheduler adds `podFixed` to the requests: `320Mi` more for a QEMU class.
- **The pod is scheduled and no sandbox is created.**
  - The kubelet records a `Warning` event with reason `FailedCreatePodSandBox`. Its message names the cause.
  - `no runtime for "<handler>" is configured`: containerd on that node has no entry for the handler. The `RuntimeClass` was created by hand, or an `amd64`-only class was used on another architecture.
  - `failed to resolve runtime path` and `invalid custom binary path`: the entry exists and the file at its `runtime_path` does not ([`shim_manager.go`](https://github.com/containerd/containerd/blob/v2.4.4/core/runtime/v2/shim_manager.go)). A node rebuilt in place under the same `Node` object is one case. The reconcile `CronJob` skips it, and a `helm upgrade` checks the host again.
- **A pod with a CPU limit and no memory limit cannot run its workload.**
  - Its VM has 32 MiB of memory on the QEMU defaults, "which is almost certainly too small to run a real workload" (sizing).
  - Set both limits on every container.
- **The sandbox fails after the shim starts.**
  - The `runtime-rs` shim logs to journald as `kata`, the Go shim to the containerd log ([Developer Guide](https://github.com/kata-containers/kata-containers/blob/4.5.0/docs/Developer-Guide.md)).
  - `vsock: failed to connect to`: the VMM started and the agent did not answer in time. The shim retries the dial until `reconnect_timeout_ms` runs out.
  - That timeout is `3000` in the file. The code raises it to `10000` ([`sock`](https://github.com/kata-containers/kata-containers/blob/4.5.0/src/runtime-rs/crates/agent/src/sock/mod.rs)) because "tiny CPU allocations can make early guest boot/agent startup exceed 3s on loaded nodes".
  - For guest logs, install the chart with `debug: true`. It adds a `kata-<shim>-debug` class per shim, and only that class carries the guest debug settings. Set the pod's `runtimeClassName` to that class and reproduce.
  - Where a Go shim is installed, `kata-collect-data.sh` gathers what the project asks for in an issue.

## Where each reader goes next

The next step depends on what the reader has to decide.

- **Platform teams.** Check `/dev/kvm` on one node of every pool before installing the chart. A sandbox encrypts nothing on the network. For traffic between nodes, read [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/).
- **CKS candidates.** Practice writing a `RuntimeClass` with `handler`, `overhead` and `scheduling` from the Runtime Class and Pod Overhead pages. Then move to pod-to-pod encryption in the same domain: [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/).
- **Application teams.** Set both limits and drop `hostNetwork` and `subPath` before moving a pod to a Kata class. Where the nodes cannot run VMs, read about the sandbox that needs no virtualization: [Inside gVisor](/blog/inside-gvisor/).

The names in this post were checked against Kata Containers `4.5.0` and its `kata-deploy` chart, gVisor `release-20261228.0`, containerd `v2.4.4`, Kubernetes `v1.37.4` and the Kubernetes v1.37 documentation on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. No Kata binary was run and the chart was not rendered. Two programs read the chart's files: a script that counts the entries of its overhead table, and `yq`, which listed each shim's architectures from `values.yaml`. If Kata behaves differently from what is described, I'd like to hear about it in the project's [Slack workspace](https://katacontainers.slack.com/) or its [issue tracker](https://github.com/kata-containers/kata-containers/issues).
