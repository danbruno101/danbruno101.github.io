---
title: "Inside seccomp on Kubernetes"
description: "How a pod's seccompProfile becomes a syscall filter in the kernel: what a filter sees and returns, the path through the kubelet, containerd and runc, what RuntimeDefault allows in containerd, a Localhost profile from file to pod, recording syscalls with the log action, the Pod Security Standards, the Security Profiles Operator, and what to check when a container does not start."
pubDate: 2026-11-12
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 3
---

On a cluster with default kubelet settings, a container runs with no syscall filter unless its manifest asks for one. The container runtime has a filter ready, and the status of a pod without it says nothing.

That leaves open what the filter would have closed. In 2023 Google reported that 60% of a year's submissions to its Linux kernel exploit bounty went through one kernel component, `io_uring` ([kCTF VRP](https://security.googleblog.com/2023/06/learnings-from-kctf-vrps-42-linux.html)). containerd's default filter refuses it.

That filter is a seccomp profile. seccomp is a feature of the Linux kernel: a small program attached to a process decides, for each syscall, whether the kernel runs it. Kubernetes filters nothing itself. It carries a profile from the pod spec to the container runtime, and the low-level runtime loads it into the kernel.

A pod can also name a profile of its own, a file on the node. On a node without that file the container stays in `CreateContainerError`, with an event like this one, put together from the format strings in the kubelet and containerd:

```text
Error: failed to create containerd container: cannot load seccomp profile
"/var/lib/kubelet/seccomp/profiles/http-echo.json": <read error>
```

The Certified Kubernetes Security Specialist (CKS) curriculum names seccomp ([the overview](/blog/kubernetes-security-tools-and-the-cks/)). Two other tools of this series work on syscalls: [gVisor](/blog/inside-gvisor/) intercepts them and [Falco](/blog/inside-falco/) observes them. This post follows one profile from the manifest to the kernel, for three readers:

- **Platform teams** who decide what every node's default is and have to get profile files onto the nodes.
- **CKS candidates** who have to put a profile on a node and reference it from a pod, with `kubernetes.io` open.
- **Application teams** whose container gets `EPERM` from a syscall that works on a laptop.

