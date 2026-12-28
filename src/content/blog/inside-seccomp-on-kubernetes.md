---
title: "Inside seccomp on Kubernetes"
description: "How a pod's seccompProfile becomes a syscall filter in the kernel: what a filter sees and returns, the path through the kubelet, containerd and runc, what RuntimeDefault allows in containerd, a Localhost profile from file to pod, recording syscalls with the log action, the Pod Security Standards, the Security Profiles Operator, and what to check when a container does not start."
pubDate: 2026-12-28T17:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 3
---

A Deployment that names a `Localhost` seccomp profile starts on the nodes that have the profile file and stays in `CreateContainerError` on the nodes that do not. The pod's event has the reason `Failed`. Its message, put together here from the format strings in the kubelet and containerd, ends in the operating system's read error:

```text
Error: failed to create containerd container: cannot load seccomp profile
"/var/lib/kubelet/seccomp/profiles/http-echo.json": <read error>
```

The opposite failure makes no noise. A pod that sets no seccomp profile, on a kubelet with default settings, runs with no syscall filter.

seccomp is the Linux kernel's syscall filter: a small program attached to a process that decides, for each syscall, whether the kernel runs it. Kubernetes filters nothing itself. It carries a profile from the pod spec to the container runtime, and the low-level runtime loads it into the kernel.

seccomp is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam. [The overview post](/blog/kubernetes-security-tools-and-the-cks/) places it among the other tools of this series. Three of them work on syscalls: seccomp filters them, gVisor intercepts them and Falco observes them ([Inside Falco](/blog/inside-falco/)). This post follows one profile from the manifest to the kernel, for three readers:

- **Platform teams** who decide what every node's default is and have to get profile files onto the nodes.
- **CKS candidates** who have to put a profile on a node and reference it from a pod, with `kubernetes.io` open.
- **Application teams** whose container gets `EPERM` from a syscall that works on a laptop.

Everything below was read from Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1`, libseccomp `v2.6.2`, the OCI runtime spec `v1.3.0`, `moby/profiles` `seccomp/v0.3.0`, the Security Profiles Operator `v1.1.3`, and the kernel's documentation and man pages.

## Where the CKS puts it

The curriculum v1.37 lists seccomp under System Hardening, which is 10% of the exam. The line reads "Appropriately use kernel hardening tools such as AppArmor, seccomp". The allowed docs list includes `https://kubernetes.io/docs/`. Two pages there cover seccomp: the tutorial [Restrict a Container's Syscalls with seccomp](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/) and the reference [Seccomp and Kubernetes](https://v1-37.docs.kubernetes.io/docs/reference/node/seccomp/). The public candidate instructions say that each node is reached with `ssh`, that `sudo -i` gives elevated privileges there, and that man pages are installed. That matters because a `Localhost` profile is a file on a node. The curriculum names no container runtime and no profile format. The allowed docs list has no entry for containerd, runc or the Security Profiles Operator.

## What the kernel does with a filter

A filter is a classic BPF program that a thread attaches to itself with `seccomp(2)` or `prctl(2)`. From then on the kernel runs the program before every syscall the thread makes, and acts on the value the program returns.

