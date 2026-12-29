---
title: "Inside kube-bench"
description: "How kube-bench turns the CIS Kubernetes Benchmark into checks on a node: how a benchmark is picked, how one check becomes PASS, FAIL, WARN or INFO, what cis-2.0 holds, the exit code, managed clusters, running it as a Job, and what to check when the report is wrong."
pubDate: 2026-11-05
updatedDate: 2026-12-28
series: "Kubernetes security tools and the CKS"
seriesOrder: 1
---

The text report of kube-bench does not say which benchmark it ran. The `0.17.0` release binary was run for this post in a Linux container that is not a Kubernetes node (no kubelet, no `kubectl`, no cluster). It printed a full report that ends:

```text
== Summary total ==
3 checks PASS
9 checks FAIL
35 checks WARN
0 checks INFO
```

Three checks passed on a machine with no Kubernetes on it, and the process exited with code 0. kube-bench found no version, assumed `1.18` and ran `cis-1.6`, its benchmark for Kubernetes v1.16 to v1.18. It skipped every control plane check, because no `kube-apiserver` process was running. Standard error warned that `kubectl` and `kubelet` were not found. The log says what was assumed, but only from `-v 1`: `Cant detect version, assuming default 1.18`.

kube-bench is a Go program from Aqua Security that runs the checks of the CIS Kubernetes Benchmark on one node. For each check it runs a shell command and tests the output, and it changes nothing.