The path below was read from Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1` and libseccomp `v2.6.2`; the full list of sources is at the end.

## Where the CKS puts it

The curriculum v1.37 lists seccomp under System Hardening, which is 10% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Appropriately use kernel hardening tools such as AppArmor, seccomp". The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) includes `kubernetes.io/docs/`, where two pages cover seccomp: the tutorial [Restrict a Container's Syscalls with seccomp](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/) and the reference [Seccomp and Kubernetes](https://v1-37.docs.kubernetes.io/docs/reference/node/seccomp/). The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that each node is reached with `ssh`, that `sudo -i` gives elevated privileges there, and that man pages are installed. That matters because a `Localhost` profile is a file on a node. The curriculum names no container runtime and no profile format, and the allowed docs list has no entry for containerd, runc or the Security Profiles Operator.

## What the kernel does with a filter

A filter is a classic BPF program that a thread attaches to itself with `seccomp(2)` or `prctl(2)`. From then on the kernel runs the program before every syscall the thread makes, and acts on the value it returns.

![A container process, with all its threads and children, makes syscalls. In the Linux kernel a seccomp filter, a classic BPF program attached to the thread, runs before each one and returns an action. SCMP_ACT_ALLOW runs it. SCMP_ACT_LOG writes an audit record and runs it. SCMP_ACT_ERRNO returns an errno without running it. SCMP_ACT_KILL_PROCESS kills the process with SIGSYS. Three programs install the filter: the kubelet, containerd and runc init, which builds the BPF and calls seccomp(2) before execve of the entrypoint. A privileged container gets no filter.](./images/seccomp-filter-position.svg)

*The filter sits inside the kernel, in front of every syscall. runc puts it there.*

The program sees one small structure per call, defined in [seccomp(2)](https://man7.org/linux/man-pages/man2/seccomp.2.html): the syscall number (`nr`), the architecture (`arch`), the instruction pointer and six argument values (`args[6]`). Two limits follow.

- **Numbers, not names.** Syscall numbers differ between architectures, so a filter checks `arch` first. The names in a profile are translated to numbers when the filter is built.
- **Values, not memory.** In the [kernel documentation](https://docs.kernel.org/userspace-api/seccomp_filter.html)'s words, "BPF programs may not dereference pointers". A filter can allow or deny `openat`. It cannot tell one path from another, because the path is behind a pointer.

The same page says "System call filtering isn't a sandbox", and names "an LSM of your choosing" for policy on behavior. AppArmor is the Linux Security Module the curriculum names next to seccomp.

The return value is an action. In the kernel's order of precedence, under the names a profile uses:

- **`SCMP_ACT_KILL_PROCESS`** and **`SCMP_ACT_KILL_THREAD`**: the syscall does not run. The process, or the one thread, ends as though killed by `SIGSYS`. `SCMP_ACT_KILL` is the thread form.
- **`SCMP_ACT_TRAP`**: the syscall does not run, and the thread gets a `SIGSYS` signal.
- **`SCMP_ACT_ERRNO`**: the syscall does not run, and the caller gets an errno.
- **`SCMP_ACT_NOTIFY`**: a supervisor process decides.
- **`SCMP_ACT_TRACE`**: a `ptrace` tracer decides.
- **`SCMP_ACT_LOG`**: the syscall runs, and the kernel logs it.
- **`SCMP_ACT_ALLOW`**: the syscall runs.

Two kernel rules shape what runc does.

- **Inheritance.** A child made with `fork` or `clone` is held to the parent's filters, and the filters survive `execve`. runc can load the filter in its own process and then `execve` the entrypoint.
- **Privilege.** Loading a filter needs `CAP_SYS_ADMIN` in the caller's user namespace, or the `no_new_privs` bit.

## From the pod spec to the filter

Three programs handle a profile, and it changes form at each hand-over.

![Sequence diagram with four lanes: kubelet, containerd, runc init and kernel. 1: the kubelet resolves the profile from the container field, the pod field, then seccompDefault. 2: CRI CreateContainer carries a SecurityProfile. 3: containerd writes the generated RuntimeDefault profile or the Localhost file into the OCI linux.seccomp section. A missing file returns CreateContainerError. 4: CRI StartContainer, then runc create. 5: runc init builds classic BPF with an ENOSYS stub. 6: it loads the filter with seccomp(2) or prctl(2). 7: after runc start opens the exec FIFO, it calls execve on the entrypoint.](./images/seccomp-manifest-to-filter.svg)

*One container, from `CreateContainer` to `execve`.*

- **The kubelet (steps 1 and 2)** resolves which profile applies in `getSeccompProfile` ([`helpers.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/kubelet/kuberuntime/helpers.go)). The container's `securityContext.seccompProfile` wins, then the pod's, then the node's `seccompDefault` setting (next section). For `Localhost` it joins `localhostProfile` to its seccomp root, `<root-dir>/seccomp`. With the default `--root-dir` that is `/var/lib/kubelet/seccomp`. It sends the result in the Container Runtime Interface (CRI) call `CreateContainer`, as a `SecurityProfile` message with a `profile_type` and, for `Localhost`, an absolute path in `localhost_ref`.
- **containerd (step 3)** turns the message into the `linux.seccomp` section of the Open Container Initiative (OCI) runtime spec, in `GenerateSeccompSpecOpts` ([`seccomp_linux.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/sputil/seccomp_linux.go)). `RuntimeDefault` calls `seccomp.WithDefaultProfile()`. `Localhost` calls `seccomp.WithProfile(path)`, which reads the file and decodes it. All of it happens inside `CreateContainer`, which is why a missing file shows up as `CreateContainerError`.
- **runc (steps 4 to 7)** loads the filter in `runc init`, the process that becomes the container. `InitSeccomp` ([`seccomp_linux.go`](https://github.com/opencontainers/runc/blob/v1.6.1/libcontainer/seccomp/seccomp_linux.go)) builds the rules with libseccomp. `PatchAndLoad` exports them as BPF, puts a stub in front and loads the result itself, with `seccomp(2)`, or with `prctl(2)` when no filter flag is set. runc never calls libseccomp's `seccomp_load`.

The stub exists because callers read two errnos differently. `ENOSYS` is what a kernel answers for a syscall it does not have. A C library that tried a newer syscall then falls back to the older one. `EPERM` reads as a refusal.

The stub works from one number per architecture: the highest syscall number among the names in the profile's rules (`findLastSyscalls` in [`enosys_linux.go`](https://github.com/opencontainers/runc/blob/v1.6.1/libcontainer/seccomp/patchbpf/enosys_linux.go)). A call numbered above it gets `ENOSYS` before any rule runs. A profile whose default action is allow, log or trace gets no stub. The example profile further down shows where that line falls.

When runc loads the filter depends on one field of the pod, `allowPrivilegeEscalation`.

- **Set to `false`.** The field becomes `no_new_privs`. runc loads the filter late, after `finalizeNamespace` ([`init_linux.go`](https://github.com/opencontainers/runc/blob/v1.6.1/libcontainer/init_linux.go)) has dropped capabilities and switched user.
- **Not set to `false`.** Loading is a privileged operation, so runc loads the filter first. The `prctl`, `setgroups`, `setgid`, `setuid`, `capset` and `chdir` calls of `finalizeNamespace` then run under it. An allow-list without them fails `runc init`, and the pod shows `RunContainerError`.

Late is not last: after the load `runc init` still writes to the exec FIFO and walks `/proc/thread-self/fd`, so every allow-list covers a little of runc.

`kubectl exec` does not get around the filter: runc's `setns_init_linux.go` loads the profile into the new process the same way.

## What a pod gets

The API field has three types, and in two more cases the field does not decide.

- **`Unconfined`.** The spec gets no `linux.seccomp` section, and the container runs with no filter.
- **`RuntimeDefault`.** The container runtime's own profile.
- **`Localhost`.** A file on the node, named in `localhostProfile`. API validation rejects an absolute path (`must be a relative path`) and any `..` element.
- **Field unset.** The kubelet sends `Unconfined`, unless `seccompDefault` is on. Then it sends `RuntimeDefault`.
- **`privileged: true`.** containerd returns before it looks at the profile. The container gets no filter, whatever the field says.

`seccompDefault` is a field of `KubeletConfiguration` with the default `false`. The flag `--seccomp-default` does the same, and either one turns it on. The tutorial marks the setting stable since v1.27.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
seccompDefault: true
```

The setting is per node, and the pod object does not change: the tutorial says enabling it will not "change the Kubernetes `securityContext.seccompProfile` API field". The same manifest on a node without the setting runs unfiltered, and nothing in `kubectl get pod -o yaml` shows the difference. The commands under [When it does not work](#when-it-does-not-work) do.

Three details sit outside the field:

- **The pause container.** The kubelet asks for `RuntimeDefault` for every pod sandbox, without reading the pod's field.
- **The old annotations.** The kubelet no longer reads `seccomp.security.alpha.kubernetes.io/pod` or the per-container key. `kube-apiserver` still checks them: with no `seccompProfile` field it warns `non-functional in v1.27+`, and with both set it rejects a pod where they disagree.
- **containerd's `unset_seccomp_profile`.** containerd reads this `config.toml` option only for a CRI request with no seccomp message. The `v1.37.4` kubelet always sends one.

## What RuntimeDefault allows in containerd

containerd's default profile is Go code, not a file on the node. It is the function `DefaultProfile` in [`contrib/seccomp/seccomp_default.go`](https://github.com/containerd/containerd/blob/v2.4.4/contrib/seccomp/seccomp_default.go). The function takes the container's spec as its argument, so the result depends on the node's architecture, its kernel version and the container's capabilities.

![Stacked bar chart of the 385 syscalls libseccomp v2.6.2 lists for x86-64, by what containerd v2.4.4's default profile does with them for a container with the 14 default capabilities on an amd64 node with kernel 4.8 or later: 309 allowed for any arguments, 3 for some argument values, 39 only with an added capability and 34 in no rule and denied. Each group is labelled with example syscalls.](./images/seccomp-default-profile-chart.svg)

*containerd's default profile against the 385 syscalls of x86-64. Counted from source, not measured on a node.*

libseccomp `v2.6.2` lists 385 syscalls for x86-64 in [`src/syscalls.csv`](https://github.com/seccomp/libseccomp/blob/v2.6.2/src/syscalls.csv). A script read the profile, that table and containerd's default capability list as text. It counted what the profile does with each syscall for a container with containerd's 14 default capabilities on an amd64 node with kernel 4.8 or later.

- **309 are allowed for any arguments.**
- **3 are allowed for some argument values.**
  - `socket`, for the address families in the file's list. The list leaves out `AF_ALG` and `AF_VSOCK`.
  - `personality`, for five values.
  - `clone`, unless the flags ask for a new namespace.
- **39 are allowed only with an added capability.** `CAP_SYS_ADMIN` alone accounts for 21 of them, among them `mount`, `unshare`, `setns` and `bpf`. `clone3` is in this group. Without `CAP_SYS_ADMIN` a rule answers it with `ENOSYS`, so that a C library falls back to `clone`.
- **34 are in no rule.** The three `io_uring` syscalls are here, with `keyctl`, `add_key`, `kexec_load`, `pivot_root` and `userfaultfd`.

The default action is `SCMP_ACT_ERRNO`, which is `EPERM` under runc. Five of the 34 are numbered above 466 (`removexattrat`), the highest the profile names, and get `ENOSYS` from runc's stub.

So `capabilities.add: ["SYS_ADMIN"]` widens the profile as well, and the reference page says the defaults can "differ between container runtimes and their release versions".

## A Localhost profile, from file to pod

A `Localhost` profile is a JSON file in the format of the `linux.seccomp` section of the [OCI runtime spec](https://github.com/opencontainers/runtime-spec/blob/v1.3.0/config-linux.md#seccomp). This one is `fine-grained.json` from the kubernetes.io tutorial, written there for the `hashicorp/http-echo:1.0` image. It is reflowed here, with a `flags` entry added:

```json
{
  "defaultAction": "SCMP_ACT_ERRNO",
  "architectures": ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"],
  "flags": ["SECCOMP_FILTER_FLAG_LOG"],
  "syscalls": [
    {
      "names": [
        "accept4", "epoll_wait", "pselect6", "futex", "madvise", "epoll_ctl",
        "getsockname", "setsockopt", "vfork", "mmap", "read", "write",
        "close", "arch_prctl", "sched_getaffinity", "munmap", "brk",
        "rt_sigaction", "rt_sigprocmask", "sigaltstack", "gettid", "clone",
        "bind", "socket", "openat", "readlinkat", "exit_group",
        "epoll_create1", "listen", "rt_sigreturn", "sched_yield",
        "clock_gettime", "connect", "dup2", "epoll_pwait", "execve", "exit",
        "fcntl", "getpid", "getuid", "ioctl", "mprotect", "nanosleep", "open",
        "poll", "recvfrom", "sendto", "set_tid_address", "setitimer",
        "writev", "fstatfs", "getdents64", "pipe2", "getrlimit"
      ],
      "action": "SCMP_ACT_ALLOW"
    }
  ]
}
```

- **`defaultAction`** is the only key the spec requires. It applies to every syscall no rule matches.
- **`defaultErrnoRet`** is the errno for a default action of `SCMP_ACT_ERRNO`. Left out, it is `EPERM`.
- **`architectures`** lists more calling conventions the rules cover. The native one is always included.
- **`flags`** are passed to `seccomp(2)`.
  - `SECCOMP_FILTER_FLAG_LOG` asks the kernel to log every action except allow.
  - `SECCOMP_FILTER_FLAG_SPEC_ALLOW` is "Disable Speculative Store Bypass mitigation" in seccomp(2). runc sets it when a profile has no `flags` key.
  - With a `flags` key runc sets only the flags listed. This profile therefore loads without `SECCOMP_FILTER_FLAG_SPEC_ALLOW`. Listing both flags keeps runc's default.
- **`syscalls`** is a list of rules. Each has `names` and an `action`, and may have an `errnoRet` and `args`. An `args` entry compares one argument value, with `index`, `op`, `value` and `valueTwo`.

The file goes on every node the pod can be scheduled to, under the kubelet's seccomp root:

```text
/var/lib/kubelet/seccomp/profiles/http-echo.json
```

The pod names it relative to that root:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: http-echo
spec:
  securityContext:
    seccompProfile:
      type: Localhost
      localhostProfile: profiles/http-echo.json
  containers:
  - name: http-echo
    image: hashicorp/http-echo:1.0
    args: ["-text=filtered"]
    securityContext:
      allowPrivilegeEscalation: false
```

**The profile depends on `allowPrivilegeEscalation: false`.** Its 54 names have no `prctl`, `capset`, `setuid` or `chdir`, which runc calls under a filter it loads first.

**The highest number decides what gets `ENOSYS`.** Among the 54 names it is 293, `pipe2`, on x86-64. Every call above it, such as `getrandom` (318), `statx` (332) and `clone3` (435), gets `ENOSYS` and not the default `EPERM`. Extending the list moves the line: add `close_range` (436), and all three get `EPERM`.

No kernel loaded this profile for this post. Another image needs its own list, from a recording.

containerd decodes the file into the runtime spec's type and drops every key the type lacks, without an error.

- **A file that is `{}`**, or one with `defaultAction` and `syscalls` both misspelled, gives runc no default action and no rule. runc loads no filter: its comment reads "assume seccomp disabled".
- **A profile written for Docker** loses its conditions. Docker's default, `seccomp/default.json` in `moby/profiles`, puts them in the keys `includes` and `excludes`, on 24 of its 60 rules. Its rule that allows `mount` for `CAP_SYS_ADMIN` arrives as a rule that allows `mount`.

## Finding the syscalls a workload makes

The log action records what a container calls without blocking anything. The tutorial's `audit.json` is one line, `{"defaultAction": "SCMP_ACT_LOG"}`. With it as the `Localhost` profile, the kernel writes an audit record of type 1326 for each syscall, as long as `log` is in `/proc/sys/kernel/seccomp/actions_logged`. The tutorial shows this one, wrapped here:

```text
audit: type=1326 audit(1594067860.484:14536): auid=4294967295 uid=0 gid=0
ses=4294967295 pid=29064 comm="http-echo" exe="/http-echo" sig=0
arch=c000003e syscall=51 compat=0 ip=0x46fe1f code=0x7ffc0000
```

- **`syscall=51`** is a number. libseccomp's `scmp_sys_resolver` turns numbers into names: 51 on x86-64 is `getsockname`.
- **`code=0x7ffc0000`** is the action: `SCMP_ACT_LOG` in libseccomp's header. A call refused with an errno shows `code=0x50000`, whichever errno it was.

The tutorial reads the records from `/var/log/syslog`. The Security Profiles Operator's documentation expects `/var/log/audit/audit.log` when auditd runs, and says a printk rate limit may be in place when the records go through syslog.

Without `SECCOMP_FILTER_FLAG_LOG` the kernel logs only the kill actions and `SCMP_ACT_LOG`, and a call refused with an errno leaves no record. The seccomp(2) man page lists one more case, a process under audit. `seccomp_log()` in `kernel/seccomp.c` at Linux `v6.12` does not have it, so auditing the process adds no seccomp record for a refused call. Use the flag.

A recording holds only the code paths that ran while it was watched. It also misses a short-lived process that exits before the log reader sees it, which the operator's documentation warns about.

## What the Pod Security Standards require

The [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) check the field, not the filter.

- **Baseline** forbids an explicit `Unconfined`. An unset field passes.
- **Restricted** requires `RuntimeDefault` or `Localhost`, set at the pod level or on every container. An unset field fails. The message below arrives inside the `<detail>` of the PodSecurity refusal that [the overview](/blog/kubernetes-security-tools-and-the-cks/#at-admission) shows (wrapped here):

```text
pod or container "<name>" must set securityContext.seccompProfile.type to
"RuntimeDefault" or "Localhost"
```

`seccompDefault` does not satisfy Restricted, because it never writes the field. A namespace that enforces Restricted needs the field in every manifest.

## In production

Two decisions cover most of it: which default every node has, and how profile files reach the nodes.

**The default.** Turn on `seccompDefault` in the kubelet configuration of every node pool. The tutorial recommends enabling it "on a subset of your nodes" first: a workload that needs a syscall outside the default fails only at run time. The way back for one workload is an explicit `Unconfined` or a `Localhost` profile on that pod.

**The files.** A `Localhost` file can be part of the node image. The [Security Profiles Operator](https://github.com/kubernetes-sigs/security-profiles-operator/tree/v1.1.3) delivers it from the API. At `v1.1.3`:

- **Install.** One manifest, `deploy/operator.yaml`, after cert-manager. It requires Kubernetes v1.30 or later.
- **What runs.** In the namespace `security-profiles-operator`: the operator's Deployment, a webhook Deployment and the DaemonSet `spod`.
- **The resource.** `SeccompProfile`, in `security-profiles-operator.x-k8s.io/v1`, cluster scoped, short name `sp`. Manifests written for `v1beta1` no longer apply: `v1.1.0` removed the old API versions.

```yaml
apiVersion: security-profiles-operator.x-k8s.io/v1
kind: SeccompProfile
metadata:
  name: profile1
spec:
  defaultAction: SCMP_ACT_ERRNO
  baseProfileName: runc-v1.6.0
  syscalls:
    - action: SCMP_ACT_ALLOW
      names:
        - exit_group
```

Each `spod` pod writes that profile under its node's seccomp root. `status.localhostProfile` holds the value for the pod, here `operator/profile1.json`.

`baseProfileName` merges in another `SeccompProfile`. The operator's example `runc-v1.6.0`, applied first, holds 45 syscalls that runc needs to start a container, so the profile itself lists only the application's. A finalizer keeps a profile from being deleted while pods use it. `ProfileRecording` records a profile from a running workload, from the node's audit log or with eBPF.

**What it costs.** Every syscall of a filtered container runs the filter.

**What it cannot do.** A filter cannot tell paths apart, and a profile cannot name a syscall that runc's libseccomp does not know. The runc `v1.6.1` release binaries link libseccomp `v2.6.2`.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Which profile the pod asks for at the pod level
kubectl get pod <pod> -o jsonpath='{.spec.securityContext.seccompProfile}'

# Why a container is waiting: reason and message
kubectl get pod <pod> \
  -o jsonpath='{.status.containerStatuses[*].state.waiting}'

# On the node: the profile file, where the kubelet looks for it
ls -l /var/lib/kubelet/seccomp/<localhostProfile>

# On the node: the seccomp section containerd generated
crictl inspect <container-id> | jq .info.runtimeSpec.linux.seccomp

# On the node: the process ID of the container
crictl inspect <container-id> | jq .info.pid

# On the node: "Seccomp: 2" is filter mode, "Seccomp_filters" counts filters
grep Seccomp /proc/<pid>/status

# On the node: seccomp audit records, when auditd runs
grep 'type=1326' /var/log/audit/audit.log
```

- **`CreateContainerError` with `cannot load seccomp profile`.** containerd could not read the file. It is missing on this node, or `localhostProfile` does not match its path under the seccomp root. A kubelet with another `--root-dir` has another root.
- **`CreateContainerError` with `decoding seccomp profile failed`.** The file is not JSON, or a value has the wrong type.
- **`RunContainerError` with a runc message.** runc refused the decoded file when the task started, or `runc init` failed under a filter loaded first ([From the pod spec to the filter](#from-the-pod-spec-to-the-filter)).
  - `is not a valid action for seccomp` or `is not a valid arch for seccomp`: a misspelled constant, or a misspelled `defaultAction` key.
  - `is only supported for SCMP_ACT_ERRNO and SCMP_ACT_TRACE actions`: an `errnoRet` or `defaultErrnoRet` on another action. Before runc `v1.6.0` the value was ignored.
- **The container starts and a call fails with `EPERM`.** The default action of the profile.
  - With `SECCOMP_FILTER_FLAG_LOG` in the profile, an audit record carries the syscall number.
  - Under `RuntimeDefault` there is no record: containerd's profile sets no flags. Save the `linux.seccomp` section from `crictl inspect` as a file under the seccomp root and add a `flags` key with `SECCOMP_FILTER_FLAG_LOG` and `SECCOMP_FILTER_FLAG_SPEC_ALLOW`. Then run a copy of the pod with that file as its `Localhost` profile.
- **A call fails with `ENOSYS`.** Its number is above the highest one in the profile, or it is `clone3` under containerd's default.
- **The container restarts in a loop.** The profile denies something the entrypoint needs. The tutorial's deny-everything profile ends in `CrashLoopBackOff`.
- **The profile seems to do nothing.** Five causes:
  - The container is privileged.
  - The pod has no field and this node has no `seccompDefault`.
  - A syscall name is misspelled: runc skips a name it cannot resolve and says so only at debug level.
  - The file is `{}`. `/proc/<pid>/status` shows `Seccomp: 0`.
  - The file is in Docker's format and its `includes` and `excludes` conditions were dropped.
- **A profile from the operator is not on a node.** `kubectl get securityprofilenodestatuses -o wide` shows the state per node, and `status.message` says why.

## Where each reader goes next

The next step depends on who holds the profile.

- **Platform teams.** Turn on `seccompDefault` on one node pool, then choose between the node image and the operator for `Localhost` files. For alerts on what a container does with the calls its filter allows, read [Inside Falco](/blog/inside-falco/#from-a-syscall-to-an-alert).
- **CKS candidates.** Work through the tutorial on a `kind` cluster: a file under `/var/lib/kubelet/seccomp`, a relative `localhostProfile`, then the event when the path is wrong. The curriculum names AppArmor on the same line ([Inside AppArmor on Kubernetes](/blog/inside-apparmor-on-kubernetes/)). The next domain has container sandboxes: [Inside gVisor](/blog/inside-gvisor/).
- **Application teams.** Set `RuntimeDefault` and `allowPrivilegeEscalation: false` in the manifest, so the pod does not depend on a node setting. For an alert on what the container does, read the Falco rule behind it: [Inside Falco](/blog/inside-falco/#the-rule-language).

The names in this post were checked against Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1`, libseccomp `v2.6.2`, the OCI runtime spec `v1.3.0`, `moby/profiles` `seccomp/v0.3.0`, the Security Profiles Operator `v1.1.3`, the `release-1.37` branch of `kubernetes/website`, `kernel/seccomp.c` at Linux `v6.12`, and the man pages and kernel documentation as published on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. Four scripts ran in a container, on source text only. They counted containerd's default profile, checked the example profile against the spec's schema, listed the keys of Docker's default profile and looked up the highest syscall number each profile names. If the kubelet, containerd or runc behaves differently from what is described, I'd like to hear about it in `#sig-node` on Kubernetes Slack, or in `#security-profiles-operator` for the operator.
