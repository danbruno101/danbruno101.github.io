---
title: "Inside AppArmor on Kubernetes"
description: "How a pod's appArmorProfile becomes confinement in the kernel: AppArmor as a Linux Security Module, the profile language on one profile, loading profiles on a node, the path through the kubelet, containerd and runc, the 29 rules of containerd's default profile, the Pod Security Standards, and what to check when a container does not start or a denial leaves no record."
pubDate: 2026-11-09
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 2
---

A process running as root in a container tries to create a file in `/tmp` and gets `Permission denied`. The pod is `Running`, and its status gives no reason. The node's log has no record of a refusal.

The node's kernel refused it, on the word of an AppArmor profile. The [kubernetes.io tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/apparmor/) produces this on purpose, with a profile that has the rule `deny /** w,`:

```text
$ kubectl exec hello-apparmor -- touch /tmp/test
touch: /tmp/test: Permission denied
```

The missing record is by design. A rule written with `deny` refuses the access, and by default the kernel logs nothing when it does.

AppArmor is a Linux Security Module: the kernel checks what a confined process does with files, capabilities and sockets against a profile, a set of rules loaded into the kernel under a name. Kubernetes loads no profile and checks no access. A pod names a profile that is already in the node's kernel, the kubelet hands the name to the container runtime, and the low-level runtime asks the kernel to apply it.

The Certified Kubernetes Security Specialist (CKS) curriculum names AppArmor ([the overview](/blog/kubernetes-security-tools-and-the-cks/)). The same line names [seccomp](/blog/inside-seccomp-on-kubernetes/), which filters syscalls by number and cannot tell one path from another. This post follows one profile from a file on a node to a confined process, for three readers:

- **Platform teams** who have to get the same profiles loaded on every node, and loaded again after a reboot.
- **CKS candidates** who have to load a profile on a node, name it in a pod and show that it applies, with `kubernetes.io` open.
- **Application teams** whose container gets `Permission denied` on a path whose mode bits allow the access.

Everything below was read from Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1` and AppArmor `v5.0.2`; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 lists AppArmor under System Hardening, which is 10% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Appropriately use kernel hardening tools such as AppArmor, seccomp". It names no container runtime.

The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) includes `kubernetes.io/docs/`, where the tutorial [Restrict a Container's Access to Resources with AppArmor](https://v1-37.docs.kubernetes.io/docs/tutorials/security/apparmor/) covers the pod field and one example profile. The list has no entry for AppArmor's own documentation. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that `sudo -i` gives elevated privileges on any node and that the SSH hosts have `man` and man pages pre-installed. Both matter: root loads a profile on the node, and AppArmor's reference is its man pages, such as `apparmor.d(5)` and `apparmor_parser(8)`.

## What the kernel does with a profile

The Linux Security Module (LSM) framework is a set of hooks at the points where the kernel decides on access, and a security module answers them. Per the [kernel documentation](https://docs.kernel.org/admin-guide/LSM/index.html), the list of modules is fixed at build time with `CONFIG_LSM`, can be changed at boot with `lsm=`, and is readable in `/sys/kernel/security/lsm`. A kernel runs "at most one 'major' module". AppArmor and SELinux are both major, so a node has one or the other.

A task with no profile is unconfined and has plain Unix permissions. A profile's restrictions come on top of those and "can be used to restrict the superuser" ([README](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/README.md)).

A profile is text. `apparmor_parser` compiles it and loads the result into the kernel. Each profile has a mode, set by a flag ([`apparmor.d(5)`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/parser/apparmor.d.pod)). Two of the six matter here:

- **`enforce`**, the default. An operation no rule grants is refused with `EACCES` or `EPERM` and logged as `DENIED`.
- **`complain`**. An operation no rule grants is allowed and logged as `ALLOWED`. A `deny` rule still denies where the kernel carries explicit denials, which the man page says not every kernel does.

A profile takes hold at `execve`. [`apparmor(7)`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/parser/apparmor.pod) says "a process that is already running unconfined cannot be confined". A profile whose head carries a path attaches when an unconfined process executes that program. A profile with only a name "will only be used if a transition explicitly specifies the profile name" (`apparmor.d(5)`). Container profiles are the second kind, and runc is the one that asks.

A refused operation produces an audit record. This one is from `apparmor(7)`:

```text
audit(1386511672.613:239): apparmor="DENIED" operation="open"
  parent=7589 profile="/tmp/sh" name="/bin/uname" pid=7605
  comm="sh" requested_mask="r" denied_mask="r" fsuid=0 ouid=0
