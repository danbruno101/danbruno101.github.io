---
title: "Inside gVisor"
description: "How gVisor puts a kernel written in Go between a pod and the host: the Sentry and the Gofer, the systrap and KVM platforms, the 385 entries of the syscall table, the host syscalls the Sentry itself may make, RuntimeClass and the containerd handler behind it, runsc's configuration, and what to check when a sandboxed pod does not start."
pubDate: 2026-12-28T16:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 4
---

A pod with `runtimeClassName: gvisor` lands on a node whose containerd has no `runsc` handler. Its containers stay in `ContainerCreating`, and the kubelet repeats one event with the reason `FailedCreatePodSandBox`. The message, put together here from the format strings in the kubelet, gRPC and containerd:

```text
Failed to create pod sandbox: rpc error: code = Unknown desc = unable to get
OCI runtime for sandbox "<id>": no runtime for "runsc" is configured
```

The opposite case makes no noise. A pod that sets no `runtimeClassName` gets the container runtime's default handler, `runc` in containerd's default configuration, and the host kernel runs every syscall the pod makes.

gVisor is "an application kernel" written in Go that runs in user space ([README](https://github.com/gvisor/gvisor/blob/release-20261228.0/README.md)). Its low-level runtime, `runsc`, starts one such kernel per pod, and that kernel answers the pod's syscalls in place of the host's.

gVisor is implied by the curriculum of the Certified Kubernetes Security Specialist (CKS) exam: "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)". [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. Three of them work on syscalls: seccomp filters them ([Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/)), gVisor intercepts them and Falco observes them ([Inside Falco](/blog/inside-falco/)). This post follows a syscall that the host kernel never runs, and the path from a pod's `runtimeClassName` to the process that answers it, for three readers:

- **Platform teams** who install `runsc` on a node pool, wire it into containerd and decide which workloads pay for a sandbox.
- **CKS candidates** who have to create a `RuntimeClass` and make a pod use it, with `kubernetes.io` open.
- **Application teams** whose container gets `ENOSYS` under gVisor from a call that works under runc.

Everything below was read from gVisor `release-20261228.0`, Kubernetes `v1.37.4` and containerd `v2.4.4`; the full list of sources is at the end.

## Where the CKS puts it

The curriculum v1.37 puts sandboxing under Minimize Microservice Vulnerabilities, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)". The v1.29 curriculum named gVisor and Kata Containers in that place ([What changed since v1.29](/blog/kubernetes-security-tools-and-the-cks/#what-changed-since-v129)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) includes `kubernetes.io/docs/`, where [Runtime Class](https://v1-37.docs.kubernetes.io/docs/concepts/containers/runtime-class/) covers the API object and the pod field. `gvisor.dev` is not on the list. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that each node is reached with `ssh` and that `sudo -i` gives elevated privileges there. That matters because a handler is a table in a file on a node. The curriculum names no sandbox and no container runtime.

## A kernel between the pod and the host

Under runc a container is a process of the host, and the host kernel runs its syscalls. Under `runsc` the pod's processes exist only inside a second kernel, which is itself an ordinary process of the host.

![Two pods above the host Linux kernel. Left, a pod under runc: the application process makes every syscall to the host kernel, where a seccomp filter can refuse some of them. Right, a pod under runsc. Step 1: the platform traps each syscall of the application (under systrap, a seccomp trap and a SIGSYS signal) and hands it to the Sentry, one per pod, a kernel written in Go that holds the syscall table, netstack, the virtual filesystem and memory management. Step 2: the Sentry calls the host kernel through its own seccomp filter, which allows 82 host syscalls. A Gofer process, one per container, owns the container's files and passes file descriptors to the Sentry over LISAFS. No syscall of the application is executed by the host kernel.](./images/gvisor-where-it-sits.svg)

*One pod under runc, one under `runsc`, and what each asks of the host kernel.*

A gVisor sandbox is a set of host processes ([architecture overview](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/README.md)):

- **The Sentry**, one per sandbox, and a pod is one sandbox. It implements "system calls, signal delivery, memory management and page faulting logic, the threading model, and more". On the node it shows as `runsc-sandbox ... boot`. Its binary is `gvisor_sentry`, in the `gvisor-bin/` directory next to `runsc`.
- **A Gofer**, one per container, shown as `runsc-gofer`. It owns the container's filesystem.
- **The application's code.** Under `systrap` it runs in stub processes that the Sentry controls. The process IDs the application sees come from the Sentry's own table.

The [security model](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/security.md) states the rule: "No system call is passed through directly to the host." A `getpid` is answered from the Sentry's own process table, and no host syscall is made. A `read` on a file may cause the Sentry to make a host syscall of its own, with arguments the Sentry chose. The consequence is in the same document: "all kernel features used by applications require an implementation within the Sentry".

That changes what seccomp means for the pod. `runsc` loads the pod's seccomp profile inside the sandbox (`--oci-seccomp`, default `true`): the Sentry enforces it on the container's tasks, and the host kernel never holds it. The filter the host kernel does enforce belongs to the Sentry, and the pod's manifest does not change it.

## How a syscall reaches the Sentry

A platform is the mechanism that stops the application's syscall before the host kernel runs it and hands it to the Sentry. `--platform` selects it, and the default is `systrap` ([`flags.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/config/flags.go)).

- **`systrap`.** The application's code runs in stub threads. Each one has a seccomp filter that answers every syscall with `SECCOMP_RET_TRAP`, so the kernel sends the thread `SIGSYS`. A signal handler in the stub tells the Sentry. The Sentry handles the call and resumes the thread ([`README.md`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/sentry/platform/systrap/README.md)). It needs no virtualization, so it works inside a virtual machine. seccomp is the trap here, not the policy.
- **`kvm`.** The Sentry acts "as both guest OS and VMM", with no virtualized hardware. It needs `/dev/kvm`. The [platform guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/platforms.md) recommends it on bare metal and `systrap` inside a virtual machine.
- **`ptrace`.** Still in the tree. The guide calls it "no longer supported".
- **`auto`.** `runsc` picks a platform the host can run.

The tree also registers `slimvm` on x86-64, which the documentation at this release does not describe.

## What the Sentry may ask of the host

The Sentry runs under its own seccomp filter, an allow-list in [`runsc/boot/filter/config`](https://github.com/gvisor/gvisor/tree/release-20261228.0/runsc/boot/filter/config). The package comment gives the reason: "to prevent prohibited syscalls in case it's compromised".

![Two stacked bars on one scale. First bar, what an application can call: the 385 entries of the Sentry's amd64 syscall table, 228 full (read, openat, mmap, execve, socket), 68 partial (clone3, ptrace, bpf, io_uring_setup) and 89 unimplemented (userfaultfd, kexec_load, perf_event_open). Second bar, what the Sentry may call on the host: 82 syscalls in its own seccomp filter, 57 in the base list, 16 added for directfs and 9 for systrap, the control socket and the network link. execve, socket, connect, bind, open, mount and bpf are in none of these lists.](./images/gvisor-syscall-table-chart.svg)

*Counted for this post from the source at `release-20261228.0`. The Sentry offers an application more syscalls than it may make itself.*

A script read the rule lists as text and counted syscall names for x86-64 under the defaults (`systrap`, netstack, `directfs`):

- **57 in the base list**, among them `read`, `write`, `futex`, `mmap`, `ioctl` and `clone`. Many are limited to some argument values: `clone` only with the flags that create a thread.
- **16 more for `directfs`**, file calls that start from an open file descriptor, such as `openat`, `mkdirat` and `renameat2`.
- **9 more** for the platform (`ptrace`, `wait4`), the control socket (`accept4`), signals to its own threads (`tgkill`) and the network link (`recvmmsg`, `sendmmsg`).

That is 82. `execve`, `socket`, `connect`, `bind`, `open` and `mount` are in none of the lists. A second rule set denies any new executable memory mapping. Host networking, GPU support and profiling each add rules. For each of them, and for `directfs`, the Sentry logs a warning that ends in `syscall filters less restrictive!`.

Two subsystems explain how a pod still has files and a network.

**Files.** The Gofer owns the container's filesystem and speaks the LISAFS protocol with the Sentry. The architecture overview still says 9P. LISAFS replaced it ([`pkg/lisafs`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/lisafs/README.md)). With `--directfs`, default `true`, the Gofer donates a file descriptor for each mount, and the Sentry operates on files below it with the 16 calls above. The rule for `openat` requires `O_NOFOLLOW`. With `--directfs=false` the Sentry cannot open files at all and the Gofer does every operation for it, which the [filesystem guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/filesystem.md) says "increases security but comes with a performance trade-off".

**Network.** The Sentry has its own TCP/IP stack, netstack. It "cannot open host sockets of its own". It is started with one `AF_PACKET` socket, and all traffic that is not loopback crosses that socket as raw packets ([networking guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/networking.md)). `runsc` copies the addresses and routes of the pod's `veth` device into netstack. `--network=host` switches to the host's stack, and loosens the filter.

## What a workload notices

A program under gVisor sees a Linux kernel that reports the release `4.19.0-gvisor` from `uname`, and a syscall table with gaps. `dmesg` reads the Sentry's log, not the host's. The Sentry makes the lines up on demand, so they differ from run to run. Quoted from gVisor's [quick start](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/containerd/quick_start.md):

```text
[   0.000000] Starting gVisor...
[   0.445958] Forking spaghetti code...
...
[   2.675603] Setting up VFS...
[   2.750186] Setting up FUSE...
[   2.789133] Ready!
```

The table is `AMD64` in [`linux64.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/sentry/syscalls/linux/linux64.go). A script counted its 385 entries by the function that builds each one:

- **228 are fully implemented.**
- **68 are partial**, each with a note in the table. `clone3`, `ptrace`, `bpf`, `seccomp` and `unshare` are here. So are `io_uring_setup` and `io_uring_enter`, which return `ENOSYS` unless `runsc` runs with `--iouring`, a flag its own help text marks `TEST ONLY`.
- **89 are unimplemented.** They return an error:
  - 59 return `ENOSYS`, among them `userfaultfd`, `fanotify_init`, `futex_waitv` and `io_uring_register`.
  - 22 check a capability first, such as `kexec_load`, `init_module` and `swapon`. Without the capability the caller gets `EPERM`, with it `ENOSYS`.
  - 8 return another errno: `perf_event_open` gets `ENODEV` and `name_to_handle_at` gets `EOPNOTSUPP`.

Numbers 337 to 423 have no entry, and a call to one of them returns `ENOSYS`. The generated page on [gvisor.dev](https://gvisor.dev/docs/user_guide/compatibility/linux/amd64/), fetched on 2026-12-28, agrees with the count: "Of 385 syscalls, 296 syscalls have a full or partial implementation."

The [compatibility page](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/compatibility.md) argues that the table understates what runs. The unimplemented part "is mostly comprised of alternatives to existing syscalls that gVisor does support". A language runtime that probes for `io_uring` falls back to another call. The same page lists what does not work:

- **Block devices.** No `ext4` or other block filesystem can be mounted inside the sandbox.
- **Resource limits between processes.** In-sandbox cgroups account and do not enforce. The limit that holds is the host cgroup around the whole sandbox.
- **`iptables`** is "only partially supported".
- **Device files** for custom hardware, apart from NVIDIA GPUs and TPUs.
- **KVM** from inside the sandbox.

For most unimplemented syscalls the Sentry also logs the first use. The line comes from the format string in [`compat.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/boot/compat.go), with the arguments replaced here by placeholders:

```text
Unsupported syscall <name>(<six arguments in hex>). It is likely that you can
safely ignore this message and that this is not the cause of any error. Please,
refer to https://gvisor.dev/c/linux/amd64/<name> for more information.
```

Under Kubernetes the shim points that log at a file in the pod's log directory on the node:

```text
/var/log/pods/<namespace>_<pod>_<uid>/gvisor.log
```

## RuntimeClass, from the object to the handler

A `RuntimeClass` is a cluster-scoped object in `node.k8s.io/v1` that maps a name to a handler string. The pod names the class, and the container runtime resolves the handler.

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: gvisor
handler: runsc
overhead:
  podFixed:
    cpu: 100m
    memory: 64Mi
scheduling:
  nodeSelector:
    sandbox.example.com/runtime: gvisor
  tolerations:
  - key: sandbox.example.com/runtime
    operator: Equal
    value: gvisor
    effect: NoSchedule
```

- **`handler`** is required and immutable, and has to be a DNS label. It is the name of a runtime in the container runtime's configuration, not the name of a binary.
- **`overhead.podFixed`** is what one pod of this class costs beyond its containers. The values above are placeholders: gVisor's documentation gives no figure.
- **`scheduling`** is for clusters where only some nodes have the handler. The [API type](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/api/node/v1/types.go) says why: "It is assumed that all handlers are available on every node". The label and the taint above are examples.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: nginx-gvisor
spec:
  runtimeClassName: gvisor
  containers:
  - name: nginx
    image: nginx
```

![Sequence across kube-apiserver, kubelet, containerd, the shim containerd-shim-runsc-v1 and runsc. 1: the RuntimeClass admission plugin reads the class, sets spec.overhead and merges nodeSelector and tolerations. With no such class the pod is refused. 2: the kubelet finds that class gvisor has handler runsc. 3: it calls CRI RunPodSandbox with runtime_handler runsc. 4: containerd looks up runtimes.runsc in its configuration. With no such table the pod gets a FailedCreatePodSandBox event. 5: containerd starts the shim binary. If it is not on the node the event says binary not installed. 6: the shim runs runsc create and runsc start. 7: runsc starts the Sentry for the pod and a Gofer for each container.](./images/gvisor-pod-start-sequence.svg)

*From `runtimeClassName` to a running sandbox, with the three places the path stops.*

**`kube-apiserver` (step 1).** The `RuntimeClass` admission plugin is in the default-on set ([`admission.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/plugin/pkg/admission/runtimeclass/admission.go)). On pod creation it does three things:

- It looks up the class. If there is none, the request fails with `pods "nginx-gvisor" is forbidden: pod rejected: RuntimeClass "gvisor" not found`, and no pod object exists.
- It copies `overhead.podFixed` into the pod's `spec.overhead`. A pod that arrives with a different `spec.overhead` is refused.
- It merges `scheduling.nodeSelector` into the pod's `nodeSelector` and appends the tolerations. A pod that sets a different value for one of the selector's keys is refused.

**The kubelet (steps 2 and 3).** `LookupRuntimeHandler` reads the class from the kubelet's own cache and returns its `handler`. A pod with no `runtimeClassName` resolves to the empty string. The kubelet passes the string in the Container Runtime Interface (CRI) call `RunPodSandbox`, as `runtime_handler`. On this path it does not check the string against the handlers the node reports in `status.runtimeHandlers`.

**containerd (steps 4 and 5).** `GetSandboxRuntime` ([`config.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/config/config.go)) replaces an empty handler with `default_runtime_name` and looks the name up in the `runtimes` table. The table entry names a `runtime_type`, and containerd derives the shim binary from its last two parts: `io.containerd.runsc.v1` is `containerd-shim-runsc-v1`, found on `PATH` or next to the `containerd` binary.

The Runtime Class page says a pod whose class does not exist or whose handler cannot run "will enter the `Failed` terminal phase". The code at `v1.37.4` does something else in both cases. A missing class refuses the pod at admission. A missing handler makes `RunPodSandbox` fail: the kubelet records `FailedCreatePodSandBox`, returns from the sync and tries again, and the pod stays `Pending`.

## The handler in containerd

The handler is a table in `/etc/containerd/config.toml`. Quoted from gVisor's [containerd guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/containerd/configuration.md):

```toml
version = 3
[plugins."io.containerd.cri.v1.runtime".containerd.runtimes.runc]
  runtime_type = "io.containerd.runc.v2"
[plugins."io.containerd.cri.v1.runtime".containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
[plugins."io.containerd.cri.v1.runtime".containerd.runtimes.runsc.options]
  TypeUrl = "io.containerd.runsc.v1.options"
  ConfigPath = "/etc/containerd/runsc.toml"
```

The last element of the table name, `runsc`, is the handler. The `RuntimeClass` name `gvisor` appears nowhere on the node.

The plugin name changed in containerd 2.0. The Runtime Class page on kubernetes.io still prints the 1.x form, `io.containerd.grpc.v1.cri`. That name belongs to a file that starts with `version = 2`. containerd `v2.4.4` accepts such a file and converts it when it starts ([`config.md`](https://github.com/containerd/containerd/blob/v2.4.4/docs/cri/config.md)). gVisor's shim needs containerd 2.0 or later.

`ConfigPath` names the shim's own file. Quoted from the same guide:

```toml
log_path = "/var/log/runsc/%ID%/shim.log"
log_level = "debug"
[runsc_config]
  debug = "true"
  debug-log = "/var/log/runsc/%ID%/gvisor.%COMMAND%.log"
```

Each key under `[runsc_config]` becomes a `runsc` flag: `platform = "kvm"` is `--platform=kvm`. Without `ConfigPath`, `runsc` runs with its defaults. The [production guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/production.md) says of `--debug` that it "is not necessary (and harms performance)", so the file above is for an investigation, not for a node pool.

## In production

Running gVisor is a node change first: a binary set, a containerd table and a restart of containerd on every node that takes sandboxed pods.

**Install.** gVisor "requires Linux 5.9+" on x86-64 or ARM64 ([installation](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/install.md)). The `runsc` package comes from the project's `apt` repository. The release tarball holds `runsc`, `containerd-shim-runsc-v1` and a `gvisor-bin/` directory of sidecar binaries. `runsc` looks for `gvisor-bin/` next to itself, so the three move together. Releases before 2026-07 had two binaries, and an install procedure written for them has to add the directory.

**The settings that matter.**

- **`platform`.** `kvm` on bare metal, `systrap` in a virtual machine. The production guide calls it "the highest-impact performance decision".
- **`directfs` and `network`.** Each default trades some isolation for speed in one direction and can be turned the other way.
- **`file-access-mounts`.** With the default `shared`, the sandbox keeps revalidating volumes against the host. `exclusive` caches, and fits a volume that nothing outside the sandbox writes to.
- **`pod_annotations = ["dev.gvisor.*"]`** on the containerd table passes gVisor's pod annotations through. Without mount hints such as `dev.gvisor.spec.mount.<name>.share: pod`, two containers that share a volume do not see each other's `inotify` events.

**What it costs.** The [performance guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/performance.md) separates two kinds of cost. Structural: the Sentry needs memory of its own, and every syscall crosses more layers of software. Implementation: subsystems such as the network stack are "not as optimized as more mature implementations". Its graphs were measured with the `ptrace` platform on a Debian 9 virtual machine, so they are not figures for `systrap`. The production guide gives the direction: "I/O-heavy" and "network-heavy" workloads degrade, and "CPU-bound" ones "see minimal or no overhead". It also says gVisor "should generally not be used to sandbox every application".

**What it cannot do.** The first three limits are the project's own, from its introduction.

- **Side-channel attacks on the CPU.** The [introduction](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/intro_to_gvisor.md) says they "need to be mitigated at the host kernel or hardware level".
- **An exploit inside the workload.** The attacker has whatever the pod was given.
- **A fault before the sandbox.** A containerd that starts the pod under runc is outside gVisor's reach.
- **A view of the pod's syscalls from the host kernel.** The Sentry answers them. gVisor has its own [runtime monitoring](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/runtime_monitoring.md) interface, and Falco `0.44.0` dropped its gVisor engine ([Inside Falco](/blog/inside-falco/)).
- **A guest Linux kernel.** A workload that needs one is a case for a virtual machine per pod, which is [Inside Kata Containers](/blog/inside-kata-containers/).

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# The classes in the cluster, with the handler each one names
kubectl get runtimeclass

# The class this pod asked for (empty means the default handler)
kubectl get pod <pod> -o jsonpath='{.spec.runtimeClassName}'

# Sandbox failures in the namespace, with the container runtime's message
kubectl get events --field-selector reason=FailedCreatePodSandBox

# The handlers this node's container runtime reports
kubectl get node <node> -o jsonpath='{.status.runtimeHandlers[*].name}'

# In the pod: gVisor's own kernel log, not the host's
kubectl exec <pod> -- dmesg

# On the node: the runsc table in containerd's merged configuration
containerd config dump | grep -A 4 'runtimes.runsc'

# On the node: containerd's log, which carries the shim's messages
journalctl -u containerd

# On the node: syscalls the Sentry reported as unsupported for this pod
grep 'Unsupported syscall' /var/log/pods/<namespace>_<pod>_<uid>/gvisor.log

# On the node: the sandboxes runsc knows under containerd's Kubernetes namespace
runsc --root /run/containerd/runsc/k8s.io list
```

- **The pod is refused with `pod rejected: RuntimeClass "gvisor" not found`.**
  - The class does not exist under that name. `runtimeClassName` takes the object's `metadata.name`, not its `handler`.
  - For a Deployment the refusal is a `FailedCreate` event on the ReplicaSet, and no pod appears.
- **`FailedCreatePodSandBox` with `no runtime for "runsc" is configured`.**
  - This node's containerd has no table of that name, or was not restarted after the file changed.
  - Another node may have it. Without `scheduling.nodeSelector` on the class, the scheduler does not know the difference.
  - gVisor's FAQ lists this case under an older containerd message, `RuntimeHandler "runsc" not supported`.
- **`FailedCreatePodSandBox` with `binary not installed "containerd-shim-runsc-v1"`.** The table exists and the shim is neither on `PATH` nor next to `containerd`.
- **`FailedCreatePodSandBox` with `runtimeclass.node.k8s.io "gvisor" not found`.** The class was deleted after the pod was admitted. The kubelet looks it up again each time it creates a sandbox.
- **The pod runs, and it is not clear under what.** `dmesg` in a gVisor container prints the Sentry's lines, beginning with `Starting gVisor...`.
- **A call fails with `ENOSYS`, or the program takes a slower path.**
  - The syscall is unimplemented, or it is `io_uring`. `gvisor.log` names most of them, once, at the first use.
  - For every call the program makes, set `strace = "true"` and a `debug-log` under `[runsc_config]`. The [debugging guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/debugging.md) says the file ending in `.boot` holds the trace.
- **The sandbox does not start and the event says little.** With a `debug-log`, the file ending in `.create` "may have the reason for the failure".
- **gVisor is slower than expected.** With `debug-log` set to a directory, gVisor logs a line that starts with `PERF:` for each host setting that costs performance. `--debug` is not needed for it.

## Where each reader goes next

The next step depends on whether the question is the node, the object or the workload.

- **Platform teams.** Put `runsc` on one node pool, label and taint it, and give the class a `scheduling` section before any pod uses it. For workloads that need a real guest kernel, compare the cost of a virtual machine per pod: [Inside Kata Containers](/blog/inside-kata-containers/#in-production).
- **CKS candidates.** Practise the two objects on any cluster: a `RuntimeClass` with a `handler`, a pod with `runtimeClassName`, then the admission refusal when the name is wrong. None of that needs `runsc` on a node. The same object selects the other sandbox of this series: [Inside Kata Containers](/blog/inside-kata-containers/).
- **Application teams.** Run the image under gVisor before depending on it, and read `gvisor.log` for the calls it reported. A seccomp profile in the manifest still applies inside the sandbox: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).

The names in this post were checked against gVisor `release-20261228.0`, Kubernetes `v1.37.4`, containerd `v2.4.4`, the `release-1.37` branch of `kubernetes/website`, and `gvisor.dev` as published on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. No `runsc` binary was run either: every block of `runsc` output or log text is quoted from the project. Two scripts ran in a container, on source text only. They counted the entries of the Sentry's syscall table and the host syscalls in the Sentry's seccomp rules. If gVisor behaves differently from what is described, I'd like to hear about it in `#gvisor` on CNCF Slack, or in `#sig-node` on Kubernetes Slack for `RuntimeClass`.
