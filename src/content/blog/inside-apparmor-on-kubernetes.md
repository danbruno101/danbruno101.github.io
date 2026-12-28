---
title: "Inside AppArmor on Kubernetes"
description: "How a pod's appArmorProfile becomes confinement in the kernel: AppArmor as a Linux Security Module, the profile language on one profile, loading profiles on a node, the path through the kubelet, containerd and runc, the 29 rules of containerd's default profile, the Pod Security Standards, and what to check when a container does not start or a denial leaves no record."
pubDate: 2026-12-28T18:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 2
---

A Deployment that names a `Localhost` AppArmor profile starts on the nodes where the profile is loaded and stays in `CreateContainerError` on the others. The pod's event has the reason `Failed`. The kubernetes.io tutorial shows its message (wrapped here):

```text
Error: failed to get container spec opts: failed to generate apparmor spec opts:
apparmor profile not found k8s-apparmor-example-allow-write
```

The quieter failure is a denial with no record. A rule written with `deny` refuses the access, and by default the kernel logs nothing about it.

AppArmor is a Linux Security Module: the kernel checks what a confined process does with files, capabilities and sockets against a profile, a set of rules loaded into the kernel under a name. Kubernetes enforces none of it. It carries a profile name from the pod spec to the container runtime, and the low-level runtime asks the kernel to put the container's process under that profile.

