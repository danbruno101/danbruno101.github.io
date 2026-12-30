---
title: "Inside Falco"
description: "How Falco turns syscalls on a node into alerts: the driver in the kernel, the container plugin, the rule language and the 25 default rules, falco.yaml and its outputs, Kubernetes audit events, Falcosidekick, the Helm chart, and what to check when an alert does not arrive."
pubDate: 2026-12-24
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 15
---

Someone has a shell in a production container. The image was scanned and signed, admission let the pod in, and `kubectl get pods` says `Running`. Every one of those answers is still correct, and none of them says that anyone is in there.

The audit log may not say so either. It records a `kubectl exec` only if an [audit policy](https://v1-37.docs.kubernetes.io/docs/tasks/debug/debug-cluster/audit/) covers it, and an attacker who came in through a bug in the application never made that request. What the shell does next is a series of syscalls on the node. The API server sees none of them.

Falco does. It runs on every node, reads syscall events from the kernel and evaluates each one against a set of rules. If the shell came from `kubectl exec -it`, the default rule `Terminal shell in container` matches the `execve` that starts it. If a server on the rule's list started it, such as `nginx`, the rule is `Run shell untrusted`. The alert for the `kubectl exec` case begins:

```text
A shell was spawned in a container with an attached terminal
```

A `cat /etc/shadow` that succeeds matches another rule, `Read sensitive file untrusted`. Falco stops none of this. What it leaves is a line for each match, outside the container.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name Falco, but Falco's documentation is on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list). Two other tools in [this series](/blog/kubernetes-security-tools-and-the-cks/) work on syscalls: [seccomp](/blog/inside-seccomp-on-kubernetes/) filters them and [gVisor](/blog/inside-gvisor/) intercepts them. This post follows one syscall from the kernel to an alert, for three readers:

- **Platform teams** who run Falco on every node and have to choose a driver, tune the rules and know when events are dropped.
- **CKS candidates** who need to read a rule, change it in the right file and find the alert.
- **Application teams** whose containers set off alerts and who want to know what Falco saw.

The main versions are Falco `0.45.2`, `falcosecurity/libs` `0.26.1` (driver `11.0.1+driver`), the rules at `falco-rules-5.2.0` and the Helm chart `falco-9.2.2`; the full list is at the end.

## Where the CKS puts it

The [curriculum](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) puts detection at run time in the domain Monitoring, Logging and Runtime Security, which is 20% of the exam. The domain's first line reads "Perform behavioral analytics to detect malicious activities". It names no tool. [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed) lists "Falco documentation" at `falco.org/docs/`. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) name no Falco release, and older releases differ from `0.45.2`: `0.44.0` dropped the legacy eBPF probe, the gVisor engine and the gRPC output ([changelog](https://github.com/falcosecurity/falco/blob/0.45.2/CHANGELOG.md)).

## From a syscall to an alert

Falco has one part in the kernel and one in user space. The kernel part is the driver: it runs on tracepoints, copies a syscall's arguments and result into an event, and writes the event to a ring buffer. In user space, the `falco` process reads the ring buffers (`libscap`), keeps a table of processes and file descriptors (`libsinsp`), evaluates the conditions of the loaded rules and delivers each alert through its outputs.

![Where Falco sits on a node. A process in a container calls execve. In the kernel a tracepoint (sched_process_exec for a successful execve, sys_exit for other syscalls) runs the Falco driver, the modern eBPF probe or the kernel module, which writes an event to a ring buffer, one for every two CPUs, 8 MB each. In the Falco pod, libscap reads the buffers, libsinsp adds state and fields, the container plugin asks containerd over the Container Runtime Interface (CRI) socket for names, the rule engine matches conditions from falco_rules.yaml (25 rules by default), and the outputs, five channels chosen in falco.yaml, deliver the alert.](./images/falco-node-anatomy.svg)

*One `execve`, from the container that calls it to the alert.*

For most syscalls the modern eBPF probe has one entry point, a dispatcher at `tp_btf/sys_exit` ([`syscall_exit.bpf.c`](https://github.com/falcosecurity/libs/blob/0.26.1/driver/modern_bpf/programs/attached/dispatchers/syscall_exit.bpf.c)) that runs when a syscall returns. `execve` is the exception. Its program there returns early when the call succeeded, and the event comes from a second tracepoint, `tp_btf/sched_process_exec` ([`sched_process_exec.bpf.c`](https://github.com/falcosecurity/libs/blob/0.26.1/driver/modern_bpf/programs/attached/events/sched_process_exec.bpf.c)). A successful `execveat` arrives the same way, as an `execve` event. The kernel module makes the same split.

The generic hook on syscall entry is gone: Falco's metrics code marks its enter-event counters "DEPRECATED: enter events are no longer tracked in falcosecurity/libs". Entry is still hooked for `connect`, `creat`, `open`, `openat` and `openat2`, where the driver copies the path or address before the caller can change it. Those events feed the exit event and never reach a rule.

A rule can no longer match on entry. `evt.dir` is deprecated, and the loader warns that "'evt.dir = <' always evaluates to true, and 'evt.dir = >' always evaluates to false". An older rule that requires `evt.dir = >` loads and never matches.

Falco therefore evaluates a syscall after the kernel has handled it. seccomp decides before it runs, which is why seccomp can refuse a syscall and Falco cannot. A seccomp filter also sees a syscall's arguments only as values, not the memory behind a pointer ([What the kernel does with a filter](/blog/inside-seccomp-on-kubernetes/#what-the-kernel-does-with-a-filter)). The driver copies the string behind a pointer and `libsinsp` keeps the process table, so an alert can name the file and the parent process.

The driver does not send every syscall. By default Falco enables the syscalls named by its enabled rules, plus a fixed set that `libsinsp` needs to keep its tables current (`base_syscalls` in [`falco.yaml`](https://github.com/falcosecurity/falco/blob/0.45.2/falco.yaml)).

## The driver

`engine.kind` in `falco.yaml` selects where syscall events come from. The shipped file sets `modern_ebpf`, and a binary that finds no such key falls back to `kmod`. The file lists four values:

- **`modern_ebpf`.** The probe is compiled into the `falco` binary. Nothing is built or downloaded per kernel. It needs BPF ring buffer support and a kernel that exposes BTF; the [documentation](https://falco.org/docs/concepts/event-sources/kernel/) says kernels `>=5.8` usually have both.
- **`kmod`.** The kernel module, named `falco`. It has to match the running kernel, so `falcoctl driver` downloads a prebuilt module or compiles one on the node, and it needs a fully privileged container.
- **`replay`.** Events come from a capture file.
- **`nodriver`.** "No driver is injected into the system."

`engine.kind: ebpf` was the legacy probe, and a configuration written for an older release fails on it. Run for this post with `-o engine.kind=ebpf`. The path is that run's configuration file, and `fold` wrapped the one-line message:

```text
Error: Error reading config file (runs/inside-falco/falco-run.yaml): engine.kind 'ebpf' 
is not a valid kind.
```

The modern probe allocates one ring buffer for every two CPUs (`cpus_for_each_buffer: 2`) of 8 MB each (`buf_size_preset: 4`), both under `engine.modern_ebpf`.

## Where container and pod names come from

A syscall event carries a process and its cgroup. It carries no pod name. The `container` plugin, bundled with Falco, adds the rest. The package enables it with a file in `/etc/falco/config.d`, `falco.container_plugin.yaml`, which sets `load_plugins: [container]`. The chart hides `config.d` under an `emptyDir` and loads the plugin from its own values. The plugin's [README](https://github.com/falcosecurity/plugins/blob/plugins/container/v0.7.6/plugins/container/README.md) says where each field comes from:

- **`container.id`** is the first 12 characters of the container ID, read from the cgroup, and is "reliably available". A host process gets `host`.
- **`container.name`, `container.image.repository`** and the other `container.*` fields come from the container runtime's socket. With containerd the plugin's `cri` engine speaks the Container Runtime Interface (CRI) on `/run/containerd/containerd.sock`.
- **`k8s.pod.name`, `k8s.ns.name`, `k8s.pod.uid`, `k8s.pod.labels`** are read from the same answer. Falco makes no call to the Kubernetes API for them.

No lookup happens when an alert is formatted. The plugin subscribes to the container runtime's CRI event stream, caches each new container's metadata and asks in the background about a container it has not cached. An event can be evaluated before its entry exists: the README says these fields "may not be available yet", so an alert can carry a `container.id` and an empty `container.name`.

`k8s.deployment.*`, `k8s.rs.*` and `k8s.svc.*` still parse in this plugin and return nothing. Those names come from the separate `k8smeta` plugin (`k8smeta.deployment.name` and so on), which needs a collector that the Helm chart leaves off (`collectors.kubernetes.enabled: false`).

## The rule language

A rules file is a YAML list of `rule`, `macro` and `list` items. This is a default rule, verbatim from [`falco_rules.yaml`](https://github.com/falcosecurity/rules/blob/falco-rules-5.2.0/rules/falco_rules.yaml#L726-L742), with the body of `desc` and the `output` line cut:

```yaml
- rule: Terminal shell in container
  desc: >
    ...
  condition: >
    spawned_process
    and container
    and shell_procs
    and proc.tty != 0
    and container_entrypoint
    and not user_expected_terminal_shell_in_container_conditions
  ...
  priority: NOTICE
  tags: [maturity_stable, container, shell, mitre_execution, T1059]
```

The `output` key is one line in the file, wrapped here with `fold`:

```text
  output: A shell was spawned in a container with an attached terminal | 
evt_type=%evt.type user=%user.name user_uid=%user.uid user_loginuid=%user.loginuid 
process=%proc.name proc_exepath=%proc.exepath parent=%proc.pname 
command=%proc.cmdline terminal=%proc.tty exe_flags=%evt.arg.flags
```

Each part of the rule has one job:

- **`condition`** is a boolean expression over fields. Comparisons use operators such as `=`, `!=`, `in`, `contains`, `startswith`, `glob`, `pmatch` and `exists`, joined by `and`, `or` and `not` ([conditions](https://falco.org/docs/concepts/rules/conditions/)).
- **A macro** is a named piece of a condition. `spawned_process` is `(evt.type in (execve, execveat))` and `container` is `(container.id != host)`.
- **A list** is a named set of values. `shell_binaries` holds eight shell names, and the macro `shell_procs` is `(proc.name in (shell_binaries))`.
- **`output`** is a format string. Falco replaces each `%field` with its value in the event. `falco --list syscall` lists the fields.
- **`priority`** is one of `EMERGENCY`, `ALERT`, `CRITICAL`, `ERROR`, `WARNING`, `NOTICE`, `INFORMATIONAL` and `DEBUG`. It labels the alert and does not order the rules.
- **`tags`** are labels. Rules can be enabled or disabled by tag.

A rule needs `condition`, `output`, `desc` and `priority`. `source` defaults to `syscall` and `enabled` to `true`.

![How one event is matched against the rule Terminal shell in container. An execve event reaches the engine, which tries only the rules indexed under execve. The six lines of the condition are joined by and, each next to what the engine evaluates: spawned_process is evt.type in (execve, execveat), container is container.id != host, shell_procs is proc.name in a list of eight shells, proc.tty != 0 is used as written, container_entrypoint is a check on the parent process, and the last line negates a macro that is never true until a later rules file replaces it. When every line is true the engine sends one alert at priority NOTICE.](./images/falco-rule-match.svg)

*The condition as written, and what the engine evaluates after it expands the macros.*

The engine indexes rules by the event types their conditions can match. `rule_matching: first`, the default, stops at the first rule that matches, in load order. `all` reports every match.

Two lines decide which shells the rule reports. `container_entrypoint` is true when the process has no known parent or its parent belongs to the container runtime, such as `runc` or `containerd-shim`. A shell the application starts does not match. `proc.tty` is "0 for processes without a terminal", so neither does a shell without one.

### Changing a default rule

The package replaces `falco_rules.yaml` on every upgrade, so changes go in a later file: `/etc/falco/falco_rules.local.yaml` on a package install, the chart's `customRules` (`/etc/falco/rules.d`) under Helm. An item with the same name and an `override` section changes the earlier one ([overriding](https://falco.org/docs/concepts/rules/overriding/)). `append` adds to `condition`, `output`, `desc`, `tags` or `exceptions`. `replace` swaps those keys and, among others, `priority` and `enabled`. A macro has one such key, `condition`, and a list has `items`. The older `append: true` still loads, with a deprecation warning.

This file tunes the default rule and adds a new one:

```yaml
# The default rule leaves this macro at (never_true) as a tuning point.
- macro: user_expected_terminal_shell_in_container_conditions
  condition: (k8s.ns.name = "debug-tools")
  override:
    condition: replace

# Raise the default rule from NOTICE to WARNING. Nothing else changes.
- rule: Terminal shell in container
  priority: WARNING
  override:
    priority: replace

# A new rule. open_write and container are macros from falco_rules.yaml.
- rule: Write below etc in container
  desc: A process in a container opened a file below /etc for writing.
  condition: >
    open_write
    and container
    and fd.name startswith /etc/
  output: >
    File below /etc opened for writing in a container |
    file=%fd.name process=%proc.name command=%proc.cmdline
    user=%user.name image=%container.image.repository
    pod=%k8s.pod.name ns=%k8s.ns.name
  priority: WARNING
  tags: [container, filesystem]
```

`falco -V` validates rules files without opening a driver. Run for this post on the default file and this one, it printed `Ok` for both, and `falco -l "Terminal shell in container"` reported priority `Warning` and a condition that ends in `and not k8s.ns.name = debug-tools)`.

An incomplete rule with no `override` section is an error. Run for this post on a file with only the rule name and `priority: WARNING`, in the drafting machine's run directory:

```text
runs/inside-falco/broken_override.yaml: Invalid
1 Errors:
In rules content: (runs/inside-falco/broken_override.yaml:0:0)
    rule 'Terminal shell in container': (runs/inside-falco/broken_override.yaml:2:2)
------
- rule: Terminal shell in container
  ^
------
...
```

The cut line ends with `Item has no mapping for key 'condition'`: Falco read the item as a new rule. Two more fail with a message:

- **A condition names a macro that no loaded file defines.** `Undefined macro '<name>' used in filter.`
- **A rule's `override` loads before the rule.** The message ends in `no rule by that name already exists`.

Four mistakes print nothing:

- **A complete rule with the same name and no `override`.** The loader replaces the whole earlier rule and keeps its place in the load order.
- **A macro or list with the same name and no `override`.** The last definition wins, so a local macro that loads before `falco_rules.yaml` is overwritten by the default.
- **A macro with `condition: replace` under `override` that loads first.** The loader reads it as a plain definition, so the same happens.
- **A `rules_files` entry that does not exist.** Falco skips it without a message. Its log lists the files that loaded, after `Loading rules from:`.

Rules also accept `exceptions`, which the loader turns into `and not (...)` clauses ([exceptions](https://falco.org/docs/concepts/rules/exceptions/)). No rule at `falco-rules-5.2.0` uses the key: the defaults are tuned through `user_*` macros.

## The default rules

Falco `0.45.2` ships one rules file, `falco_rules.yaml`, with 25 rules, 88 macros and 49 lists. The `falcosecurity/rules` repository has two more files that are released separately and not bundled: `falco-incubating_rules.yaml` with 31 rules and `falco-sandbox_rules.yaml` with 39, of which 14 are disabled.

![Rules by priority in the three rules files of falco-rules-5.2.0, one panel per file. falco_rules.yaml, stable, 25 rules, loaded by default: 3 CRITICAL, 0 ERROR, 14 WARNING, 7 NOTICE, 1 INFO. falco-incubating_rules.yaml, 31 rules, not bundled: 0 CRITICAL, 3 ERROR, 7 WARNING, 19 NOTICE, 2 INFO. falco-sandbox_rules.yaml, 39 rules, 14 disabled: 12 CRITICAL, 9 ERROR, 8 WARNING, 7 NOTICE, 3 INFO.](./images/falco-rules-by-priority.svg)

*Counted for this post from the three files at `falco-rules-5.2.0`.*

The three `CRITICAL` rules are `Detect release_agent File Container Escapes`, `Drop and execute new binary in container` and `Fileless execution via memfd_create`.

## What `falco.yaml` decides

Falco reads `/etc/falco/falco.yaml`, then the files in `config_files` (default `/etc/falco/config.d`). Three groups of keys decide what a node reports.

**Which rules load, in which order.** `rules_files` lists `/etc/falco/falco_rules.yaml`, `/etc/falco/falco_rules.local.yaml` and `/etc/falco/rules.d`, read in that order. Files in a directory load in alphabetical order, and only `.yml` and `.yaml` files count. The `rules` key then enables or disables rules by name or by tag, after every file is loaded. Quoted from the [documentation](https://falco.org/docs/concepts/rules/controlling-rules/):

```yaml
rules:
  - disable:
      rule: "*"
  - enable:
      rule: Netcat Remote Code Execution in Container
  - enable:
      rule: Delete or rename shell history
```

**Where alerts go.** Of the five output channels, `stdout_output` and `syslog_output` are enabled by default and `file_output`, `http_output` and `program_output` are not. `json_output` is `false`, so alerts are text lines. The `priority` key is the minimum priority a rule needs to be loaded, and its default, `debug`, loads all of them.

**How a change is picked up.** With `watch_config_files: true`, the default, Falco watches the files it loaded and does a hot restart when one changes. It loads configuration and rules again inside the same process. `SIGHUP` does the same. Falco first loads the new files in a dry run. If that fails, the old rules stay in force and Falco emits a `Critical` alert from the rule name `Falco internal: hot restart failure` ([`create_signal_handlers.cpp`](https://github.com/falcosecurity/falco/blob/0.45.2/userspace/falco/app/actions/create_signal_handlers.cpp)). Since `0.45.0` the webserver's `/reload` endpoint reports `applied_generation` and `rejected_generation`. A process that starts on a bad rules file exits.

## What an alert looks like

Every alert has the same shape: the event time, the priority, then the rule's `output` with its fields filled in. No node was available, so the alert below comes from a replay, not from the shell rule. The `0.45.2` binary ran with `engine.kind=replay` on `curl_google.scap`, a capture file from the libs test suite, and a one-rule file written for it. Run for this post, wrapped with `fold`:

```text
17:35:48.547379676: Notice curl opened a connection | port=80 command=curl -6 
http://www.google.com container_id=host container_name=host 
container_image_repository= container_image_tag= k8s_pod_name=<NA> k8s_ns_name=<NA>
```

The rule's `output` ends with the `command` field. Falco appended the six fields after it: `append_output` in `falco.yaml` has `suggested_output: true`, which adds the fields a plugin suggests. That is why `Terminal shell in container` names no container or pod field in its `output`, and its alert ends with the same six. The captured process ran on a host, so they read `host` and `<NA>`.

With `json_output: true` the same alert is one JSON object. Run for this post and formatted with `json.tool`, with the `output` key and eight fields cut:

```json
{
    "hostname": "worker-1",
...
    "output_fields": {
        "container.id": "host",
...
    },
    "priority": "Notice",
    "rule": "Outbound HTTP connection by curl",
    "source": "syscall",
    "tags": [
        "network"
    ],
    "time": "2018-08-17T17:35:48.547379676Z"
}
```

`hostname` comes from `FALCO_HOSTNAME`, set for this run. The chart fills it from `spec.nodeName`, the node name.

## Kubernetes audit events

Falco can also evaluate rules on Kubernetes audit events. They arrive through the `k8saudit` plugin, not the driver. The plugin runs a web server, the API server posts audit events to it through the webhook backend (`--audit-policy-file` and `--audit-webhook-config-file` on `kube-apiserver`), and rules with `source: k8s_audit` match on `ka.*` fields. The plugin's rules file at `0.16.1` has 48 rules. `Attach/Exec Pod` is one of them, the audit-side record of the `kubectl exec` that opens this post, and its `output` carries `user=%ka.user.name`.

The Helm chart's `values-k8saudit.yaml` runs the plugin in a separate Deployment with one replica and no driver. A `NodePort` Service exposes it on port 9765 (node port 30007), path `/k8s-audit`. The two sources stay apart: "Falco does not support correlating events from different sources" ([event sources](https://falco.org/docs/concepts/event-sources/)). Matching the audit alert to a shell alert by namespace and pod name happens outside Falco, and it is what gives the shell a Kubernetes user.

## Falcosidekick and reacting to an alert

Falcosidekick `2.35.1` is a separate daemon that receives Falco's alerts over HTTP on port 2801 and forwards each one to every configured output. Its [README](https://github.com/falcosecurity/falcosidekick/blob/2.35.1/README.md) gives the Falco side:

```yaml
json_output: true
json_include_output_property: true
http_output:
  enabled: true
  url: "http://localhost:2801/"
```

One output is Falco Talon, a response engine that runs actions against the cluster. The Falco chart installs it with `responseActions.enabled: true`. Its [Falcosidekick page](https://github.com/falcosecurity/falcosidekick/blob/2.35.1/docs/outputs/talon.md) says Talon is under active development and the integration may change.

## In production

Falco installs from a Helm chart or from a package on the node, and the two treat alerts and a bad rules file differently.

**The chart.** [`falco-9.2.2`](https://github.com/falcosecurity/charts/tree/falco-9.2.2/charts/falco) installs Falco `0.45.2`. Quoted from its README:

```bash
helm repo add falcosecurity https://falcosecurity.github.io/charts
helm repo update
helm install falco falcosecurity/falco \
    --create-namespace \
    --namespace falco
```

Its defaults decide four things:

- **Workload.** `controller.kind: daemonset`, with tolerations for the two control-plane taints. A node with a custom `NoSchedule` or `NoExecute` taint gets no Falco pod.
- **Driver.** `driver.kind: auto`. An init container tries the modern eBPF probe first and falls back to the kernel module.
- **Privileges.** The Falco container is `privileged: true`, so it also runs with no seccomp filter ([What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets)). `driver.kind: modern_ebpf` with `driver.modernEbpf.leastPrivileged: true` gives it the capabilities `BPF`, `SYS_RESOURCE`, `PERFMON` and `SYS_PTRACE` instead.
- **Rules.** `falcoctl` installs the `falco-rules:5` artifact, and its sidecar checks for a new version every 168 hours. With either enabled (the default), an `emptyDir` over `/etc/falco` hides what the image ships there. `customRules` becomes a ConfigMap at `/etc/falco/rules.d`.

**The package.** A DEB or RPM package ([packages](https://falco.org/docs/setup/packages/)) ships one systemd unit per driver, `falco-modern-bpf.service` and `falco-kmod.service`, with `falco.service` as an alias for the enabled one. Three settings come from the [unit file](https://github.com/falcosecurity/falco/blob/0.45.2/scripts/systemd/falco-modern-bpf.service), not from `falco.yaml`:

- **Driver.** `ExecStart` passes `-o engine.kind=modern_ebpf` (or `=kmod`), and `-o` overrides the file.
- **Where alerts land.** `StandardOutput=null` sends standard output to `/dev/null`, and standard error inherits it ([systemd.exec(5)](https://man7.org/linux/man-pages/man5/systemd.exec.5.html)). `stdout_output` reaches nobody. Alerts and Falco's log arrive through syslog (`syslog_output` and `log_syslog` are on).
- **Reload and restart.** `ExecReload=kill -1 $MAINPID` makes `systemctl reload` send `SIGHUP`. `Restart=on-failure` with `RestartSec=15s` starts Falco again 15 seconds after a fatal error.

**A rules change.** On a package install, the hot restart after an edit under `/etc/falco` rejects a bad file. Under the chart, a change to the `falco` values or to `customRules` changes the `checksum/config` or `checksum/rules` annotation on the pod template, so `helm upgrade` replaces the pods and a bad rules file is fatal at start. Only what the `falcoctl` sidecar downloads reaches a running pod, through a hot restart.

**What it costs.** The chart requests `100m` CPU and `512Mi` of memory and limits the container to `1000m` and `1024Mi`. The other cost is lost events: when the driver writes faster than Falco reads, the buffer fills and events are dropped. A dropped `execve` is an alert that never fires. `syscall_event_drops` reports this by default with `actions: [log, alert]` once drops pass 10% of events in a second. With `metrics.enabled: true` and `prometheus_metrics_enabled: true` under `webserver`, the counter is `falcosecurity_scap_n_drops_total`. The [documentation](https://falco.org/docs/troubleshooting/dropping/) treats 1-2% of events dropped on a subset of servers as acceptable, and suggests a larger `buf_size_preset`.

**What it cannot do.** Falco blocks nothing. It keeps no record of what a container called: an alert exists only where an enabled rule matched. It does not name the Kubernetes user behind a process: for a shell started by `kubectl exec`, `user.name` is the user inside the container. A quiet node is not proof of a clean one: both default reports of dropped events are easy to miss ("Events are dropped", below).

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Chart install: Falco's log and alerts, from the pod on one node
kubectl logs -n falco <falco-pod> -c falco

# Package install: the same, on a host where journald collects syslog
journalctl -u falco-modern-bpf.service

# Package install paths: check the local file against the default rules
falco -V /etc/falco/falco_rules.yaml -V /etc/falco/falco_rules.local.yaml
```

- **The driver does not load.**
  - A healthy start logs `Opening 'syscall' source with`, then `modern BPF probe.` or `Kernel module`. With `kmod`, a failed module load logs `Unable to load the driver`.
  - On a kernel without the two features the modern probe needs, libs reports `ring buffer map type is not supported` or `prog 'BPF_TRACE_RAW_TP' is not supported`.
- **A rules change fails or has no effect.**
  - At start a bad file is fatal. The process ends with an `Error:` line on standard error, which the packaged unit discards, and the pod or the unit restarts in a loop.
  - After an edit to a watched file the old rules stay, and `rejected_generation` at `/reload` moves.
  - No error at all: the file is not where `rules_files` points, or the edit was made inside a chart's pod, where `/etc/falco` is an `emptyDir`.
- **The rule loads and no alert arrives.**
  - The rule is disabled or below the `priority` key. For each rule named under the `rules` key the log has `Enabling rules with name:` or `Disabling rules with name:`.
  - An earlier rule matched first under `rule_matching: first`. Set `all` to see both.
  - The alert went to a channel nobody reads, such as standard output under the packaged unit.
  - The syscall is not collected. Falco prints `warning (unsupported-evttype)` at start on standard error, which the packaged unit discards.
- **Events are dropped.**
  - The alert's text is the rule name `Falco internal: syscall event drop`, then `<N> system calls dropped in last second.`, at most once every 30 seconds.
  - The alert has priority `Debug`, so anything downstream that filters by priority can drop it. A comment in `falco.yaml` says it needs `priority: debug`, but the code that emits it ([`event_drops.cpp`](https://github.com/falcosecurity/falco/blob/0.45.2/userspace/falco/event_drops.cpp)) does not read that key.
  - The `log` action writes the same text at `debug` level, which the default `log_level: info` hides.
- **Container fields are empty in every alert.**
  - The socket is not mounted, or the plugin skipped the engine at startup because it did not answer within `engine_timeout` (10 seconds by default). The engine stays skipped until Falco restarts.
  - With containerd, only the `cri` engine returns container names ([documentation](https://falco.org/docs/troubleshooting/missing-fields/)).

## Where each reader goes next

The next step depends on who has to act on the alert.

- **Platform teams.** Set `driver.kind` on purpose and alert on `falcosecurity_scap_n_drops_total` before trusting a quiet node. An alert names a process and its container. For an identity a workload can prove to another one, read [Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/).
- **CKS candidates.** Practice reading a default rule down to its macros and changing it with `override`, in `/etc/falco/falco_rules.local.yaml` on a package install and in `customRules` under Helm. Keep the overriding page of `falco.org/docs/` open. Check what else may be open: [The allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list).
- **Application teams.** Read the rule name and the fields in the alert, then the rule's `condition`. To have the kernel refuse calls before they run, set `RuntimeDefault` in the manifest: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).

The names in this post were checked against Falco `0.45.2`, `falcosecurity/libs` `0.26.1`, `falcosecurity/rules` `falco-rules-5.2.0`, the `container` plugin `0.7.6`, the `k8saudit` plugin `0.16.1`, the `k8smeta` plugin `0.4.2`, Falcosidekick `2.35.1`, the chart `falco-9.2.2`, the Kubernetes v1.37 documentation, the systemd man pages on man7.org and falco.org on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `falco` `0.45.2` binary from `download.falco.org` was run in a Linux container with no driver, to validate rules files and one configuration, print its version and its fields, describe a loaded rule and replay one capture file. If Falco behaves differently from what is described, I'd like to hear about it in `#falco` on Kubernetes Slack.