![A container process, meaning every thread and every child across fork, clone and execve, makes a syscall, which carries a number, an architecture and six argument values. Inside the Linux kernel a seccomp filter, a classic BPF program attached to the thread, runs before the syscall and returns one action. Four actions are shown: SCMP_ACT_ALLOW, the syscall runs. SCMP_ACT_LOG, an audit record is written and it runs. SCMP_ACT_ERRNO, it does not run and an errno comes back. SCMP_ACT_KILL_PROCESS, it does not run and the process is killed with SIGSYS. On the right, three programs install the filter in order: the kubelet turns the pod's seccompProfile into a CRI message, containerd turns the CRI profile into the OCI linux.seccomp section, and runc init builds the BPF and calls seccomp(2). The filter is loaded in runc init, before execve of the entrypoint. A privileged container gets no filter.](./images/seccomp-filter-position.svg)

*The filter sits inside the kernel, in front of every syscall. runc puts it there.*

The program sees one small structure per call, defined in [seccomp(2)](https://man7.org/linux/man-pages/man2/seccomp.2.html): the syscall number (`nr`), the architecture (`arch`), the instruction pointer and six argument values (`args[6]`). Two limits follow.

- **Numbers, not names.** Syscall numbers differ between architectures, so a filter checks `arch` first. The names in a profile are translated to numbers when the filter is built.
- **Values, not memory.** In the [kernel documentation](https://docs.kernel.org/userspace-api/seccomp_filter.html)'s words, "BPF programs may not dereference pointers". A filter can allow or deny `openat`. It cannot tell one path from another, because the path is behind a pointer. The same page says "System call filtering isn't a sandbox" and points to a Linux Security Module for that kind of policy. AppArmor is the one the curriculum names next to seccomp.

The return value is an action. In the order the kernel ranks them, under the names a profile uses:

- **`SCMP_ACT_KILL_PROCESS`** and **`SCMP_ACT_KILL_THREAD`**: the syscall does not run. The process, or the one thread, ends as though killed by `SIGSYS`.
- **`SCMP_ACT_TRAP`**: the syscall does not run, and the thread gets a `SIGSYS` signal.
- **`SCMP_ACT_ERRNO`**: the syscall does not run, and the caller gets an errno.
- **`SCMP_ACT_NOTIFY`**: the kernel hands the call to a supervisor process over a file descriptor.
- **`SCMP_ACT_TRACE`**: a `ptrace` tracer decides.
- **`SCMP_ACT_LOG`**: the syscall runs, and the kernel logs it.
- **`SCMP_ACT_ALLOW`**: the syscall runs.

Two kernel rules shape what the container runtimes do.

- **Inheritance.** A child made with `fork` or `clone` is held to the parent's filters, and the filters survive `execve`. A runtime can load the filter in its own process and then `execve` the container's entrypoint.
- **Privilege.** Loading a filter needs `CAP_SYS_ADMIN` in the caller's user namespace, or the `no_new_privs` bit. Without that rule, an unprivileged process could filter the syscalls of a set-user-ID program and mislead it.

## From the pod spec to the filter

Four programs handle a profile, and each one changes its form.

![Sequence diagram with four lanes: kubelet, containerd, runc init and the kernel. Step 1, the kubelet resolves the profile: the container field, then the pod field, then seccompDefault. Step 2, the kubelet calls CRI CreateContainer with a SecurityProfile holding a type and a localhost_ref. Step 3, containerd generates the profile for RuntimeDefault or reads the file for Localhost, and writes the result into the OCI linux.seccomp section. If the file is missing, the call fails and the kubelet reports CreateContainerError. Step 4, the kubelet calls CRI StartContainer and containerd runs runc create with config.json. Step 5, runc init turns the rules into classic BPF with libseccomp and adds an ENOSYS stub. Step 6, runc init loads the filter with seccomp(2) or prctl(2). Step 7, runc init calls execve on the entrypoint.](./images/seccomp-manifest-to-filter.svg)

*One container, from `CreateContainer` to `execve`.*

1. **The kubelet** resolves which profile applies in `getSeccompProfile` ([`helpers.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/kubelet/kuberuntime/helpers.go)). The container's `securityContext.seccompProfile` wins, then the pod's. For `Localhost` it joins `localhostProfile` to its seccomp root, `<root-dir>/seccomp`. With the default `--root-dir` that is `/var/lib/kubelet/seccomp`.
2. **The CRI** carries the result in `CreateContainer` as a `SecurityProfile` message. It holds a `profile_type` (`RuntimeDefault`, `Unconfined` or `Localhost`) and, for `Localhost`, an absolute path in `localhost_ref`.
3. **containerd** turns the message into the `linux.seccomp` section of the OCI runtime spec, in `GenerateSeccompSpecOpts` ([`seccomp_linux.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/sputil/seccomp_linux.go)). `RuntimeDefault` calls `seccomp.WithDefaultProfile()`. `Localhost` calls `seccomp.WithProfile(path)`, which reads the file and decodes it. `Unconfined` adds nothing. All of it happens inside `CreateContainer`, which is why a missing file shows up as `CreateContainerError`.
4. **runc** loads the filter in `runc init`, the process that becomes the container. `InitSeccomp` ([`seccomp_linux.go`](https://github.com/opencontainers/runc/blob/v1.6.1/libcontainer/seccomp/seccomp_linux.go)) builds the rules with libseccomp. `PatchAndLoad` exports them as BPF with `seccomp_export_bpf` and puts a stub in front. Then runc loads the result itself, with `seccomp(2)`, or with `prctl(2)` when no filter flag is set. It never calls libseccomp's `seccomp_load`.

For a syscall number above the highest one the profile names, the stub returns `ENOSYS` instead of the profile's default action. runc leaves the stub out when the default action is `SCMP_ACT_ALLOW`, `SCMP_ACT_LOG` or `SCMP_ACT_TRACE`.

When runc loads the filter depends on one field of the pod. `allowPrivilegeEscalation: false` becomes `no_new_privs`, and runc then loads the filter as close to `execve` as it can. Without it, loading is a privileged operation: runc loads the filter before it drops capabilities and switches user, and those calls run under the filter. A hand-written allow-list then has to cover runc's own syscalls as well as the application's.

`kubectl exec` does not get around the filter: runc's `setns_init_linux.go` loads the profile into the new process the same way.

## What a pod gets

The API field has three types, and in two more cases the field does not decide.

- **`Unconfined`.** The spec gets no `linux.seccomp` section, and the container runs with no filter.
- **`RuntimeDefault`.** The container runtime's own profile. The next section counts what containerd's allows.
- **`Localhost`.** A file on the node, named in `localhostProfile`. API validation rejects an absolute path (`must be a relative path`) and any `..` element.
- **Field unset.** The kubelet sends `Unconfined`, unless `seccompDefault` is on. Then it sends `RuntimeDefault`.
- **`privileged: true`.** containerd returns before it looks at the profile. The container gets no filter, whatever the field says.

`seccompDefault` is a field of `KubeletConfiguration` with the default `false`. The flag `--seccomp-default` does the same, and either one turns it on. It has been stable since v1.27 ([KEP-2413](https://github.com/kubernetes/enhancements/tree/9a124fd29d1f9ddf2ff455c49a630e3181992c25/keps/sig-node/2413-seccomp-by-default)).

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
seccompDefault: true
```

The setting is per node, and the pod object does not change: the tutorial says enabling it will not "change the Kubernetes `securityContext.seccompProfile` API field". The same manifest on a node without the setting runs unfiltered, and nothing in `kubectl get pod -o yaml` shows the difference.

Two details sit outside the field:

- **The pause container.** The kubelet asks for `RuntimeDefault` for every pod sandbox, without reading the pod's field.
- **The old annotations.** `seccomp.security.alpha.kubernetes.io/pod` is ignored. The API server answers with the warning `non-functional in v1.27+; use the "seccompProfile" field instead`.

containerd's own option `unset_seccomp_profile` applies only when the CRI request carries no seccomp message. The `v1.37.4` kubelet always sends one, so the option does nothing for its pods.

## What RuntimeDefault allows in containerd

containerd's default profile is Go code, not a file on the node. It is the function `DefaultProfile` in [`contrib/seccomp/seccomp_default.go`](https://github.com/containerd/containerd/blob/v2.4.4/contrib/seccomp/seccomp_default.go). The function takes the container's spec as its argument, so the result depends on the node's architecture, its kernel version and the container's capabilities.

![Stacked bar chart of the 385 syscalls that libseccomp v2.6.2 lists for x86-64, split by what containerd v2.4.4's default profile does with them for a container with containerd's 14 default capabilities on an amd64 node with kernel 4.8 or later. 309 are allowed for any arguments. 3 are allowed for some argument values: clone, personality and socket. 39 are allowed only with an added capability, among them mount, bpf, unshare, setns, perf_event_open, clock_settime and clone3. 34 are in no rule and are denied, among them the io_uring syscalls, keyctl, add_key, kexec_load, pivot_root and userfaultfd.](./images/seccomp-default-profile-chart.svg)

*containerd's default profile against the 385 syscalls of x86-64. Counted from the two source files, not measured on a node.*

libseccomp `v2.6.2` lists 385 syscalls for x86-64 in [`src/syscalls.csv`](https://github.com/seccomp/libseccomp/blob/v2.6.2/src/syscalls.csv), a table its header dates to Linux `v7.1.0-rc4`. I counted what the profile does with each of them for a container with containerd's 14 default capabilities on an amd64 node. The count comes from a script that read both files as text.

- **309 are allowed for any arguments.**
- **3 are allowed for some argument values.**
  - `socket`, for the address families in the file's list. The list leaves out `AF_ALG` and `AF_VSOCK`, each with a comment saying why.
  - `personality`, for five values.
  - `clone`, unless the flags ask for a new namespace.
- **39 are allowed only with an added capability.** `CAP_SYS_ADMIN` alone adds 23 names, among them `mount`, `unshare`, `setns` and `bpf`. `clone3` is in this group. Without `CAP_SYS_ADMIN` the profile answers it with `ENOSYS`.
- **34 are in no rule.** The three `io_uring` syscalls are here, with `keyctl`, `add_key`, `kexec_load`, `pivot_root` and `userfaultfd`.

The default action is `SCMP_ACT_ERRNO` with no errno set, which runc turns into `EPERM`.

So `RuntimeDefault` is not one list. A container with `capabilities.add: ["SYS_ADMIN"]` gets a wider seccomp profile as well as the capability. Other runtimes have their own. The reference page says it is possible that the default profiles "differ between container runtimes and their release versions".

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

- **`defaultAction`** is the only required key. It applies to every syscall no rule matches.
- **`defaultErrnoRet`** is the errno for a default action of `SCMP_ACT_ERRNO`. Left out, it is `EPERM`.
- **`architectures`** lists more calling conventions the rules cover. The native one is always included.
- **`flags`** are passed to `seccomp(2)`. `SECCOMP_FILTER_FLAG_LOG` asks the kernel to log every action except allow. Without it, a syscall denied with `SCMP_ACT_ERRNO` leaves no record unless the process is being audited. runc sets `SECCOMP_FILTER_FLAG_SPEC_ALLOW` when a profile has no `flags` key, and only the listed flags when it has one.
- **`syscalls`** is a list of rules. Each has `names` and an `action`, and may have an `errnoRet` and `args`. An `args` entry compares one argument: `index`, `value`, an `op` such as `SCMP_CMP_EQ`, and `valueTwo` for `SCMP_CMP_MASKED_EQ`.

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

I checked the profile against the runtime spec's JSON schema at `v1.3.0`, and its 54 names against libseccomp's table. No kernel loaded it for this post. The list fits one image on the tutorial's cluster. Another image needs its own, from a recording.

A profile written for Docker does not carry over. Docker's default, `seccomp/default.json` in `moby/profiles`, uses the keys `archMap`, `includes` and `excludes`, which are Docker's extensions. Of its 60 rules, 24 carry such a condition. containerd decodes the file into the runtime spec's type, which has none of those keys, so the conditions never reach runc. The rule that allows `mount` for `CAP_SYS_ADMIN` arrives as a rule that allows `mount`.

## Finding the syscalls a workload makes

The log action records what a container calls without blocking anything. The tutorial's `audit.json` is one line, `{"defaultAction": "SCMP_ACT_LOG"}`. With it as the `Localhost` profile, the kernel writes an audit record of type 1326 for each syscall. The tutorial shows this one, wrapped here:

```text
audit: type=1326 audit(1594067860.484:14536): auid=4294967295 uid=0 gid=0
ses=4294967295 pid=29064 comm="http-echo" exe="/http-echo" sig=0
arch=c000003e syscall=51 compat=0 ip=0x46fe1f code=0x7ffc0000
```

- **`syscall=51`** is a number. libseccomp's `scmp_sys_resolver` turns numbers into names. Its table has 51 on x86-64 as `getsockname`.
- **`code=0x7ffc0000`** is the action: `SCMP_ACT_LOG` in libseccomp's header.

The tutorial reads the records from `/var/log/syslog`. The Security Profiles Operator's documentation expects `/var/log/audit/audit.log` when auditd runs, and `/var/log/syslog` otherwise. `/proc/sys/kernel/seccomp/actions_logged` lists the actions the kernel is allowed to log.

A recording holds only what the workload did while it was watched. A code path that did not run is missing from the list. So is a short-lived process that exits before the log reader sees it, which the operator's documentation warns about for its log-based recorder.

## What the Pod Security Standards require

The [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) check the field, not the filter.

- **Baseline** forbids an explicit `Unconfined`. An unset field passes.
- **Restricted** requires `RuntimeDefault` or `Localhost`, set at the pod level or on every container. An unset field fails with this message (wrapped here):

```text
pod or container "<name>" must set securityContext.seccompProfile.type to
"RuntimeDefault" or "Localhost"
```

`seccompDefault` does not satisfy Restricted, because it never writes the field. A namespace that enforces Restricted needs the field in every manifest.

## In production

Two decisions cover most of it: which default every node has, and how profile files reach the nodes.

**The default.** Turn on `seccompDefault` in the kubelet configuration of every node pool. The tutorial recommends enabling it "on a subset of your nodes" first: a workload that needs a syscall outside the default fails only at run time. The way back for one workload is an explicit `Unconfined` or a `Localhost` profile on that pod.

**The files.** A `Localhost` file has to exist on a node before a pod that names it starts there. It can be part of the node image. The [Security Profiles Operator](https://github.com/kubernetes-sigs/security-profiles-operator/tree/v1.1.3) does it from the API. At `v1.1.3`:

- **Install.** One manifest, `deploy/operator.yaml`, after cert-manager. It requires Kubernetes v1.30 or later.
- **What runs.** In the namespace `security-profiles-operator`:
  - a manager Deployment;
  - a webhook Deployment;
  - the DaemonSet `spod`, which writes the files on each node.
- **The resource.** `SeccompProfile`, in `security-profiles-operator.x-k8s.io/v1`, cluster scoped, short name `sp`. Manifests written for `v1beta1` no longer apply: `1.1.0` removed the old API versions.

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

The daemon writes that profile to one path on every node. `status.localhostProfile` holds the value for the pod, here `operator/profile1.json`:

```text
/var/lib/kubelet/seccomp/operator/profile1.json
```

`baseProfileName` merges in another `SeccompProfile`. The operator's example `runc-v1.6.0`, applied first, holds 45 syscalls that runc needs to start a container, so the profile itself lists only the application's. A finalizer keeps a profile from being deleted while pods use it. `ProfileRecording` records a profile from a running workload, from the audit log or with eBPF.

**What it costs.** Every syscall of a filtered container runs the filter. runc turns on libseccomp's binary tree optimization once a profile names more than 32 syscalls.

**What it cannot do.** A filter cannot look at paths or any other data behind a pointer. Which syscall names resolve is decided by the libseccomp that runc uses. The runc `v1.6.1` release binaries link libseccomp `2.6.2`, whose changelog lists fixes for filters that were generated wrong.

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

# On the node: the seccomp section containerd generated (from the tutorial)
crictl inspect <container-id> | jq .info.runtimeSpec.linux.seccomp

# On the node: "Seccomp: 2" is filter mode, "Seccomp_filters" counts filters
grep Seccomp /proc/<pid>/status

# On the node: seccomp audit records, when auditd runs
grep 'type=1326' /var/log/audit/audit.log
```

- **`CreateContainerError` with `cannot load seccomp profile`.** containerd could not read the file. It is missing on this node, or `localhostProfile` does not match its path under the seccomp root. A kubelet with another `--root-dir` has another root.
- **`CreateContainerError` with `decoding seccomp profile failed`.** The file is not JSON, or a value has the wrong type.
- **`RunContainerError` with a runc message.** The file decoded, and runc refused it when the task started.
  - `is not a valid action for seccomp` or `is not a valid arch for seccomp`: a misspelled constant.
  - `errnoRet is only supported for SCMP_ACT_ERRNO and SCMP_ACT_TRACE actions`: an `errnoRet` or `defaultErrnoRet` on another action. Before runc 1.6 the value was ignored.
- **The container starts and a call fails with `EPERM`.** The default action of the profile. With `SECCOMP_FILTER_FLAG_LOG` in the profile, an audit record carries the syscall number.
- **A call fails with `ENOSYS`.** Its number is above the highest one in the profile, or it is `clone3` under containerd's default.
- **The container restarts in a loop.** The profile denies something the entrypoint needs. The tutorial's deny-everything profile ends in `CrashLoopBackOff`. With a kill action the process ends as though by `SIGSYS`.
- **The profile seems to do nothing.** Four causes:
  - The container is privileged.
  - The pod has no field and this node has no `seccompDefault`.
  - A syscall name is misspelled: runc skips a name it cannot resolve and says so only at debug level.
  - The file is in Docker's format and its conditions were dropped.
- **A profile from the operator is not on a node.** `kubectl get securityprofilenodestatuses -o wide` shows the state per node, and `status.message` says why.

## Where each reader goes next

The same profile is a default to roll out, a file to place or an error to read, depending on who holds it.

- **Platform teams.** Turn on `seccompDefault` on one node pool, then choose between the node image and the operator for `Localhost` files. A filter blocks without reporting, so pair it with something that watches: [Inside Falco](/blog/inside-falco/).
- **CKS candidates.** Work through the tutorial on a `kind` cluster: a file under `/var/lib/kubelet/seccomp`, a relative `localhostProfile`, then the event when the path is wrong. The other tools the curriculum names are in [the overview](/blog/kubernetes-security-tools-and-the-cks/).
- **Application teams.** Set `RuntimeDefault` and `allowPrivilegeEscalation: false` in the manifest, so the pod does not depend on a node setting. Watching what the container calls over time is Falco's job: [Inside Falco](/blog/inside-falco/).

The names in this post were checked against Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1`, libseccomp `v2.6.2`, the OCI runtime spec `v1.3.0`, `moby/profiles` `seccomp/v0.3.0`, the Security Profiles Operator `v1.1.3`, the `release-1.37` branch of `kubernetes/website`, and the man pages and kernel documentation as published on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. Two scripts ran in a container: one counted the syscalls in containerd's default profile, and one validated the example profile against the runtime spec's schema. If a kubelet or a runtime behaves differently from what is described, I'd like to hear about it in `#sig-node` on Kubernetes Slack, or in `#security-profiles-operator` for the operator.