kube-bench is implied by the curriculum of the Certified Kubernetes Security Specialist (CKS) exam: "Use CIS benchmark to review the security configuration of Kubernetes components (etcd, kubelet, kubedns, kubeapi)". [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. This post follows one check from its YAML to the report, for three readers:

- **Platform teams** who run it on a schedule and have to know what a count of `FAIL` means.
- **CKS candidates** who have to read a failed check, find the flag or the file it names and fix it.
- **Application teams** who are handed a report and need to know which lines are about their workloads.

Everything below was read from kube-bench `v0.17.0` (its source, `cfg/` directory and documentation at that tag); the full list is at the end.

## Where the CKS puts it

The curriculum has that line under Cluster Setup, 15% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for kube-bench or for the Center for Internet Security. It has `kubernetes.io/docs/` and `etcd.io/docs/`, the documentation of the components that the checks read. The checks on those components read a process or a file on a node. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that `sudo -i` gives elevated privileges on any node. Of the four components in the line, kube-bench's files for `cis-2.0` have checks for etcd, the kubelet and the API server. None of them contains the string `dns`.

## The benchmark and the tool

The CIS Kubernetes Benchmark is a document, published by the Center for Internet Security. The PDF was not read. On 2026-12-28 its [page](https://www.cisecurity.org/benchmark/kubernetes) lists version 2.1.0 for Kubernetes.

kube-bench is Aqua Security's encoding of that document as YAML, with a runner. [`cfg/`](https://github.com/aquasecurity/kube-bench/tree/v0.17.0/cfg) at `v0.17.0` has 51 benchmark directories:

- **Twelve for the generic benchmark**, `cis-1.5` to `cis-2.0`. There is no `cis-2.1`.
- **39 for managed services and distributions** (EKS, GKE, AKS, OpenShift, k3s, RKE2 and others), one of them a DISA STIG for EKS.

## What it reads on a node

The runner needs three things from a node, and [`cfg/config.yaml`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cfg/config.yaml) says where to look for each.

![A kube-bench pod, from a Job, on one node of a cluster. It holds cfg/config.yaml and the 131 checks of cfg/cis-2.0. It finds the host's processes (kube-apiserver, kube-controller-manager, kube-scheduler, etcd, kubelet, kube-proxy) with ps, through hostPID: true. It reads files under /etc/kubernetes, /var/lib/kubelet, /var/lib/etcd, /etc/systemd, /lib/systemd and /usr/bin with stat, cat and find, through read-only hostPath mounts. It asks the API server with GET /version and kubectl. It writes the report to its log and changes nothing on the node.](./images/kube-bench-on-a-node.svg)

*What a kube-bench pod reads on a node, and through what.*

- **Processes.** `getBinaries` ([`cmd/util.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cmd/util.go)) looks for each component under a list of names, with `ps -C <name> -o cmd --no-headers`. A pod sees the host's processes only with `hostPID: true`.
- **Files.** `getFiles` takes the first path that exists from a list per component. The kubelet's list starts with `/etc/kubernetes/kubelet-config.yaml` and defaults to `/var/lib/kubelet/config.yaml`.
- **The API server**, for the cluster's version and for the `kubectl` commands in the `policies` checks.

What it finds replaces variables such as `$kubeletbin` in the check files, `remediation` text included.

## Which benchmark it runs

Before any check runs, `getBenchmarkVersion` ([`cmd/common.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cmd/common.go)) picks one directory of `cfg/`.

![Decision flow. --benchmark names the directory of cfg/. --version, or KUBE_BENCH_VERSION, goes straight to the version map. Otherwise a platform goes to a Go switch: eksBenchmark("1.33") returns eks-1.8.0. With no platform, the version comes from GET kubernetes.default.svc/version. If that fails, one of three steps runs, by what is on the PATH: kubectl version, or kubelet --version, or, with neither, a kubelet that find / returns. If that fails too, the version is 1.18. version_mapping takes 1.37 to 1.35 and cis-2.0, and 1.18 to cis-1.6.](./images/kube-bench-pick-benchmark.svg)

*From the flags and the cluster to one directory of `cfg/`.*

`--benchmark` names the directory. `--version`, or `KUBE_BENCH_VERSION`, names a Kubernetes version for the map. Giving both is an error. With neither, kube-bench looks for a platform in three places:

- a suffix in the server's `gitVersion`: `eks`, `gke`, `k3s` and three more;
- a label or an annotation on a node, which it asks the API server for: AKS, RKE;
- the output of `oc version`: OpenShift.

With no platform, `getKubeVersion` in `cmd/util.go` detects the Kubernetes version. Step 1 comes first. If it fails, one of the others runs, chosen by what is on the `PATH`:

1. It requests `https://kubernetes.default.svc/version` with the pod's ServiceAccount token, up to ten times, one second apart.
2. With `kubectl` on the `PATH`, it runs `kubectl version -o json`. Output that is not JSON ends in `1.18`, and nothing else is tried.
3. With no `kubectl` and a `kubelet` there, it runs `kubelet --version`.
4. With neither, it runs `find /` for an executable named `kubelet`. If that fails, it warns on standard error and assumes `1.18`.

`1.18` is `defaultKubeVersion`, and it maps to `cis-1.6`. The [`Dockerfile`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/Dockerfile) installs `kubectl`, so a pod of the image never reaches step 3.

`version_mapping` has 21 Kubernetes versions, `"1.15"` to `"1.35"`. For a version with no entry, `mapToBenchmarkVersion` subtracts one from the minor until it finds one. So a cluster newer than the map gets the newest generic benchmark, without a message. Only the log at `-v 2` shows the steps, here for `--version 1.37` with the log prefix cut:

```text
mapToBenchmarkVersion for k8sVersion: "1.37" cisVersion: "" found: false
mapToBenchmarkVersion for k8sVersion: "1.36" cisVersion: "" found: false
mapToBenchmarkVersion for k8sVersion: "1.35" cisVersion: "cis-2.0" found: true
Mapped Kubernetes version: 1.37 to Benchmark version: cis-2.0
```

The platform functions do not fall back the same way:

- `eksBenchmark` returns `eks-1.8.0` for 1.32 to 1.34 and `eks-1.5.0` for any version it does not list. So EKS 1.35 gets an older benchmark than 1.34.
- `gkeBenchmark` and `aksBenchmark` default to their newest, `gke-1.9.0` and `aks-1.8`.

## One check, from YAML to a state

A benchmark directory has one YAML file per target (`master`, `etcd`, `controlplane`, `node` and `policies` in `cis-2.0`), each a list of groups of checks. This is check 4.2.1, verbatim from [`cfg/cis-2.0/node.yaml`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cfg/cis-2.0/node.yaml#L157-L178) with the body of `remediation` cut:

```yaml
      - id: 4.2.1
        text: "Ensure that the --anonymous-auth argument is set to false (Automated)"
        audit: "/bin/ps -fC $kubeletbin"
        audit_config: "/bin/cat $kubeletconf"
        tests:
          test_items:
            - flag: "--anonymous-auth"
              path: '{.authentication.anonymous.enabled}'
              compare:
                op: eq
                value: false
        remediation: |
          ...
        scored: true
```

- **`id` and `text`** are what the report prints.
- **`audit`** is a shell command. `runAudit` ([`check/check.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/check/check.go)) pipes it to `/bin/sh` and keeps standard output and standard error together. **`audit_config`** is a second one, usually a `cat` of a configuration file.
- **`test_items`** each look for one keyword. `flag` is looked for in the output of `audit`. If it is not there, `path`, a JSONPath expression, is tried on the output of `audit_config`. A third key, `env`, names an environment variable of the process.
- **`set`** defaults to `true`: the keyword has to be present. `compare` is applied only when it is. With `set: false` the keyword has to be absent.
- **`compare`** tests the value found, with an `op` and a `value`. `compareOp` ([`check/test.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/check/test.go)) knows `eq`, `has`, `nothave`, `bitmask` and seven more. For `bitmask` the `value` is a file mode: with `"600"`, 644 fails and 400 passes.
- **`bin_op`** joins several items with `and`, the default, or `or`. Check 4.2.4 uses `or`: its port may be 0 or not set at all.

`Check.run` settles the state in this order:

1. `type: skip`, or an `id` given to `--skip`: `INFO`.
2. `type: manual`: `WARN`. No command runs.
3. No `tests` key and no `type`: `WARN`, scored or not.
4. `audit` or `audit_config` exits non-zero: `FAIL` if scored, `WARN` if not. A missing configuration file is forgiven when `audit` printed something.
5. The tests hold: `PASS`. They do not: `FAIL` if scored, `WARN` if not.

So `FAIL` covers a wrong setting and a check that could not run. `WARN` covers both for unscored checks, and every manual one.

## What an audit reads

Where an audit looks decides when a fix shows in the report.

Checks on control plane flags read the command line of the running process. In `cfg/cis-2.0/master.yaml`, 29 of the 30 checks of group 1.2, the API server's, have this audit:

```yaml
        audit: "/bin/ps -ef | grep $apiserverbin | grep -v grep"
```

An edit to the static pod manifest shows only when a process with the new command line is running.

Checks on kubelet settings (group 4.2) look in two places, in this order:

1. The flag, in the output of `ps`.
2. The key, in the kubelet's configuration file, only when the flag is not there.

So a flag on the command line hides the file. With no such flag, an edit to the file turns the check to `PASS` before the kubelet is restarted, because kube-bench never asks the running kubelet.

The test itself can be stricter or weaker than the check's text.

Check 4.2.1 is stricter. Its one item has `set` at its default, so it fails when the key is found nowhere. By the source (not run), a kubelet with no such flag and no such key in its configuration file is `FAIL`. But Kubernetes `v1.37.4` sets the field to `false` when a `KubeletConfiguration` omits it ([`defaults.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/kubelet/apis/config/v1beta1/defaults.go)). The expected result in the JSON report tells the two apart: it ends in `is present` for a missing key and in `is equal to 'false'` for a wrong value.

Check 4.2.14 is weaker. Its text is "Ensure that the --seccomp-default parameter is set to true (Manual)". Its one test item has no `compare`, so it tests only that the key is present. A configuration file with `seccompDefault: false` passed, with `'{.seccompDefault}' is present` as the expected result. (The kubelet was a stand-in: a copy of `sleep` named `kubelet`.) What the setting does is in [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).

## What `cis-2.0` holds

The benchmark a v1.37 cluster gets has 131 checks in five files.

![Stacked bars: the 131 checks of cfg/cis-2.0 by target file. master.yaml has 60: 47 scored, 12 unscored with a test, 1 manual. etcd.yaml has 7: 6 scored, 1 unscored with a test. controlplane.yaml has 5: 1 unscored with a test, 4 manual. node.yaml has 25: 12 scored, 13 unscored with a test. policies.yaml has 34: 11 unscored with a test, 23 manual.](./images/kube-bench-cis-2-0-checks.svg)

*Counted from the five files of `cfg/cis-2.0` at `v0.17.0`.*

Half of them can fail:

- **65 are scored**, and report `PASS` or `FAIL`. Their text ends in "(Automated)", and that of all the others in "(Manual)".
- **38 are unscored but run a test**, and report `PASS` or `WARN`.
- **28 have `type: manual`**, and report `WARN` on every cluster. 23 of them are in `policies.yaml`, the only file about workloads.

Skipping the 28 takes them out of the `WARN` count. So does `--unscored=false`, which also drops the 38 that run a test.

The other 11 checks of `policies.yaml` run `kubectl` in the pod, with the pod's ServiceAccount. `job.yaml` names none, and the repository ships no Role for one. They are unscored, so a privileged container (5.2.2) and a refused `kubectl` both end in `WARN`. The text report does not name the pods. `actual_value` in the JSON does: for 5.2.2 it has a line per container, ending in `is_compliant: true` or `is_compliant: false`.

## The report and the exit code

The default output is text, per target: a result line for each check, the remediations and a summary. `--include-test-output` adds what the audit returned, under `[FAIL]` lines only.

When a check could not run, the text report says so for a `WARN` and not for a `FAIL`:

- **`WARN`**: `prettyPrint` prints `audit test did not run:` and the error.
- **`FAIL`**: it prints the check's `remediation` and nothing else, as it does for a wrong setting.

[`docs/flags-and-commands.md`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/docs/flags-and-commands.md) says the remediation of a `FAIL` "includes an error message describing why the test could not be run". At `v0.17.0` that message is only in the log at `-v 2` and in the `reason` key of the JSON, which the JUnit and ASFF outputs also carry. This is check 4.3.1 on a machine with no `kube-proxy`, reduced to five keys with `jq` and wrapped:

```json
{
  "test_number": "4.3.1",
  "status": "FAIL",
  "scored": true,
  "expected_result": "",
  "reason": "failed to run: \"/bin/ps -fC proxy\", output: \"UID        PID  PPID  C
 STIME TTY          TIME CMD\\n\", error: exit status 1"
}
```

A check that ran and found a wrong value has an `expected_result` and no `reason`. What it read is in `actual_value`.

The exit code is 0 whatever the checks say, unless `--exit-code` is set. `exitCodeSelection` returns that number when any target has a `FAIL`. `WARN` never counts.

## Managed clusters

On a managed cluster kube-bench reaches the worker nodes and nothing else. [`docs/running.md`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/docs/running.md) calls it "impossible to inspect the master nodes of managed clusters".

Of the 50 checks of `eks-1.8.0`, 27 run a test: 13 on the kubelet and its files, and 14 in `policies.yaml` through `kubectl`. The other 23 are `type: manual`, among them all 14 on the control plane and the managed services.

Three job files pin a benchmark, all older than the newest in `cfg/`:

- `job-eks.yaml` pins `eks-1.5.0`.
- `job-gke.yaml` pins `gke-1.2.0`.
- `job-aks.yaml` pins `aks-1.7`, and runs `--targets node` only.

AKS is recognized by a node's label or provider ID, so the pod's ServiceAccount has to be allowed to list nodes.

## In production

In production kube-bench is one pod per node, with wide read access to that node.

**The Job.** The repository ships Job manifests and no `CronJob` or `DaemonSet`. This is the pod of [`job.yaml`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/job.yaml), with one of its twelve mounts, all read-only:

```yaml
    spec:
      containers:
        - command: ["kube-bench"]
          image: docker.io/aquasec/kube-bench:v0.17.0
          name: kube-bench
          volumeMounts:
...
            - mountPath: /etc/kubernetes
              name: etc-kubernetes
              readOnly: true
...
      hostPID: true
      restartPolicy: Never
```

The host's `/usr/bin` is mounted too, as a second place to find `kubectl` or `kubelet` for version detection.

With no node selector or toleration, the Job checks whichever node the scheduler picks. The plain `kube-bench` command chooses targets from what runs there:

- **`master` and `controlplane`** only if an API server, a scheduler and a controller manager are all found.
- **`etcd`** only if an etcd process is found.
- **`node` and `policies`** always.

`kube-bench run` chooses nothing: without `--targets` it runs every file of the directory. On a worker node no API server is found and `$apiserverbin` is not replaced. Every check with it in the audit is then `FAIL` or `WARN`. `job-master.yaml` adds the affinity and tolerations for a control plane node, and runs `--targets master` only.

**The configuration that matters.**

- **Pin the benchmark.** With `--benchmark cis-2.0` a failed detection cannot turn the run into `cis-1.6`. Detection still runs and can still print its warning; its result is ignored.
- **Pin the image.** Only `job.yaml` names `v0.17.0`. Every other job file uses `latest`.
- **Set `--exit-code`** when a failed Job should mean failed checks, with `backoffLimit: 0`. `job.yaml` sets neither, and the [default of 6](https://v1-37.docs.kubernetes.io/docs/concepts/workloads/controllers/job/#pod-backoff-failure-policy) repeats the scan.
- **Send the report somewhere.** By default it is only in the pod's log. The binary offers `--json` or `--junit` with `--outputfile`, `--asff` for AWS Security Hub and `--pgsql`.
- **Record exceptions as skips.** `--skip`, or `type: skip` in a mounted copy of the YAML, turns a check into `INFO`.

**What it costs.** The pod's access. The Baseline level of the [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) forbids `hostPID: true` and `hostPath` volumes, so the Job needs a namespace that allows them. Whoever can change the Job's image or command can read `/etc/kubernetes`, `/var/lib/etcd` and `/var/lib/kubelet` on a node.

**What it cannot do.** kube-bench reads configuration at one moment and exits. It does not see what a process does at run time ([Inside Falco](/blog/inside-falco/)), and it fixes nothing.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# Which version and benchmark were chosen, and which targets were skipped
kube-bench -v 1 2>&1 | grep -E 'Benchmark version|Skipping|default (version|1)'

# Why one check did not pass: its expected result, or the reason it did not run
kube-bench --benchmark cis-2.0 run --targets node --check 4.2.1 --json
```

- **The report belongs to another Kubernetes version**, for example with a group named "Pod Security Policies".
  - In a pod of the image: the request to `/version` failed, and the image's `kubectl` did not print JSON. The log has `using default version: 1.18` at `-v 1`.
  - The log at `-v 2` says why the request failed. `Failed loading certificate Error:` means no ServiceAccount files. `Failed to get data Error:` means that the request itself failed.
  - With a release binary on a host (run): no `kubectl` or `kubelet` on the `PATH`.
  - The JSON has the benchmark in `version`, next to `"detected_version": "1.18"`. Pin it with `--benchmark`.
- **Sections 1, 2 and 3 are missing.**
  - The pod ran on a worker node, or without `hostPID: true`, or the control plane processes run under names that are not in the `bins` lists of `cfg/config.yaml`.
  - The log has `== Skipping master checks ==` at `-v 1` (run).
- **Every scored check of group 4.2, the kubelet's, is `FAIL`.**
  - No kubelet process was found, as in a pod without `hostPID: true`, and `ps` answered `error: list of command names must follow -C` (run).
- **A file check answers for a file that is not there** (run).
  - 4.1.2, on the owner of the kubelet's service file, is `PASS`: its audit prints `File not found`, which one of its test items accepts.
  - 4.1.1, on the file's mode, is `FAIL`: its audit prints nothing.
  - The paths it tries are the `svc` list of `kubelet` in `cfg/config.yaml`.
- **4.3.1 fails on a node that runs no `kube-proxy` process** (run).
  - The component is optional, so `$proxybin` becomes `proxy`, and `ps -fC proxy` finds nothing. The JSON is [above](#the-report-and-the-exit-code). Where there is no kube-proxy by design, `--skip 4.3.1` reports `INFO`.
- **`config file is missing 'version_mapping' section`**, or `'target_mapping'` with `--benchmark` (the second: run).
  - A release binary run from its tarball looks for `/etc/kube-bench/cfg`. Pass `--config-dir` and `--config`, as [`docs/installation.md`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/docs/installation.md) shows.

## Where each reader goes next

The next step depends on what the report is used for.

- **Platform teams.** Schedule a Job per node pool, with the settings of [In production](#in-production). For what a node's processes do between two reports, read [Inside Falco](/blog/inside-falco/#from-a-syscall-to-an-alert).
- **CKS candidates.** Read a check's `audit` and `remediation` in `cfg/cis-2.0/`, then make the change in the static pod manifest or the kubelet configuration it names, with `kubernetes.io/docs/` open for the flag. The next tool that is set up on the node itself is in [Inside AppArmor on Kubernetes](/blog/inside-apparmor-on-kubernetes/).
- **Application teams.** Look at section 5 of a report, the only one about workloads. For checks that run on a manifest before it reaches a cluster, read [Inside KubeLinter](/blog/inside-kubelinter/).

The names in this post were checked against kube-bench `v0.17.0`, the Kubernetes v1.37 documentation and `v1.37.4` source, the CKS curriculum v1.37 with the Linux Foundation's pages, and cisecurity.org, on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `0.17.0` release binary was run in a Linux container that is not a node, for the output quoted above and for three checks against the stand-in kubelet. If kube-bench behaves differently from what is described, I'd like to hear about it in the issues or the GitHub Discussions of `aquasecurity/kube-bench`.
