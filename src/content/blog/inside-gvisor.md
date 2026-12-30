---
title: "Inside gVisor"
description: "How gVisor puts a kernel written in Go between a pod and the host: the Sentry and the Gofer, the 385 entries of the syscall table, the host syscalls the Sentry itself may make, what a pod's seccomp and AppArmor settings do under runsc, RuntimeClass and the containerd handler behind it, and what to check when a sandboxed pod does not start."
pubDate: 2026-11-16
updatedDate: 2026-12-30
series: "Securing Kubernetes end to end"
seriesOrder: 4
---

A team installs gVisor to run code it does not trust. One manifest leaves out `runtimeClassName`. The pod starts, no event mentions it, and the host kernel runs every syscall that code makes, as if gVisor were not there.

gVisor is "an application kernel" written in Go that runs in user space ([README](https://github.com/gvisor/gvisor/blob/release-20261228.0/README.md)). Its low-level runtime, `runsc`, starts one such kernel per pod, and that kernel answers the pod's syscalls in place of the host's. It does so only for a pod that asks. Any other pod gets the container runtime's default handler, `runc` in containerd's default configuration.

The opposite mistake is hard to miss: a pod asks for the class `gvisor`, whose handler is `runsc`, on a node where containerd has no such handler. Its containers stay in `ContainerCreating`, and the kubelet repeats one event with the reason `FailedCreatePodSandBox`:

```text
Failed to create pod sandbox: rpc error: code = Unknown desc = unable to get
OCI runtime for sandbox "<id>": no runtime for "runsc" is configured
```

That message is put together from the format strings in the kubelet, gRPC and containerd.

gVisor is implied by the curriculum of the Certified Kubernetes Security Specialist (CKS) exam, under "sandboxed containers". [The overview](/blog/kubernetes-security-tools-and-the-cks/) maps the series. In it, [seccomp](/blog/inside-seccomp-on-kubernetes/) filters syscalls and [Falco](/blog/inside-falco/) observes them. This post follows a syscall that the host kernel never runs, and the path from a pod's `runtimeClassName` to the process that answers it, for three readers:

- **Platform teams** who install `runsc` on a node pool, wire it into containerd and decide which workloads pay for a sandbox.
- **CKS candidates** who have to create a `RuntimeClass` and make a pod use it, with `kubernetes.io` open.
- **Application teams** whose container gets `ENOSYS` under gVisor from a call that works under runc.

Everything below was read from gVisor `release-20261228.0`, Kubernetes `v1.37.4` and containerd `v2.4.4`; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 puts sandboxing under Minimize Microservice Vulnerabilities, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)". The v1.29 line named gVisor and Kata Containers ([v1.29 curriculum](https://github.com/cncf/curriculum/blob/1e0dae4/old-versions/CKS_Curriculum_v1.29.pdf)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) includes `kubernetes.io/docs/`, where [Runtime Class](https://v1-37.docs.kubernetes.io/docs/concepts/containers/runtime-class/) covers the API object and the pod field. `gvisor.dev` is not on the list. A handler is a table in a file on a node. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that each task is done on a host reached with `ssh`, where `sudo -i` gives elevated privileges.

## A kernel between the pod and the host

Under runc a container is a process of the host, and the host kernel runs its syscalls. Under `runsc` the pod's processes exist only inside a second kernel, which is itself an ordinary process of the host.

![Two pods above the host Linux kernel. Under runc, every syscall of the application runs in the host kernel, where a seccomp filter can refuse some. Under runsc, the platform traps each syscall and hands it to the Sentry, which calls the host kernel through its own seccomp filter of 82 syscalls. A Gofer per container passes file descriptors to the Sentry over LISAFS.](./images/gvisor-where-it-sits.svg)

*One pod under runc, one under `runsc`, and what each asks of the host kernel.*

A gVisor sandbox is a set of host processes ([architecture overview](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/README.md)):

- **The Sentry**, one per sandbox, and a pod is one sandbox. On the node it shows as `runsc-sandbox ... boot`, and its binary is `gvisor-bin/gvisor_sentry`.
- **A Gofer**, one per container, shown as `runsc-gofer`. It owns the container's filesystem.
- **The application's code.** Under `systrap` it runs in stub processes that the Sentry controls.

The [security model](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/security.md) states the rule: "No system call is passed through directly to the host." A `getpid` is answered from the Sentry's own process table, with no host syscall. A `read` on a file may cause the Sentry to make a host syscall of its own. So "all kernel features used by applications require an implementation within the Sentry".

## How a syscall reaches the Sentry

A platform is the mechanism that stops the application's syscall before the host kernel runs it and hands it to the Sentry. `--platform` selects it, and the default is `systrap` ([`flags.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/config/flags.go)).

- **`systrap`.** The application's code runs in stub threads. Each one has a seccomp filter that answers every syscall with `SECCOMP_RET_TRAP`, so the kernel sends the thread `SIGSYS`. A signal handler in the stub tells the Sentry. The Sentry handles the call and resumes the thread ([`README.md`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/sentry/platform/systrap/README.md)). It needs no virtualization, so it works inside a virtual machine.
- **`kvm`.** The Sentry acts "as both guest OS and VMM", with no virtualized hardware. It needs `/dev/kvm`.
- **`ptrace`.** The [platform guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/platforms.md) calls it "no longer supported".
- **`auto`.** `runsc` takes `systrap` inside a virtual machine, for a pod that uses NVIDIA GPUs, and when `/dev/kvm` does not open ([`autoplatform.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/autoplatform/autoplatform.go)). Otherwise it takes `kvm`.

## What a workload notices

A program under gVisor sees a Linux kernel that reports the release `4.19.0-gvisor` from `uname`, and a syscall table with gaps. `dmesg` returns a buffer the Sentry invents, not the host's kernel log. It holds `Starting gVisor...`, ten lines drawn at random from a list in [`syslog.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/sentry/kernel/syslog.go), then `Ready!`.

The Sentry's own table is `AMD64` in [`linux64.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/sentry/syscalls/linux/linux64.go). It has 385 entries for x86-64, counted here by the function that builds each one ([`syscalls.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/sentry/syscalls/syscalls.go)):

- **228 are fully implemented.**
- **68 are partial.** `clone3`, `ptrace`, `bpf`, `seccomp` and `unshare` are here. So are `io_uring_setup` and `io_uring_enter`. They return `ENOSYS`, unreported, unless `runsc` runs with `--iouring`, a flag marked `TEST ONLY`.
- **89 are unimplemented.** They return an error, and only some of them leave a line in the Sentry's log:
  - 50 return a fixed error and report the call. For 48 the error is `ENOSYS`, among them `userfaultfd` and `futex_waitv`.
  - 22 check a capability first, such as `kexec_load` and `init_module`. A caller without it gets `EPERM` and no report. A caller with it gets `ENOSYS` and a report.
  - 17 return a fixed error and report nothing, among them `uselib` and `add_key`.

A report is one log line at the first use of the syscall. It comes from the format string in [`compat.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/boot/compat.go), with the arguments replaced here by placeholders:

```text
Unsupported syscall <name>(<six arguments in hex>). It is likely that you can
safely ignore this message and that this is not the cause of any error. Please,
refer to https://gvisor.dev/c/linux/amd64/<name> for more information.
```

Under Kubernetes the shim also sends these lines to a file on the node:

```text
/var/log/pods/<namespace>_<pod>_<uid>/gvisor.log
```

A line can also name an implemented syscall. For `ioctl`, `prctl` and a few others the Sentry reports once per command it does not support.

The [compatibility page](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/compatibility.md) says the unimplemented part "is mostly comprised of alternatives to existing syscalls that gVisor does support". The same page lists what does not work:

- **Block filesystems** such as `ext4`, mounted inside the sandbox.
- **Limits between processes.** In-sandbox cgroups account and do not enforce. The limit that holds is the host cgroup around the sandbox.
- **`iptables`**, which is "only partially supported".
- **Device files** for custom hardware, apart from NVIDIA GPUs and TPUs.
- **KVM** inside the sandbox.

## What the Sentry may ask of the host

The Sentry runs under its own seccomp filter, an allow-list in [`runsc/boot/filter/config`](https://github.com/gvisor/gvisor/tree/release-20261228.0/runsc/boot/filter/config). The [`filter`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/boot/filter/filter.go) package that installs it gives the reason: "to prevent prohibited syscalls in case it's compromised". A Sentry that makes a host syscall outside the list is killed, and the pod's containers go with it.

![Two stacked bars on one scale. What an application can call: the 385 entries of the Sentry's x86-64 syscall table, 228 full, 68 partial and 89 unimplemented. What the Sentry may call on the host: 82 syscalls, 57 in the base list, 16 added for directfs and 9 for systrap, the control socket and the network link.](./images/gvisor-syscall-table-chart.svg)

*Counted from the source at `release-20261228.0`.*

On x86-64 the filter allows 82 syscalls under the defaults: `systrap`, the Sentry's own TCP/IP stack (netstack), and `directfs`, which lets the Sentry open a container's files itself. The base list has 57 of them, and `directfs` adds 16.

The other nine are `ptrace`, `wait4`, `waitid`, `setpriority` and `rt_tgsigqueueinfo` for `systrap`, `accept4` for the control socket, `recvmmsg` and `sendmmsg` for the network link, and `tgkill` for signals to its own threads.

Many of the 82 are limited to some argument values: `clone` only with the flags that create a thread. `execve`, `socket`, `connect`, `bind`, `open` and `mount` are in none of the lists. A second rule set denies any new executable memory mapping.

`directfs`, host networking, GPU support and profiling each add rules, and for each the Sentry logs a warning that ends in `syscall filters less restrictive!`. Every pod with the defaults logs the one for `directfs`, which says `host filesystem enabled`: under Kubernetes the `directfs` rules are always the full set.

The filter is not the only confinement ([`sandbox.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/sandbox/sandbox.go)). `runsc` starts the Sentry in new cgroup, mount, IPC, PID and UTS namespaces, in the pod's network namespace and in an empty chroot. What `directfs` changes is the user namespace and the capabilities:

- **With `--directfs`, default `true`,** the Sentry stays in the user namespace `runsc` runs in, unless the pod has one of its own. It keeps five file capabilities, among them `CAP_DAC_OVERRIDE` and `CAP_CHOWN`, and `CAP_SYS_PTRACE` for `systrap`.
- **With `--directfs=false` and netstack** it runs in a new user namespace as uid and gid 65534, with no capabilities.

**Files.** The Gofer speaks the LISAFS protocol with the Sentry ([`pkg/lisafs`](https://github.com/gvisor/gvisor/blob/release-20261228.0/pkg/lisafs/README.md)). With `--directfs` the Gofer donates a file descriptor for each mount. The Sentry operates on files below it with the 16 calls that `directfs` adds to the filter, such as `openat` and `renameat2`. With `--directfs=false` the Sentry cannot open files at all and the Gofer does every operation for it.

**Network.** The Sentry "cannot open host sockets of its own". It is started with one `AF_PACKET` socket, and all traffic that is not loopback crosses that socket as raw packets ([networking guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/networking.md)). `runsc` copies the addresses and routes of the pod's `veth` device into netstack.

## What the pod spec still controls

Four settings of a pod behave differently under `runsc`.

- **`seccompProfile`.** `runsc` loads the profile inside the sandbox (`--oci-seccomp`, default `true`). The Sentry enforces it on the container's tasks, and the host kernel never holds it. `SCMP_ACT_LOG` writes `Syscall <n>: logged by seccomp` at debug level in the Sentry's log, and nothing in the host's audit log.
- **`appArmorProfile`.** `runsc` logs `AppArmor profile "<name>" is being ignored` and goes on ([`specutils.go`](https://github.com/gvisor/gvisor/blob/release-20261228.0/runsc/specutils/specutils.go)). No AppArmor profile confines the container, the container runtime's default included ([Inside AppArmor on Kubernetes](/blog/inside-apparmor-on-kubernetes/)).
- **SELinux.** A process label in the container's spec is fatal. `runsc` returns `SELinux is not supported: <label>` and the sandbox does not start ([FAQ](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/FAQ.md)). It can happen where SELinux is enabled and containerd runs with `enable_selinux = true`. The default is `false`.
- **`hostNetwork: true`.** The pod does not get the node's network. containerd leaves the network namespace out of the sandbox's spec. With the default `--network=sandbox`, `runsc` then starts the Sentry in a new, empty one.

## RuntimeClass, from the object to the handler

A `RuntimeClass` is a cluster-scoped object in `node.k8s.io/v1` that maps a name to a handler string. A class with these two fields is complete:

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: gvisor
handler: runsc
```

`handler` is required and immutable. It is the name of a runtime in the container runtime's configuration, not the name of a binary. A pod asks for the class by its `metadata.name`:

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

In a Deployment or another workload the field is `spec.template.spec.runtimeClassName`. It cannot be changed on a pod that exists, so a bare pod is deleted and created again.

Two more fields of the class are optional:

```yaml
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

- **`overhead.podFixed`** is what one pod of this class costs beyond its containers. The values above are placeholders: gVisor's documentation gives no figure. Kubernetes counts it in three places:
  - **The pod's requests.** It is always added, and the scheduler places the pod by the sum.
  - **The pod's limits.** It is added to the CPU or memory limit if at least one container, or the pod's own `spec.resources`, sets that limit ([`helpers.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/component-helpers/resource/helpers.go)).
  - **The pod's cgroup.** The kubelet caps it at the pod's limit only if every container sets that limit, init containers included, or `spec.resources` does ([`helpers_linux.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/kubelet/cm/helpers_linux.go)). If one container has no memory limit, the cgroup has none.
- **`scheduling`** is for a cluster where only some nodes have the handler. Without it, the class "is assumed to be supported by all nodes" ([API type](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/api/node/v1/types.go)). Where no node has the example label above, the pod stays `Pending` with a `FailedScheduling` event.

The Sentry runs inside the pod's cgroup ([resource model](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/resources.md)). If that cgroup has a memory limit and the class has no `overhead`, the Sentry's memory has to fit inside the containers' limits.

![Sequence in seven steps across kube-apiserver, kubelet, containerd, the shim and runsc: admission reads the class, the kubelet resolves the handler and calls RunPodSandbox, containerd looks up runtimes.runsc and starts the shim, the shim runs runsc, and runsc starts the Sentry and the Gofers. Three exits carry their messages: no such class at step 1, no such table at step 4, no shim binary at step 5.](./images/gvisor-pod-start-sequence.svg)

*From `runtimeClassName` to a running sandbox, with the three exits before `runsc` runs.*

**`kube-apiserver` (step 1).** The `RuntimeClass` admission plugin is in the default-on set ([`admission.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/plugin/pkg/admission/runtimeclass/admission.go)). It acts only when a pod is created, so a later change to the class does not reach the pods that exist. It does three things:

- It looks up the class. If there is none, the request fails and no pod object exists.
- It copies `overhead.podFixed` into the pod's `spec.overhead`, and refuses a pod that arrives with a different one.
- It merges `scheduling.nodeSelector` into the pod's `nodeSelector` and appends the tolerations. It refuses a pod that sets another value for one of the selector's keys.

The first refusal reads:

```text
pods "nginx-gvisor" is forbidden: pod rejected: RuntimeClass "gvisor" not found
```

**The kubelet (steps 2 and 3).** `LookupRuntimeHandler` reads the class from a cache and returns its `handler`. A pod with no `runtimeClassName` resolves to the empty string. The kubelet passes the string in the Container Runtime Interface (CRI) call `RunPodSandbox`, as `runtime_handler`. It does not check the string against the node's `status.runtimeHandlers`.

**containerd (steps 4 and 5).** The handler is the last element of a table name in containerd's configuration: `runtimes.runsc`, printed in [the next section](#the-handler-in-containerd). The class name `gvisor` appears nowhere on the node.

`GetSandboxRuntime` ([`config.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/config/config.go)) replaces an empty handler with `default_runtime_name` and looks the name up among the `runtimes` tables. With no table of that name, `RunPodSandbox` fails with the message at the top of this post. containerd then derives the shim binary from the last two parts of the table's `runtime_type`: `io.containerd.runsc.v1` is `containerd-shim-runsc-v1`. It looks on the `PATH` of the containerd process, then next to the `containerd` binary. When the shim is in neither place, the call fails with `binary not installed`.

**The shim and `runsc` (steps 6 and 7).** The shim runs `runsc create` and `runsc start`, which start the Sentry and the Gofers.

When a step after admission fails, the kubelet records `FailedCreatePodSandBox`, returns from the sync and tries again, and the pod stays `Pending`. The Runtime Class page says the pod "will enter the `Failed` terminal phase". The code at `v1.37.4` does not do that.

## The handler in containerd

gVisor's [containerd guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/containerd/configuration.md) gives the whole of `/etc/containerd/config.toml`:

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

The guide writes the block with `tee`, which replaces whatever configuration the node had. Such a node can take the `runsc` tables in a second file. When the main file sets no `imports`, containerd `v2.4.4` loads `/etc/containerd/conf.d/*.toml` ([`containerd-config.toml.5.md`](https://github.com/containerd/containerd/blob/v2.4.4/docs/man/containerd-config.toml.5.md)). The second file starts with a `version` of its own, which "can't be higher than the main config": `version = 3` next to the file above.

containerd reads the tables once, when its CRI plugin starts, so a new handler needs a restart. The node's `status.runtimeHandlers` then lists the handler even when its shim binary is missing ([`service.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/server/service.go)). The [quick start](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/containerd/quick_start.md) tests the binary with `ctr run --runtime io.containerd.runsc.v1`, with no `RuntimeClass`.

The Runtime Class page on kubernetes.io still prints the containerd 1.x plugin name, `io.containerd.grpc.v1.cri`. That name belongs to a file that starts with `version = 2`, and containerd `v2.4.4` converts such a file at start ([`config.md`](https://github.com/containerd/containerd/blob/v2.4.4/docs/cri/config.md)). gVisor's shim needs containerd 2.0 or later.

`ConfigPath` names the shim's own file. From the same guide:

```toml
log_path = "/var/log/runsc/%ID%/shim.log"
log_level = "debug"
[runsc_config]
  debug = "true"
  debug-log = "/var/log/runsc/%ID%/gvisor.%COMMAND%.log"
```

Each key under `[runsc_config]` becomes a `runsc` flag: `platform = "kvm"` is `--platform=kvm`. The [production guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/production.md) says of `--debug` that it "is not necessary (and harms performance)", so the file above is for an investigation.

## In production

gVisor is a node change first: a binary set, a containerd table and a containerd restart on every node that takes sandboxed pods.

**Install.** gVisor "requires Linux 5.9+" on x86-64 or ARM64 ([installation](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/install.md)). The `runsc` package comes from the project's `apt` repository. The release tarball holds `runsc`, `containerd-shim-runsc-v1` and a `gvisor-bin/` directory of sidecar binaries. `runsc` looks for `gvisor-bin/` next to itself, and a sidecar from another release panics when a release build of `runsc` starts it. Install and upgrade the three together. Releases before 2026-07 had only the first two, so an older install procedure has to add the directory.

**The settings that matter.**

- **`platform`.** `kvm` on bare metal, `systrap` in a virtual machine. The production guide calls it "the highest-impact performance decision".
- **`directfs`.** On by default: faster, with 16 more host syscalls and five file capabilities for the Sentry. `directfs = "false"` is slower and removes them.
- **`network`.** `sandbox` by default, which is netstack. `network = "host"` uses the host kernel's stack and widens the filter.
- **`file-access-mounts`.** `shared` by default: the Gofer keeps revalidating every bind mount against the host. `exclusive` caches all of the sandbox's bind mounts instead. The filesystem guide warns of "data corruption or undefined behavior" when a process outside the sandbox writes to one.
- **`host-uds`.** `none` by default: `runsc` refuses connections to host Unix sockets. A SPIRE Workload API socket needs `open` or `all`, and two settings on the SPIRE agent ([Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/#when-it-does-not-work)).
- **`pod_annotations = ["dev.gvisor.*"]`** on the containerd table passes gVisor's pod annotations through. Without mount hints such as `dev.gvisor.spec.mount.<name>.share: pod`, `inotify` may miss changes that another container of the pod makes on a shared volume.

**What it costs.** The [performance guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/performance.md) names the structural cost: the Sentry needs memory of its own, and every syscall crosses more layers of software. Its graphs used `ptrace`, and one also `kvm`. None used the default, `systrap`. The production guide gives the direction: "I/O-heavy" and "network-heavy" workloads degrade, and "CPU-bound" ones "see minimal or no overhead".

For the memory part of an `overhead`, read `memory.stat` in the pod's cgroup. `anon` is the Sentry. Application memory shows as `shmem`, because one `memfd` backs all of it.

**What it cannot do.** gVisor's [introduction](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/architecture_guide/intro_to_gvisor.md) names the first three limits:

- **A fault before the sandbox**, "e.g. an exploit in containerd that would cause it to start a container without gVisor".
- **A CPU side channel.**
- **An exploit inside the workload.** It leaves the attacker whatever the pod was given.
- **Host tools that look for the pod's processes.** A node agent sees `runsc-sandbox`, `runsc-gofer` and the stubs, not the pod's own processes. gVisor's own interface is [runtime monitoring](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/runtime_monitoring.md), which streams trace points to a process outside the sandbox. Falco `0.44.0` dropped its gVisor engine ([Inside Falco](/blog/inside-falco/)).
- **A guest Linux kernel.** That takes a virtual machine per pod: [Inside Kata Containers](/blog/inside-kata-containers/).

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

# In the pod: under gVisor, lines that begin with "Starting gVisor..."
kubectl exec <pod> -- dmesg

# On the node: every handler table in containerd's merged configuration
containerd config dump | grep 'containerd.runtimes\.'

# On the node: containerd's log, with the shim's messages
journalctl -u containerd

# On the node: the containers runsc runs for Kubernetes
runsc --root /run/containerd/runsc/k8s.io list

# On the node: syscalls the Sentry reported as unsupported for this pod
grep 'Unsupported syscall' /var/log/pods/<namespace>_<pod>_<uid>/gvisor.log
```

- **The pod is refused with `pod rejected: RuntimeClass "gvisor" not found`.**
  - The class does not exist under that name. `runtimeClassName` takes the object's `metadata.name`, not its `handler`.
  - For a Deployment the refusal is a `FailedCreate` event on the ReplicaSet, and no pod appears.
- **`FailedCreatePodSandBox` with `no runtime for "runsc" is configured`.**
  - This node's containerd has no table of that name, or was not restarted after the file changed.
  - Another node may have it. Without `scheduling.nodeSelector` on the class, the scheduler does not know the difference.
  - gVisor's FAQ lists this case under an older message, `RuntimeHandler "runsc" not supported`.
- **`FailedCreatePodSandBox` with `binary not installed "containerd-shim-runsc-v1"`.** The table exists and the shim is neither on the `PATH` of the containerd process nor next to `containerd`.
- **`FailedCreatePodSandBox` with `runtimeclass.node.k8s.io "gvisor" not found`.** The class was deleted after the pod was admitted. The kubelet looks it up again each time it creates a sandbox.
- **A call fails with `ENOSYS`, or the program takes a slower path.**
  - The syscall is unimplemented, or switched off like `io_uring`. `gvisor.log` names it only when its table entry reports ([What a workload notices](#what-a-workload-notices)).
  - For every call the program makes, set `strace = "true"` and a `debug-log` under `[runsc_config]`. With the file above, the trace is in the log of the `boot` command, `gvisor.boot.log`.
- **The sandbox does not start and the event says little.**
  - containerd's log carries the shim's messages, unless `log_path` is set.
  - With a `debug-log`, the log of the `create` command, `gvisor.create.log`, "may have the reason for the failure" ([debugging guide](https://github.com/gvisor/gvisor/blob/release-20261228.0/g3doc/user_guide/debugging.md)).
- **gVisor is slower than expected.** With `debug-log` set to a directory (a value that ends in `/`), gVisor logs a line that starts with `PERF:` for a host setting that costs performance. `debug` is not needed.

## Where each reader goes next

The next step depends on whether the question is the node, the object or the workload.

- **Platform teams.** Put `runsc` on one node pool, label and taint it, and give the class `scheduling` and a measured `overhead` before any pod uses it. For workloads that need a guest kernel, read [Kata and gVisor](/blog/inside-kata-containers/#kata-and-gvisor).
- **CKS candidates.** Practice the two objects on any cluster: a `RuntimeClass` with a `handler`, a pod with `runtimeClassName`, then the admission refusal when the name is wrong. None of that needs `runsc` on a node. The same object selects the other sandbox of this series: [Inside Kata Containers](/blog/inside-kata-containers/).
- **Application teams.** Run the image under gVisor before depending on it, and read `gvisor.log` for the calls it reported. A seccomp profile in the manifest still applies inside the sandbox: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).

The names in this post were checked against gVisor `release-20261228.0`, Kubernetes `v1.37.4`, containerd `v2.4.4` and the `release-1.37` branch of `kubernetes/website`, on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. No `runsc` binary was run either: its output and log text are quoted from the project. Two scripts ran in a Linux container, on source text only. They counted the Sentry's syscall table and the host syscalls in its seccomp rules. If gVisor behaves differently from what is described, I'd like to hear about it in `#gvisor` on CNCF Slack, or in `#sig-node` on Kubernetes Slack for `RuntimeClass`.