AppArmor is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam. [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. The same curriculum line names seccomp, which filters syscalls by number and cannot tell one path from another ([Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/)). This post follows one profile from a file on a node to a confined process, for three readers:

- **Platform teams** who have to get the same profiles loaded on every node, and loaded again after a reboot.
- **CKS candidates** who have to load a profile on a node, name it in a pod and show that it applies, with `kubernetes.io` open.
- **Application teams** whose container gets `Permission denied` on a path whose mode bits allow the access.

Everything below was read from Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1` and AppArmor `v5.0.2`; the full list of sources is at the end.

## Where the CKS puts it

The curriculum v1.37 lists AppArmor under System Hardening, which is 10% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Appropriately use kernel hardening tools such as AppArmor, seccomp". The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) includes `kubernetes.io/docs/`, where the tutorial [Restrict a Container's Access to Resources with AppArmor](https://v1-37.docs.kubernetes.io/docs/tutorials/security/apparmor/) covers the pod field and one example profile. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that each node is reached with `ssh`, that `sudo -i` gives elevated privileges there, and that man pages are installed. That matters because a profile is loaded on a node, by root. The curriculum names no container runtime, and the allowed docs list has no entry for AppArmor's own documentation.

## What the kernel does with a profile

The Linux Security Module (LSM) framework is a set of hooks at the points where the kernel decides on access, and a security module answers them. Three statements of the [kernel documentation](https://docs.kernel.org/admin-guide/LSM/index.html) matter on a node.

- **It is not a loadable module.** The list of LSMs is fixed at build time with `CONFIG_LSM` and can be changed at boot with `lsm=`.
- **One major module at most.** The capability module is always there, with any number of "minor" modules and "at most one 'major' module". AppArmor and SELinux are both major, so a node runs one or the other.
- **The active list is readable.** `/sys/kernel/security/lsm` holds it.

![A container process, under one profile from the execve of its entrypoint, opens a path, uses a capability, creates a socket, mounts or sends a signal. In the Linux kernel the LSM hooks call AppArmor, which checks the operation against the rules of the task's profile. A rule allows it: the operation goes on. No rule in enforce mode: refused, logged as DENIED. A deny rule: refused, no log without audit. No rule in complain mode: it goes on, logged as ALLOWED. On the right, the kubelet, containerd and runc init carry the profile name from the pod to the process, and apparmor_parser loads profiles on every node before any pod.](./images/apparmor-where-it-sits.svg)

*The profile has to be in the kernel before a pod asks for it.*

AppArmor implements "a task centered policy" ([kernel documentation](https://docs.kernel.org/admin-guide/LSM/apparmor.html)). A task with no profile is unconfined and has plain Unix permissions. A profile's restrictions come on top of those and, in the words of the project's [README](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/README.md), "can be used to restrict the superuser". File rules name paths.

A profile is text. `apparmor_parser` compiles it and loads the result into the kernel. Each profile has a mode, set by a flag ([`apparmor.d(5)`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/parser/apparmor.d.pod)):

- **`enforce`**, the default. An operation no rule grants is refused with `EACCES` or `EPERM` and logged as `DENIED`.
- **`complain`**. An operation no rule grants is allowed and logged as `ALLOWED`. A `deny` rule still denies.
- **`kill`**. As `enforce`, and the task also gets a signal that kills it.
- **`default_allow`**, **`prompt`** and **`unconfined`**. The first allows what no rule covers, the second asks user space for a decision, and the third is for debugging.

A profile takes hold at `execve`. [`apparmor(7)`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/parser/apparmor.pod) says "a process that is already running unconfined cannot be confined". A profile whose head carries a path attaches when an unconfined process executes that program. A profile with only a name "will only be used if a transition explicitly specifies the profile name" (`apparmor.d(5)`). Container profiles are the second kind, and runc is the one that asks.

A refused operation produces an audit record. This one is from `apparmor(7)`:

```text
audit(1386511672.613:239): apparmor="DENIED" operation="open"
  parent=7589 profile="/tmp/sh" name="/bin/uname" pid=7605
  comm="sh" requested_mask="r" denied_mask="r" fsuid=0 ouid=0
```

`profile` is the profile that refused, `name` the path and `denied_mask` the missing permission. With auditd running the record goes to `/var/log/audit/audit.log`. Without it the record goes to the kernel log, and from there to syslog.

The same man page says: "By default, operations that trigger `deny` rules are not logged." A `deny` is silent unless the rule also says `audit`, or `noquiet` is written to `/sys/module/apparmor/parameters/audit`.

## The profile language, on one profile

A profile is a head and a block of rules, each ending in a comma. The order of the rules does not matter. This one is written for the `hashicorp/http-echo:1.0` image of the kubernetes.io examples, whose binary is `/http-echo`:

```text
abi <abi/4.0>,
include <tunables/global>

profile k8s-http-echo flags=(attach_disconnected,mediate_deleted) {
  include <abstractions/base>

  # Files: an allow-list. A path with no rule is refused.
  /http-echo          mr,
  /etc/ssl/certs/**   r,
  owner /tmp/**       rw,

  # Network: TCP over IPv4 and IPv6.
  network inet  stream,
  network inet6 stream,

  # Capabilities: only the one listed.
  capability net_bind_service,

  # An explicit denial, logged because of "audit".
  audit deny @{PROC}/sys/** w,

  # runc stops the container with a signal.
  signal (receive) peer=runc,
}
```

- **`abi`** names the feature set the profile was written for. Without the line the parser uses a default that, per `apparmor.d(5)`, "does not support new features added in AppArmor 3 or later".
- **`include`** pulls in another file. A name in angle brackets is relative to `/etc/apparmor.d`. `tunables/global` defines variables such as `@{PROC}`. [`abstractions/base`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/profiles/apparmor.d/abstractions/base) holds what nearly every program needs: the dynamic loader, shared libraries, `/dev/null`, and signals from unconfined processes.
- **The head** gives the name that the kernel lists and the pod refers to. It has no path, so the profile applies only when asked for by name.
- **The flags** set the mode and a few behaviors. With no mode flag the profile enforces. `mediate_deleted` checks deleted files as if they still existed. `attach_disconnected` mediates objects from outside the task's namespace as though they were inside it, and the man page calls it "unsafe". containerd's default profile sets both flags.
- **File rules** are a path glob and permissions.
  - `r` is read, `w` write, `a` append, `m` map as executable, `k` lock and `l` link.
  - Execute permissions say which profile the new program runs under: `ix` the same one, `px` its own, `ux` none.
  - `*` stops at a `/` and `**` does not. A rule matches a directory only if it ends in `/`.
  - `owner` limits a rule to files the process owns.
- **Network rules** are coarse: a check on the family and type of a socket.
- **Capability rules** list what the process may use. The check comes on top of the container's own capability set and adds nothing to it.
- **`deny`** takes a permission away even where another rule of the same priority grants it, and it still denies in complain mode. **`audit`** logs every match.
- **The signal rule** is there because AppArmor `v5.0.2` ships a profile named [`runc`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/profiles/apparmor.d/runc) that only gives the runc binary a label of its own. On a node that loads it, runc's signals no longer come from `unconfined`, the one sender `abstractions/base` allows. containerd's default profile has the same rule.

Ubuntu's `apparmor_parser` `4.0.1` compiled this profile for this post, against the abstractions of the `v5.0.2` tree. No kernel loaded it, and its rules are an illustration: a real list comes from a recording in complain mode.

## Loading a profile and checking it

Loaded profiles live in kernel memory, so every command but the last runs on the node, as root.

```bash
# Compile and load, replacing a loaded profile of the same name
apparmor_parser -r /etc/apparmor.d/k8s-http-echo

# Check the syntax only: no load, no cache, no privilege needed
apparmor_parser -Q -K /etc/apparmor.d/k8s-http-echo

# Every loaded profile with its mode, one per line
cat /sys/kernel/security/apparmor/profiles

# Counts of profiles and of confined processes, by mode
aa-status

# From the cluster: the profile of the container's first process
kubectl exec <pod> -- cat /proc/1/attr/current
```

The last command prints the name and the mode. The tutorial shows `cri-containerd.apparmor.d (enforce)`. Two things are easy to get wrong.

- **The name is in the profile, not in the file name.** The pod and the kernel's list use the word after `profile`.
- **A load does not survive a reboot.** At boot the `apparmor.service` unit loads what is under `/etc/apparmor.d`. A profile piped into `apparmor_parser` over `ssh`, as in the tutorial, is gone after the node restarts.

## From the pod spec to the kernel

The pod asks with `securityContext.appArmorProfile`, on the pod or on a container. The container's value wins. The field arrived as beta in v1.30 and is stable since v1.31 (feature gate [`AppArmorFields`](https://github.com/kubernetes/website/blob/release-1.37/content/en/docs/reference/command-line-tools-reference/feature-gates/AppArmorFields.md)). It has a `type` and, for `Localhost`, a `localhostProfile`: the name of a profile loaded on the node. It is not a path. `kube-apiserver` rejects a value padded with whitespace and a `localhostProfile` on any other type.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: http-echo
spec:
  securityContext:
    appArmorProfile:
      type: Localhost
      localhostProfile: k8s-http-echo
  containers:
  - name: http-echo
    image: hashicorp/http-echo:1.0
    args: ["-text=confined"]
```

![Sequence diagram with four lanes: kubelet, containerd, runc init and kernel. 1: at admission the kubelet asks whether AppArmor is enabled on this host. If not, the pod is Failed with the reason AppArmor. 2: CRI CreateContainer carries a SecurityProfile with a type and a localhost_ref. 3: containerd checks that a Localhost name is loaded, or loads its template for RuntimeDefault, and sets process.apparmorProfile in the OCI spec. A name that is not loaded returns CreateContainerError. 4: CRI StartContainer, then runc create. 5: runc init writes "exec name" into /proc/thread-self/attr/apparmor/exec. 6: at the execve of the entrypoint the kernel switches the process to the profile.](./images/apparmor-pod-to-profile.svg)

*One container, from admission on the node to `execve`.*

- **The kubelet (steps 1 and 2)** checks the host once, when it starts ([`validate.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/security/apparmor/validate.go)): `/sys/kernel/security/apparmor` exists and `/sys/module/apparmor/parameters/enabled` starts with `Y`. A pod that asks for anything other than `Unconfined` on a host that fails the check is rejected. The kubelet does not look at which profiles are loaded. It sends the profile in the Container Runtime Interface (CRI) call `CreateContainer`, as a `SecurityProfile` message with a `profile_type` and, for `Localhost`, the name in `localhost_ref`.
- **containerd (step 3)** makes its own check first: the kernel test above, `/sbin/apparmor_parser` on disk, no `container` variable in its environment, and `disable_apparmor` not set in `config.toml`. Then `GenerateApparmorSpecOpts` ([`apparmor_linux.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/sputil/apparmor_linux.go)) decides. For `Localhost` it reads `/sys/kernel/security/apparmor/profiles` and looks for a line that starts with the name. The result goes into `process.apparmorProfile` of the Open Container Initiative (OCI) runtime spec.
- **runc (steps 4 to 6)** applies the name in `runc init` ([`apparmor_linux.go`](https://github.com/opencontainers/runc/blob/v1.6.1/libcontainer/apparmor/apparmor_linux.go)). It writes `exec <name>` to `/proc/thread-self/attr/apparmor/exec`, a request for the next `execve`. `runc init` itself stays as it was. The kernel switches the process at the `execve` of the entrypoint.

That order is why a container profile needs no rules for runc's own mounts and `pivot_root`. `kubectl exec` gets the same profile: containerd copies the container's process spec for the new process.

What a container gets, on a node where containerd sees AppArmor:

- **`Unconfined`.** No profile.
- **`RuntimeDefault`.** The container runtime's default profile (next section).
- **`Localhost`.** The named profile.
- **Field unset.** The kubelet sends nothing, and containerd applies its default. This is the opposite of seccomp, where an unset field means no filter.
- **`privileged: true`.** No profile for `RuntimeDefault` or an unset field. An explicit `Localhost` profile is still applied.

On a node without AppArmor an unset field means no confinement and no message. The pause container gets no profile on any node.

**The old annotation.** Its key is the prefix below followed by the container's name. Its value is `runtime/default`, `unconfined` or `localhost/<name>`.

```text
container.apparmor.security.beta.kubernetes.io/
```

At `v1.37.4` the API server copies it into the field when a pod is created without one and warns `deprecated since v1.30`. It rejects a pod where the two disagree. The kubelet still reads the annotation when a container has no field.

## What RuntimeDefault is in containerd

containerd's default profile is named `cri-containerd.apparmor.d`, and no file on the node holds it. When a container first needs it, `LoadDefaultProfile` ([`apparmor.go`](https://github.com/containerd/containerd/blob/v2.4.4/contrib/apparmor/apparmor.go)) looks for the name in the kernel's list. If it is absent, containerd renders a Go template to a temporary file, runs `apparmor_parser -Kr` on it and deletes the file.

![Bar chart of the 29 rules of cri-containerd.apparmor.d as containerd v2.4.4 generates it, by kind. File: 1 allow and 14 deny, under /proc and /sys. Signal: 6 allow, from unconfined, runc, crun, containerd and the profile itself. Network: 1 allow and 2 deny, for alg and vsock. Ptrace: 2 allow, within the profile. Mount: 1 allow for umount and 1 deny for mount. Capability: 1 allow, for all of them. In total 12 rules allow and 17 deny.](./images/apparmor-default-profile-rules.svg)

*The default profile allows by kind and then takes away. Counted from the template, not read from a node.*

The [template](https://github.com/containerd/containerd/blob/v2.4.4/contrib/apparmor/template.go) was rendered for this post as containerd renders it on a node with `abi/3.0`, `tunables/global` and `abstractions/base` under `/etc/apparmor.d`, with containerd itself unconfined. The result has 29 rules: 12 allow and 17 deny.

- **Three bare rules allow everything of their kind:** `file,`, `network,` and `capability,`. So the profile takes no capability away.
- **Fourteen rules deny file access.** Six cover `/proc`: writes outside the per-process directories, most of `/proc/sys`, and any access to `/proc/sysrq-trigger` and `/proc/kcore`. Eight cover `/sys`, among them `/sys/firmware/**` and `/sys/kernel/security/**`.
- **`deny mount,`** refuses every mount. `umount,` is allowed.
- **Two rules deny sockets** of the families `alg` and `vsock`.

All 17 denials are written with `deny` and without `audit`, so a container that runs into one finds nothing in the log.

A profile already loaded under the name is used as it is. A containerd upgrade that changes the template therefore changes nothing on a running node, until the node reboots or someone removes the old profile.

## What the Pod Security Standards require

The [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) check the field and the old annotation, not the node.

- **Baseline** allows an unset field, `RuntimeDefault` and `Localhost`. It forbids `Unconfined`, with the reason `forbidden AppArmor profile`.
- **Restricted** adds nothing for AppArmor. An unset field passes, where seccomp under Restricted needs the field set ([What the Pod Security Standards require](/blog/inside-seccomp-on-kubernetes/#what-the-pod-security-standards-require)).

No level knows whether the node has AppArmor.

## In production

Running AppArmor for a fleet is two jobs: AppArmor on every node, and the same profiles loaded on every node.

**The kernel and the tools.** The node image needs AppArmor enabled in the kernel and the user-space package that brings `apparmor_parser`. The tutorial names Ubuntu and SUSE as distributions that enable it by default.

**The profiles.** The tutorial states the constraint: "The scheduler is not aware of which profiles are loaded onto which Node". Either every node has every profile, or nodes carry a label per profile and pods a node selector. Files under `/etc/apparmor.d` in the node image are loaded at boot. The Security Profiles Operator loads them from the API with its `AppArmorProfile` kind, which is off until `enableAppArmor` is set: [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/#in-production).

**Writing one.** Start from a profile with `flags=(complain)`, run the workload under it and read the `ALLOWED` records. `aa-logprof` scans the log and proposes changes to the profiles under `/etc/apparmor.d`. A recording holds only the code paths that ran.

**What it costs.** The kernel checks every mediated operation of a confined process. The other cost is upkeep: one allow-list per image, and a missing rule shows up only at run time.

**What it cannot do.** It does not filter syscalls: that is seccomp. It cannot confine a process that is already running unconfined. It does not hold against every capability: `apparmor.d(5)` says that granting some of them "renders AppArmor confinement for that domain advisory". It does not exist on Windows nodes, and the API rejects the field on a pod whose `os.name` is `windows`.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# On the node: "Y" when AppArmor is enabled in the kernel
cat /sys/module/apparmor/parameters/enabled

# On the node: the active security modules
cat /sys/kernel/security/lsm

# On the node: is the profile loaded, and in which mode
grep k8s-http-echo /sys/kernel/security/apparmor/profiles

# On the node: the parser containerd looks for
ls -l /sbin/apparmor_parser

# Why a pod is Failed: reason and message
kubectl get pod <pod> -o jsonpath='{.status.reason} {.status.message}'

# Why a container is waiting: reason and message
kubectl get pod <pod> \
  -o jsonpath='{.status.containerStatuses[*].state.waiting}'

# On the node: the name containerd wrote into the spec
crictl inspect <container-id> | jq .info.runtimeSpec.process.apparmorProfile

# On the node: the profile a container process runs under
cat /proc/<pid>/attr/current

# On the node: denials, with auditd and without
grep 'apparmor="DENIED"' /var/log/audit/audit.log
dmesg | grep 'apparmor="DENIED"'
```

- **The pod is `Failed` with the reason `AppArmor`.** The message ends in `AppArmor is not enabled on the host`. The pod sets `RuntimeDefault` or `Localhost`, and the kubelet found no AppArmor on the host when it started.
- **`CreateContainerError` with `apparmor profile not found <name>`.** containerd did not find the name in the kernel's list.
  - The profile is not loaded on this node, or was lost at a reboot.
  - `localhostProfile` holds a file name or a path where the profile's name belongs.
- **`CreateContainerError` with `apparmor is not supported`.** The kubelet's check passed and containerd's did not: `/sbin/apparmor_parser` is missing, or `disable_apparmor` is `true`. On such a node a pod with no field runs unconfined, with no error.
- **`Permission denied`, and no record.** A `deny` rule refused it. containerd's default profile has 17 of them. To see them, write `noquiet` to `/sys/module/apparmor/parameters/audit`.
- **The profile seems to do nothing.** Three causes:
  - The list shows it as `(complain)`. containerd matches the name, whatever the mode.
  - The container is privileged and the field is unset or `RuntimeDefault`.
  - `/proc/<pid>/attr/current` does not show the profile: the node has no AppArmor, or containerd does not see it.
- **The default profile is older than containerd.** It was loaded before an upgrade, and containerd does not replace a loaded profile. A reboot clears it.
- **The API server refuses the pod.** `apparmor type in annotation and field must match` is an old annotation left next to the field.

## Where each reader goes next

The next step depends on who holds the profile.

- **Platform teams.** Put the profiles under `/etc/apparmor.d` in the node image or have an operator load them, and check the kernel's list on a rebooted node before trusting either. The operator is described in [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/#in-production).
- **CKS candidates.** Work through the tutorial on nodes that have AppArmor: load a profile with `apparmor_parser`, name it in `localhostProfile`, read `/proc/1/attr/current`, then name a profile that is not loaded and read the event. The other tool of the same curriculum line has the opposite default: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).
- **Application teams.** Ask the platform team for the `DENIED` record before asking for a rule, and name a `Localhost` profile only once it is loaded on every node the pod can reach. Two Kubesec rules, `ApparmorAny` and `ApparmorUnconfined`, score the field before the manifest reaches a cluster: [Inside Kubesec](/blog/inside-kubesec/).

The names in this post were checked against Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1`, AppArmor `v5.0.2`, the OCI runtime spec `v1.3.0`, the Security Profiles Operator `v1.1.3`, Kubesec `v2.15.0`, the `release-1.37` branch of `kubernetes/website` and the kernel documentation as published on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. No kernel with AppArmor was at hand either, so no profile here was loaded or enforced. Three things ran in a container, on text only. A script rendered containerd's template and counted its rules. Ubuntu's `apparmor_parser` `4.0.1`, which is not `v5.0.2`, compiled that render and the example profile with `-Q`. A script checked a pod manifest naming the example profile against the API schema of `v1.37.4`. If the kubelet, containerd or runc behaves differently from what is described, I'd like to hear about it in `#sig-node` on Kubernetes Slack. For AppArmor itself the project's README names the [AppArmor mailing list](https://lists.ubuntu.com/mailman/listinfo/apparmor).