```

`profile` is the profile that refused, `name` the path and `denied_mask` the missing permission. With auditd running the record goes to `/var/log/audit/audit.log`, without it to the kernel log.

The same man page says: "By default, operations that trigger `deny` rules are not logged." A `deny` is silent unless the rule also says `audit`, or `noquiet` is written to `/sys/module/apparmor/parameters/audit`.

The four outcomes, and who put the profile there:

![A container process opens a path, uses a capability, creates a socket, mounts or sends a signal. In the kernel the LSM hooks call AppArmor, which checks the operation against the task's profile. A rule allows it: it goes on. No rule, enforce mode: refused, logged as DENIED. A deny rule: refused, no log without audit. No rule, complain mode: it goes on, logged as ALLOWED. On the right, the kubelet, containerd and runc init carry the profile name to the process, and apparmor_parser loads profiles on every node before any pod.](./images/apparmor-where-it-sits.svg)

*The profile has to be in the kernel before a pod asks for it.*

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

- **`abi`** names a feature file under `/etc/apparmor.d`. A feature the kernel supports and that file does not list is not enforced (`apparmor.d(5)`). A profile without the line, like the tutorial's, gets a default that "does not support new features added in AppArmor 3 or later".
- **`include`** pulls in another file, relative to `/etc/apparmor.d` when the name is in angle brackets. `tunables/global` defines variables such as `@{PROC}`. [`abstractions/base`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/profiles/apparmor.d/abstractions/base) holds what nearly every program needs: the dynamic loader, shared libraries, `/dev/null`, and signals from unconfined processes.
- **The head** gives the name. It has no path, so the profile applies only when asked for by name.
- **The flags.** With no mode flag the profile enforces.
  - `mediate_deleted` checks deleted files as if they still existed.
  - `attach_disconnected` mediates objects from outside the task's namespace as though they were inside it. The man page calls it "unsafe".
  - containerd's default profile sets both flags, so the example does too.
- **File rules** are a path glob and permissions.
  - `r` is read, `w` write, `a` append, `m` map as executable, `k` lock and `l` link.
  - Execute permissions say which profile the new program runs under: `ix` the same one, `px` its own, `ux` none.
  - `*` stops at a `/` and `**` does not.
  - A directory is looked up with a trailing `/`, so only a glob that can match that slash matches it: `/tmp/*/` and `/tmp/**` do, `/tmp/*` does not.
  - `owner` limits a rule to files the process owns.
- **Network rules** under `abi/4.0` are coarse: a check on the family and type of a socket. The `ip=` and `port=` conditions in `apparmor.d(5)` at `v5.0.2` need a feature that `abi/5.0` lists and `abi/4.0` does not.
- **Capability rules** list what the process may use. The check comes on top of the container's own capability set and adds nothing to it.
- **`deny`** takes a permission away even where another rule of the same priority grants it.
- **`audit`** logs every match.
- **The signal rule** lets runc stop the container. Without it, a runc that runs under AppArmor's own `runc` profile is not allowed to signal the container.
  - AppArmor `v5.0.2` ships that [`runc` profile](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/profiles/apparmor.d/runc). It restricts nothing. It gives a runc under `/usr/bin` or `/usr/sbin` the label `runc` instead of `unconfined`.
  - The receiver's profile has to accept the sender's label. `abstractions/base` accepts `unconfined` and the profile itself, not `runc`.
  - containerd's default profile has this rule. The tutorial's profile does not.

The rules were not tried on a kernel. They are an illustration: a real list comes from a recording in complain mode.

## Loading a profile and checking it

Loaded profiles live in the memory of one node's kernel. Every command but the last runs on that node, as root except for the syntax check.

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

The last command prints the name and the mode. The tutorial shows `cri-containerd.apparmor.d (enforce)`.

- **The name is in the profile, not in the file name.** The pod and the kernel's list use the word after `profile`.
- **A load does not survive a reboot.** At boot the `apparmor.service` unit loads what is under `/etc/apparmor.d`. A profile piped in over `ssh`, as in the tutorial, is gone.
- **Replacing is live.** `apparmor(7)`: when a profile is replaced, "the updated profile is applied immediately" to a process already running under it.
- **Removing takes confinement away.** `apparmor_parser -R` unloads a profile. A comment in [`apparmor.service`](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/init/apparmor.service) describes unloading as "removing AppArmor confinement from running processes (and not being able to re-apply it later)".
- **`aa-remove-unknown`** unloads every profile, except libvirt's, that no file under `/etc/apparmor.d` defines. That includes `cri-containerd.apparmor.d` and a profile piped in over `ssh`. With `-n` it only lists them.

## From the pod spec to the kernel

The pod asks with `securityContext.appArmorProfile`, on the pod or on a container. The field has a `type` and, for `Localhost`, a `localhostProfile`: the name of a profile loaded on the node, not a path. A container's value wins over the pod's.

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

![Sequence diagram with four lanes: kubelet, containerd, runc init and kernel. 1: at admission, for a pod that asks for a profile, the kubelet asks whether AppArmor is enabled on this host. If not: pod Failed, reason AppArmor. 2: CRI CreateContainer carries a SecurityProfile with a type and a localhost_ref. 3: containerd checks that a Localhost name is loaded, or loads its template for RuntimeDefault, and sets process.apparmorProfile. Not loaded: CreateContainerError. 4: CRI StartContainer, then runc create. 5: runc init writes "exec name" into /proc/thread-self/attr/apparmor/exec. Removed since step 3: RunContainerError. 6: after runc start, at the execve of the entrypoint, the kernel switches the process to the profile.](./images/apparmor-pod-to-profile.svg)

*One container, from admission on the node to `execve`.*

- **The kubelet (steps 1 and 2)** checks the host once, when it starts ([`validate.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/security/apparmor/validate.go)).
  - The host passes if `/sys/kernel/security/apparmor` exists and `/sys/module/apparmor/parameters/enabled` starts with `Y`.
  - On a host that fails, the kubelet rejects a pod that asks for anything other than `Unconfined`.
  - It sends the profile in the Container Runtime Interface (CRI) call `CreateContainer`, as a `SecurityProfile` with a `profile_type` and, for `Localhost`, the name in `localhost_ref`.
- **containerd (step 3)** makes its own check once per process, normally at its first container.
  - It needs the kernel test above, `/sbin/apparmor_parser` on disk and no `container` variable in its environment. `disable_apparmor` in `config.toml` overrides the check.
  - `GenerateApparmorSpecOpts` ([`apparmor_linux.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/sputil/apparmor_linux.go)) then picks the profile. For `Localhost` it looks in `/sys/kernel/security/apparmor/profiles` for a line that starts with the name.
  - The result goes into `process.apparmorProfile` of the Open Container Initiative (OCI) runtime spec.
- **runc (steps 4 to 6)** applies the name in `runc init` ([`apparmor_linux.go`](https://github.com/opencontainers/runc/blob/v1.6.1/libcontainer/apparmor/apparmor_linux.go)), during `runc create`.
  - It writes `exec <name>` to `/proc/thread-self/attr/apparmor/exec`, a request for the next `execve`.
  - `runc init` itself stays as it was, so a container profile needs no rules for runc's mounts and `pivot_root`.
  - After `runc start`, the kernel switches the process at the `execve` of the entrypoint.

`kubectl exec` gets the same profile: containerd copies the container's process spec.

**Who refuses a profile that is not loaded.** The tutorial's prerequisites say: "If any of the specified profiles are not loaded in the kernel, the kubelet will reject the Pod." At `v1.37.4` the kubelet does not. Beyond the host check, `Validate` refuses only an empty `Localhost` name.

The refusal comes from containerd. The pod stays `Pending`, and the container waits in `CreateContainerError`. The tutorial's own walk-through shows the event: its reason is `Failed`, and its message ends in `apparmor profile not found <name>`. The kubelet tries again and containerd reads the kernel's list each time, so a profile loaded in the meantime is found.

runc can refuse too, if the profile was removed after containerd's check. The kernel answers the write with `ENOENT`, and the container shows `RunContainerError` with `profile not loaded` in the message. That state does not last: containerd refuses the next attempt with `CreateContainerError`.

What a container gets, on a node where containerd sees AppArmor:

- **`Unconfined`.** No profile.
- **`Localhost`.** The named profile, also when the container is privileged.
- **`RuntimeDefault`.** The container runtime's default profile (next section), or none when the container is privileged.
- **Field unset.** The kubelet sends nothing, and containerd treats it as `RuntimeDefault`. This is the opposite of seccomp, where an unset field means no filter.

On a node without AppArmor an unset field means no confinement and no message. The pause container gets no profile on any node.

**The old annotation.** Before the field, a pod asked with one annotation per container:

```yaml
container.apparmor.security.beta.kubernetes.io/http-echo: localhost/k8s-http-echo
```

The other values are `runtime/default` and `unconfined`. At `v1.37.4` the annotation still counts:

- The API server copies it into the field when a pod is created without one, and warns `deprecated since v1.30`.
- The API server rejects a pod where the two disagree. The message contains `annotation and field must match`.
- The kubelet reads it when a container has no field.

The field was beta in v1.30 and is stable since v1.31. Its feature gate, [`AppArmorFields`](https://github.com/kubernetes/website/blob/release-1.37/content/en/docs/reference/command-line-tools-reference/feature-gates/AppArmorFields.md), was removed after v1.32, so v1.37 has no gate to set.

## What RuntimeDefault is in containerd

containerd's default profile is named `cri-containerd.apparmor.d`, and no file on the node holds it. Each time a container needs it, `LoadDefaultProfile` ([`apparmor.go`](https://github.com/containerd/containerd/blob/v2.4.4/contrib/apparmor/apparmor.go)) looks for the name in the kernel's list. If it is absent, containerd renders a Go template to a temporary file, runs `apparmor_parser -Kr` on it and deletes the file.

![Bar chart of the 29 rules of cri-containerd.apparmor.d as containerd v2.4.4 generates it, by kind. File: 1 allow, 14 deny under /proc and /sys. Signal: 6 allow, from unconfined, runc, crun, containerd's label, the profile itself and its stacked label. Network: 1 allow, 2 deny for alg and vsock. Ptrace: 2 allow, within the profile and with its stacked label. Mount: umount allowed, mount denied. Capability: 1 allow, for all. Total: 12 allow, 17 deny.](./images/apparmor-default-profile-rules.svg)

*The default profile allows by kind and then takes away.*

The [template](https://github.com/containerd/containerd/blob/v2.4.4/contrib/apparmor/template.go) gives 29 rules, 12 that allow and 17 that deny, on a node with `abi/3.0`, `tunables/global` and `abstractions/base` under `/etc/apparmor.d`. The count assumes an unconfined containerd and no `rootlesskit` binary.

- **Three bare rules allow everything of their kind:** `file,`, `network,` and `capability,`. So the profile takes no capability away.
- **Fourteen rules deny file access.** Six cover `/proc`: writes outside the per-process directories, most of `/proc/sys`, and any access to `/proc/sysrq-trigger` and `/proc/kcore`. Eight cover `/sys`, among them `/sys/firmware/**` and `/sys/kernel/security/**`.
- **`deny mount,`** refuses every mount. `umount,` is allowed.
- **Two rules deny sockets** of the families `alg` and `vsock`.

All 17 denials are written with `deny` and without `audit`, so a container that runs into one finds nothing in the log. An application team meets that as a capability that seems not to work. Adding `SYS_ADMIN` under `securityContext.capabilities` passes `capability,`, and `deny mount,` still refuses the `mount`. The way out is a `Localhost` profile that allows it, or no profile.

`LoadDefaultProfile` returns as soon as it finds the name. So a containerd upgrade that changes the template changes nothing on a node that already has the profile, until a reboot.

## What the Pod Security Standards require

The [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) check the field and the old annotation, not the node.

- **Baseline** allows an unset field, `RuntimeDefault` and `Localhost`. It forbids `Unconfined`, with the reason `forbidden AppArmor profile`.
- **Restricted** adds nothing for AppArmor. An unset field passes, where seccomp under Restricted needs the field set ([What the Pod Security Standards require](/blog/inside-seccomp-on-kubernetes/#what-the-pod-security-standards-require)).

## In production

Running AppArmor for a fleet is two jobs on every node: enable it, and load the same profiles.

**The kernel and the tools.** The node image needs AppArmor enabled in the kernel and the user-space package that brings `apparmor_parser`.

**The profiles.** The tutorial states the constraint: "The scheduler is not aware of which profiles are loaded onto which Node". Either every node has every profile, or nodes carry a label per profile and pods a node selector. The Security Profiles Operator ([Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/#in-production)) has an `AppArmorProfile` kind, off until `enableAppArmor` is set.

**Writing one.** Start from a profile with `flags=(complain)`, run the workload under it and read the `ALLOWED` records. `aa-logprof` scans the log and proposes changes to the profiles under `/etc/apparmor.d`. A recording holds only the code paths that ran.

**What it costs.** Upkeep: one allow-list per image, and a missing rule shows up only at run time.

**What it cannot do.** It does not hold against every capability. `apparmor.d(5)` says that granting some of them "renders AppArmor confinement for that domain advisory". It does not follow a pod into gVisor: `runsc` logs that the profile "is being ignored" ([Inside gVisor](/blog/inside-gvisor/)). It does not exist on Windows nodes, and the API rejects the field on a pod whose `os.name` is `windows`.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# The kubectl commands run anywhere, the others on the node.
# "Y" when AppArmor is enabled in the kernel
cat /sys/module/apparmor/parameters/enabled

# Is the profile loaded, and in which mode
grep k8s-http-echo /sys/kernel/security/apparmor/profiles

# The parser containerd looks for
ls -l /sbin/apparmor_parser

# Why a pod is Failed: reason and message
kubectl get pod <pod> -o jsonpath='{.status.reason} {.status.message}'

# Why a container is waiting: reason and message
kubectl get pod <pod> \
  -o jsonpath='{.status.containerStatuses[*].state.waiting}'

# The name containerd wrote into the spec
crictl inspect <container-id> | grep apparmorProfile

# The profile a container process runs under
cat /proc/<pid>/attr/current

# Denials, with auditd and without
grep 'apparmor="DENIED"' /var/log/audit/audit.log
dmesg | grep 'apparmor="DENIED"'

# Also log what deny rules refuse
echo -n noquiet > /sys/module/apparmor/parameters/audit
```

- **The pod is `Failed` with the reason `AppArmor`.**
  - The pod sets `RuntimeDefault` or `Localhost`, and the kubelet found no AppArmor on the host when it started.
  - The event's message is `Cannot enforce AppArmor:` followed by `AppArmor is not enabled on the host`.
- **`CreateContainerError` with `apparmor profile not found <name>`.**
  - The profile is not in this node's kernel: never loaded, lost at a reboot, or unloaded by `aa-remove-unknown`.
  - `localhostProfile` holds a file name or a path where the profile's name belongs.
- **`RunContainerError` with `profile not loaded`, then `CreateContainerError`.**
  - The profile was removed between containerd's check and runc's write.
  - containerd refuses the next attempt. Load the profile again.
- **`CreateContainerError` with `apparmor is not supported`.** The kubelet's check passed and containerd's did not.
  - `/sbin/apparmor_parser` is missing.
  - It was installed after containerd first checked for it, normally at its first container. Restart containerd.
  - containerd's CRI runtime plugin sets `disable_apparmor = true`.
  - containerd has a `container` variable in its environment.
  - On such a node a pod with no field runs unconfined, with no error.
- **`Permission denied`, and no record.**
  - A `deny` rule refused it. containerd's default profile has 17 of them.
  - The last command above logs them, for every profile on the node. The boot parameter `apparmor.audit=noquiet` sets that at every boot.
- **The profile seems to do nothing.**
  - The kernel's list shows it as `(complain)`. containerd matches the name, whatever the mode.
  - The container is privileged and the field is unset or `RuntimeDefault`.
  - `/proc/<pid>/attr/current` does not show the profile: the node has no AppArmor, or containerd does not see it.
- **`RuntimeDefault` behaves as it did before a containerd upgrade.**
  - The default profile was loaded before the upgrade, and [containerd does not replace a loaded one](#what-runtimedefault-is-in-containerd). A reboot clears it.
- **The API server rejects the pod with `apparmor type in annotation and field must match`.**
  - An old annotation next to the field names another type. Remove the annotation.

## Where each reader goes next

The next step depends on who holds the profile.

- **Platform teams.** Put the profiles under `/etc/apparmor.d` in the node image or have an operator load them, and check the kernel's list on a rebooted node before trusting either: [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/#in-production).
- **CKS candidates.** Work through the tutorial on nodes that have AppArmor: load a profile with `apparmor_parser`, name it in `localhostProfile` and read `/proc/1/attr/current`. Then name one that is not loaded and expect `CreateContainerError`, not a rejected pod. The other tool of the same curriculum line has the opposite default: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).
- **Application teams.** Ask the platform team for the `DENIED` record before asking for a rule, and name a `Localhost` profile only once it is loaded on every node the pod can reach. The Kubesec rule `ApparmorAny` scores the field before the manifest reaches a cluster: [Inside Kubesec](/blog/inside-kubesec/).

The names in this post were checked against Kubernetes `v1.37.4`, containerd `v2.4.4`, runc `v1.6.1`, AppArmor `v5.0.2`, the OCI runtime spec `v1.3.0`, the Security Profiles Operator `v1.1.3`, Kubesec `v2.15.0`, gVisor `release-20261228.0`, the `release-1.37` branch of `kubernetes/website` and the kernel documentation as published on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. No kernel with AppArmor was at hand, so no profile was loaded or enforced. Four things ran in a Linux container, on text only. A script rendered containerd's template and counted its rules. Ubuntu's `apparmor_parser` `4.0.1`, which is not `v5.0.2`, compiled that render and the example profile with `-Q`. A script checked the pod manifest against the API schema of `v1.37.4`, and Kubesec scanned it. If the kubelet, containerd or runc behaves differently from what is described, I'd like to hear about it in `#sig-node` on Kubernetes Slack, or on the [AppArmor mailing list](https://lists.ubuntu.com/mailman/listinfo/apparmor) for AppArmor itself.
