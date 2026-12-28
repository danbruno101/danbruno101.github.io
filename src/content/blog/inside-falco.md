---
title: "Inside Falco"
description: "How Falco turns syscalls on a node into alerts: the driver in the kernel, the container plugin, the rule language and the 25 default rules, falco.yaml and its outputs, Kubernetes audit events, Falcosidekick, the Helm chart, and what to check when an alert does not arrive."
pubDate: 2026-12-28T05:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 15
---

A user runs `kubectl exec -it` on a pod and starts `sh`. `kube-apiserver` records the request only if an audit policy is set: without `--audit-policy-file`, "no events are logged" ([Auditing](https://kubernetes.io/docs/tasks/debug/debug-cluster/audit/)). What the shell does next is a series of syscalls on the node, and the API server sees none of them.

On a node that runs Falco, the `execve` that starts the shell produces an alert. The default rule `Terminal shell in container` matches it, and Falco writes a line that carries the rule's own text:

```text
A shell was spawned in a container with an attached terminal
```

Falco runs on every node, reads syscall events from the kernel and evaluates each one against a set of rules. A match becomes an alert, and Falco blocks nothing.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name Falco. Falco's documentation is on the allowed docs list, the pages a candidate may open during the exam, and [the overview post](/blog/kubernetes-security-tools-and-the-cks/) places Falco among the sixteen tools of this series. Three of them work on syscalls: seccomp filters them ([Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/)), gVisor intercepts them, and Falco observes them. This post follows one syscall from the kernel to an alert, for three readers:

- **Platform teams** who run Falco on every node and have to choose a driver, tune the rules and know when events are dropped.
- **CKS candidates** who need to read a rule, change it in the right file and find the alert.
- **Application teams** whose containers set off alerts and who want to know what Falco saw.

Everything below was read from Falco `0.45.2`, `falcosecurity/libs` `0.26.1` (driver `11.0.1+driver`), `falcosecurity/rules` `falco-rules-5.2.0`, the `container` plugin `0.7.6`, the `k8saudit` plugin `0.16.1`, Falcosidekick `2.35.1`, the Helm chart `falco-9.2.2` and the Falco documentation for v0.45.

## Where the CKS puts it

The curriculum v1.37 puts runtime detection in the domain Monitoring, Logging and Runtime Security, which is 20% of the exam. Its first competency reads "Perform behavioral analytics to detect malicious activities". The domain names no tool. [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed) lists "Falco documentation" at `https://falco.org/docs/` among the sites a candidate may open. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say the environment runs Kubernetes v1.37, and they name no Falco release. The release read here is `0.45.2`. Older releases differ: `0.44.0` dropped the legacy eBPF probe, the gVisor engine and the gRPC output ([changelog](https://github.com/falcosecurity/falco/blob/0.45.2/CHANGELOG.md)).

## From a syscall to an alert

Falco has one part in the kernel and one in user space. The kernel part is the driver. It runs when a syscall returns, copies the arguments and the result into an event, and writes the event to a ring buffer. The user-space part is the `falco` process:

- **`libscap`** reads the ring buffers.
- **`libsinsp`** keeps a table of processes and file descriptors, so an event carries fields such as `proc.pname` and `fd.name`.
- **The rule engine** evaluates the conditions of the loaded rules.
- **The outputs** deliver each alert.

![Where Falco sits on a node. In user space, a process in a container calls execve. In the kernel, the syscall runs and returns, the sys_exit tracepoint runs the Falco driver (the modern eBPF probe or the kernel module), and the driver writes an event to a ring buffer, one buffer for every two CPUs, 8 MB each. Back in user space, inside the Falco pod, libscap reads the buffers, libsinsp adds state and fields, the container plugin asks containerd over the CRI socket for container and pod names, the rule engine matches conditions from falco_rules.yaml (25 rules by default), and the outputs, five channels chosen in falco.yaml, deliver the alert.](./images/falco-node-anatomy.svg)

*One `execve`, from the container that calls it to the alert.*

The modern eBPF probe attaches its syscall program at `tp_btf/sys_exit` ([`syscall_exit.bpf.c`](https://github.com/falcosecurity/libs/blob/0.26.1/driver/modern_bpf/programs/attached/dispatchers/syscall_exit.bpf.c)). Syscall entry is not traced: Falco's metrics code labels its enter-event counters "DEPRECATED: enter events are no longer tracked in falcosecurity/libs". Falco therefore sees a syscall after it has run, with its result. seccomp decides before the syscall runs, which is why seccomp can refuse it and Falco cannot.

The driver does not send every syscall. By default Falco enables the syscalls named by its enabled rules, plus a fixed set that `libsinsp` needs to keep its tables current (`base_syscalls` in [`falco.yaml`](https://github.com/falcosecurity/falco/blob/0.45.2/falco.yaml)).

## The driver

`engine.kind` in `falco.yaml` selects where syscall events come from. The default is `modern_ebpf`. The file lists four values:

- **`modern_ebpf`.** The probe is compiled into the `falco` binary. Nothing is built or downloaded per kernel. It needs BPF ring buffer support and a kernel that exposes BTF; the [documentation](https://falco.org/docs/concepts/event-sources/kernel/) says kernels `>=5.8` usually have both.
- **`kmod`.** The kernel module, named `falco`. The libs README gives 3.10 as its minimum kernel on x86_64. It has to match the running kernel, so `falcoctl driver` downloads a prebuilt module or compiles one on the node. It needs a fully privileged container.
- **`replay`.** Events come from a capture file.
- **`nodriver`.** "No driver is injected into the system." The file suggests it for debugging and for plugins.

A configuration written for an older release can fail here. `engine.kind: ebpf` was the legacy probe. Run in this session against the `0.45.2` binary, it gives:

```text
Error: Error reading config file (runs/inside-falco/falco-run.yaml): engine.kind 'ebpf' 
is not a valid kind.
```

The message is one line, wrapped here with `fold`. `falco --version` shows which driver a binary expects. Run in this session:

```text
Falco version: 0.45.2
Libs version:  0.26.1
Plugin API:    3.12.0
Engine:        0.65.0
Driver:
  API version:    11.0.0
  Schema version: 4.3.0
  Default driver: 11.0.1+driver
```

The modern probe allocates one ring buffer for every two CPUs (`cpus_for_each_buffer: 2`) of 8 MB each (`buf_size_preset: 4`). Both are under `engine.modern_ebpf`. `-o "engine.kind=kmod"` on the command line overrides the file.

## Where container and pod names come from

A syscall event carries a process and its cgroup. It carries no pod name. The `container` plugin adds the rest, and its [README](https://github.com/falcosecurity/plugins/blob/plugins/container/v0.7.6/plugins/container/README.md) says where each field comes from:

- **`container.id`** is the first 12 characters of the container ID, read from the cgroup, and is "reliably available". A host process gets `host`.
- **`container.name`, `container.image.repository`** and the other `container.*` fields come from the container runtime's socket. With containerd the plugin's `cri` engine reads `/run/containerd/containerd.sock`.
- **`k8s.pod.name`, `k8s.ns.name`, `k8s.pod.uid`, `k8s.pod.labels`** are read from the same runtime answer. Falco makes no call to the Kubernetes API for them.
- **`k8s.deployment.*`, `k8s.rs.*`, `k8s.svc.*`** are deprecated in this plugin. They need the `k8smeta` plugin and its collector, which the Helm chart leaves off (`collectors.kubernetes.enabled: false`).

The plugin needs Falco `0.41.0` or later and is bundled with it. The package enables it with a one-line file, `/etc/falco/config.d/falco.container_plugin.yaml`, that sets `load_plugins: [container]`.

The lookup is not instant. The README says the runtime fields "may not be available yet" when an event arrives, so an alert can carry a `container.id` and an empty `container.name`.

## The rule language

A rules file is a YAML list of `rule`, `macro` and `list` items. This is a default rule, verbatim from [`falco_rules.yaml`](https://github.com/falcosecurity/rules/blob/falco-rules-5.2.0/rules/falco_rules.yaml#L726-L742) at `falco-rules-5.2.0`, with the body of `desc` and the `output` line cut:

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
- **`output`** is a format string. Falco replaces each `%field` with its value in the event. The `0.45.2` binary with the `container` plugin lists 268 fields for the `syscall` source (`falco --list syscall -N`, counted in this session).
- **`priority`** is one of `EMERGENCY`, `ALERT`, `CRITICAL`, `ERROR`, `WARNING`, `NOTICE`, `INFORMATIONAL` and `DEBUG`. It labels the alert and has no effect on the order rules are tried in.
- **`tags`** are labels. Rules can be enabled or disabled by tag.

A rule needs `condition`, `output`, `desc` and `priority`. `source` defaults to `syscall` and `enabled` to `true`.

![How one event is matched against the rule Terminal shell in container. An execve exit event from the syscall source reaches the engine, which indexes rules by event type and tries only the rules that can match execve. The six lines of the condition are joined by and. spawned_process expands to evt.type in (execve, execveat). container expands to container.id != host. shell_procs expands to proc.name in a list of eight shells. proc.tty != 0 is used as written. container_entrypoint expands to a check on proc.pname. The last line is the negation of a macro that is never true by default, and a later rules file can replace that macro. When every line is true the engine formats the output and sends one alert at priority NOTICE. With rule_matching set to first, no later rule is tried for the event.](./images/falco-rule-match.svg)

*The condition as written, and what the engine evaluates after it expands the macros.*

The engine does not try every rule on every event. It indexes rules by the event types their conditions can match. `rule_matching: first`, the default, stops at the first rule that matches, in load order. `all` reports every match.

### Changing a default rule

The package replaces `falco_rules.yaml` on every upgrade, so changes go in a file that loads after it. An item with the same name and an `override` section changes the earlier one ([overriding](https://falco.org/docs/concepts/rules/overriding/)). `append` adds to `condition`, `output`, `desc`, `tags` or `exceptions`. `replace` swaps those keys and also `priority` and `enabled`. The older `append: true` key still loads, with a deprecation warning.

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

`falco -V` validates rules files without opening a driver. Run in this session, with the default file first:

```text
...
bin/falco/falco-0.45.2-x86_64/etc/falco/falco_rules.yaml: Ok
runs/inside-falco/falco_rules.local.yaml: Ok
```

With both files loaded, `falco -l "Terminal shell in container"` reported priority `Warning` and a compiled condition that ends in `and not k8s.ns.name = debug-tools)`.

Rules also accept `exceptions`, a list of named `fields`, `comps` and `values` that the loader turns into `and not (...)` clauses ([exceptions](https://falco.org/docs/concepts/rules/exceptions/)). No rule at `falco-rules-5.2.0` uses the key. The default rules are tuned through `user_*` macros like the one above.

## The default rules

Falco `0.45.2` ships one rules file, `falco_rules.yaml`, with 25 rules, 88 macros and 49 lists. Every rule is tagged `maturity_stable`. The `falcosecurity/rules` repository has two more files that are released separately and not bundled: `falco-incubating_rules.yaml` with 31 rules and `falco-sandbox_rules.yaml` with 39, of which 14 are disabled.

![Rules by priority in the three rules files of falco-rules-5.2.0, one panel per file on the same scale. falco_rules.yaml, stable, 25 rules, loaded by default: 3 CRITICAL, 0 ERROR, 14 WARNING, 7 NOTICE, 1 INFO. falco-incubating_rules.yaml, 31 rules, not bundled: 0 CRITICAL, 3 ERROR, 7 WARNING, 19 NOTICE, 2 INFO. falco-sandbox_rules.yaml, 39 rules, 14 disabled: 12 CRITICAL, 9 ERROR, 8 WARNING, 7 NOTICE, 3 INFO.](./images/falco-rules-by-priority.svg)

*Counted from the three files at `falco-rules-5.2.0` with a PyYAML script in this session. `grep -c '^- rule:'` gives the same 25, 31 and 39.*

The three `CRITICAL` rules in the default file are `Detect release_agent File Container Escapes`, `Drop and execute new binary in container` and `Fileless execution via memfd_create`. All 25 rules carry the `container` tag, and 17 also carry `host`.

## What `falco.yaml` decides

Falco reads `/etc/falco/falco.yaml`, then the files in `config_files` (default `/etc/falco/config.d`). Three groups of keys decide what a node reports.

**Which rules load, in which order.** `rules_files` lists `/etc/falco/falco_rules.yaml`, `/etc/falco/falco_rules.local.yaml` and `/etc/falco/rules.d`, read in that order. Files in a directory load in alphabetical order, and only `.yml` and `.yaml` files count. An override has to load after the item it changes. The `rules` key then enables or disables rules by name or by tag, after every file is loaded. Quoted from the [documentation](https://falco.org/docs/concepts/rules/controlling-rules/):

```yaml
rules:
  - disable:
      rule: "*"
  - enable:
      rule: Netcat Remote Code Execution in Container
  - enable:
      rule: Delete or rename shell history
```

**Where alerts go.** There are five output channels. `stdout_output` and `syslog_output` are enabled by default. `file_output`, `http_output` and `program_output` are not. `json_output` is `false`, so alerts are text lines. The `priority` key is the minimum priority a rule needs to be loaded, and its default, `debug`, loads all of them.

**How a change is picked up.** With `watch_config_files: true`, the default, Falco watches the configuration and rules files it loaded and restarts in-process when one changes. `SIGHUP` does the same. Falco first loads the new files in a dry run. If that fails, the old rules stay in force and Falco emits an alert at priority `Critical` from the rule name `Falco internal: hot restart failure` ([`create_signal_handlers.cpp`](https://github.com/falcosecurity/falco/blob/0.45.2/userspace/falco/app/actions/create_signal_handlers.cpp)). A typo does not stop detection. It also does not apply the change.

## What an alert looks like

No node was available for this post, so the alert below comes from a replay. The `0.45.2` binary ran with `engine.kind=replay` on `curl_google.scap`, a capture file from the libs test suite, and a one-rule file written for the purpose. Run in this session, wrapped with `fold`:

```text
17:35:48.547379676: Notice curl opened a connection | port=80 command=curl -6 
http://www.google.com container_id=host container_name=host 
container_image_repository= container_image_tag= k8s_pod_name=<NA> k8s_ns_name=<NA>
```

The line is the event time, the priority, then the rule's `output` with its fields filled in. The rule's `output` ends with the `command` field. The six fields after it were appended by Falco: `append_output` in `falco.yaml` has `suggested_output: true`, which adds the fields a plugin suggests. That is why `Terminal shell in container` names no container or pod field in its `output`. The captured process ran on a host, so the fields read `host` and `<NA>`.

With `json_output=true` the same alert is one JSON object. Run in this session and formatted with `python3 -m json.tool`, with the `output` line cut:

```json
{
    "hostname": "worker-1",
...
    "output_fields": {
        "container.id": "host",
        "container.image.repository": "",
        "container.image.tag": "",
        "container.name": "host",
        "evt.time": 1534527348547379676,
        "fd.sport": 80,
        "k8s.ns.name": null,
        "k8s.pod.name": null,
        "proc.cmdline": "curl -6 http://www.google.com"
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

`hostname` is the node, set here through `FALCO_HOSTNAME`, which the Helm chart fills from `spec.nodeName`. For a shell started by `kubectl exec`, `user.name` is the user inside the container. The kernel does not know which Kubernetes user asked for it.

## Kubernetes audit events

Falco can also evaluate rules on Kubernetes audit events. They arrive through the `k8saudit` plugin, not the driver. The plugin runs a web server, `kube-apiserver` posts audit events to it through the webhook backend (`--audit-policy-file` and `--audit-webhook-config-file`), and rules with `source: k8s_audit` match on `ka.*` fields. The plugin's rules file at `0.16.1` has 48 rules. `Attach/Exec Pod` is one of them, and it is the audit-side record of the `kubectl exec` that opens this post.

The Helm chart's `values-k8saudit.yaml` runs this as a separate Deployment with one replica and no driver, behind a `NodePort` Service on port 9765. The two sources stay apart: "Falco does not support correlating events from different sources" ([event sources](https://falco.org/docs/concepts/event-sources/)). Matching an `exec` audit event to a shell alert is done by namespace and pod name, outside Falco.

## Falcosidekick and reacting to an alert

Falco delivers alerts and stops there. Falcosidekick `2.35.1` is a separate daemon that receives them over HTTP on port 2801 and forwards each one to every configured output. Its README lists 68 outputs in 15 categories, from Slack and AlertManager to Loki and Elasticsearch. Quoted from the [README](https://github.com/falcosecurity/falcosidekick/blob/2.35.1/README.md), the Falco side is:

```yaml
json_output: true
json_include_output_property: true
http_output:
  enabled: true
  url: "http://localhost:2801/"
```

The last category in that list is "Response engine", with one entry: Falco Talon. Talon receives alerts from Falco or Falcosidekick and runs actions against the cluster. The example rules in its chart define `kubernetes:terminate` and `kubernetes:label`. The Falco chart installs it with `responseActions.enabled: true`. The Falcosidekick documentation says Talon is under active development and that the integration may change.

## In production

The Helm chart [`falco-9.2.2`](https://github.com/falcosecurity/charts/tree/falco-9.2.2/charts/falco) installs Falco `0.45.2`. Quoted from its README:

```bash
helm repo add falcosecurity https://falcosecurity.github.io/charts
helm repo update
helm install falco falcosecurity/falco \
    --create-namespace \
    --namespace falco
```

Its defaults decide four things:

- **Workload.** `controller.kind: daemonset`, with tolerations for the control plane taints, so one Falco pod runs on every node.
- **Driver.** `driver.kind: auto`. An init container runs `falcoctl`, tries the modern eBPF probe first and falls back to the kernel module.
- **Privileges.** The Falco container is `privileged: true`. The exception is `driver.kind: modern_ebpf` with `driver.modernEbpf.leastPrivileged: true`, which gives it the capabilities `BPF`, `SYS_RESOURCE`, `PERFMON` and `SYS_PTRACE` instead. The pod mounts host paths, among them `/proc` at `/host/proc` and the directories of the runtime sockets.
- **Rules.** A `falcoctl` sidecar follows the `falco-rules:5` artifact and checks for a new version every 168 hours. `customRules` becomes a ConfigMap mounted at `/etc/falco/rules.d`.

The chart requests `100m` CPU and `512Mi` of memory and limits the container to `1000m` and `1024Mi`. `falcosidekick.enabled` and `metrics.enabled` are both `false`. `falco.yaml` is a ConfigMap rendered from the `falco` key of the values file.

Falco also installs on the node itself from a DEB or RPM package. The package ships one systemd unit per driver, `falco-modern-bpf.service` and `falco-kmod.service`, and `falco.service` is an alias for the one that is enabled ([packages](https://falco.org/docs/setup/packages/)). The files under `/etc/falco` are then plain files on the node.

When the driver produces events faster than Falco reads them, the buffer fills and events are dropped. A dropped `execve` is an alert that never fires. `syscall_event_drops` in `falco.yaml` reports this by default with `actions: [log, alert]` once drops pass 10% of events in a second. The alert comes from the rule name `Falco internal: syscall event drop`. It has priority `Debug` and carries `n_drops` and `n_evts`. With `metrics.enabled: true` and `webserver.prometheus_metrics_enabled: true`, the counters are `falcosecurity_scap_n_drops_total` and `falcosecurity_scap_n_evts_total`. The [documentation](https://falco.org/docs/troubleshooting/dropping/) treats 1-2% of events dropped on a subset of servers as acceptable, and suggests a larger `buf_size_preset`.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Falco's own log and its alerts, from the pod on one node
kubectl logs -n falco <falco-pod> -c falco

# Check a rules file against the default rules, without opening a driver
falco -V /etc/falco/falco_rules.yaml -V /etc/falco/falco_rules.local.yaml
```

**The driver does not load.** A healthy start logs `Opening 'syscall' source with modern BPF probe.` ([`helpers_inspector.cpp`](https://github.com/falcosecurity/falco/blob/0.45.2/userspace/falco/app/actions/helpers_inspector.cpp)). On a kernel without the two features the probe needs, libs reports `ring buffer map type is not supported` or `prog 'BPF_TRACE_RAW_TP' is not supported`. With `kmod`, Falco logs `Trying to inject the Kernel module and opening the capture again...` and, if that fails, `Unable to load the driver`. A fatal error ends the process with a line that starts with `Error:`.

**A rules file fails validation.** At start, a bad file is fatal. On a reload, the old rules stay and the `hot restart failure` alert fires. The usual mistake is a change to a default rule with no `override` section. Run in this session, on a file that holds only the rule name and `priority: WARNING`:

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

The cut line names the code `LOAD_ERR_YAML_VALIDATE` and ends with `Item has no mapping for key 'condition'`. Falco read the item as a new rule. A condition that names a macro no loaded file defines fails with `LOAD_ERR_VALIDATE` and `Undefined macro 'build_pods' used in filter.`

**The rule loads and no alert arrives.** Four settings hide a match. A rule can be disabled in its file or by the `rules` key. Its priority can be below the `priority` key. An earlier rule can match the same event first, under `rule_matching: first`. Or the alert went to a channel nobody reads, since `stdout_output` and `syslog_output` are the only ones enabled by default.

**Events are dropped.** The alert reads `Falco internal: syscall event drop. <N> system calls dropped in last second.` and arrives at most once every 30 seconds with the default `rate`. It needs the `priority` key at `debug`. The `log` action writes the same message to Falco's log at `debug` level, which the default `log_level: info` hides.

**Container fields are empty.** A `container.id` with no `container.name` means the runtime lookup did not answer in time or the socket is not mounted. The plugin skips an engine that does not answer within `engine_timeout`, 10 seconds by default, with a warning. The [documentation](https://falco.org/docs/troubleshooting/missing-fields/) adds that a process in the pod sandbox container has no image, and that with containerd the `cri` engine is the one that returns container names.

## Where each reader goes next

Falco reports what a container did. The next step depends on who has to act on the report.

- **Platform teams.** Install with the chart, set `driver.kind` on purpose and alert on `falcosecurity_scap_n_drops_total` before trusting a quiet node. The other fifteen tools, and where each one acts, are in [Kubernetes security tools and the CKS](/blog/kubernetes-security-tools-and-the-cks/).
- **CKS candidates.** Practise reading a default rule down to its macros, and changing it from `falco_rules.local.yaml` with `override`. The syscall tool the curriculum names is covered in [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/).
- **Application teams.** Read the alert's `rule` and `output_fields`, then the rule's `condition`. A syscall the workload never needs can be refused before it runs, which is the subject of [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/).

The names in this post were checked against Falco `0.45.2`, `falcosecurity/libs` `0.26.1`, `falcosecurity/rules` `falco-rules-5.2.0`, the `container` plugin `0.7.6`, the `k8saudit` plugin `0.16.1`, Falcosidekick `2.35.1`, the chart `falco-9.2.2`, the Kubernetes v1.37 documentation and falco.org on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `falco` `0.45.2` binary from `download.falco.org` was run in a Linux container with no driver, to validate rules files, print its version and replay one capture file. If Falco behaves differently from what is described, I'd like to hear about it in `#falco` on Kubernetes Slack.
