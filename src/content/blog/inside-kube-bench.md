---
title: "Inside kube-bench"
description: "How kube-bench turns the CIS Kubernetes Benchmark into checks on a node: the YAML in cfg/, how a benchmark is picked, one check from its audit command to PASS, FAIL, WARN or INFO, what cis-2.0 holds, the report and the exit code, managed clusters, running it as a Job, and what to check when the report is wrong."
pubDate: 2026-12-28T19:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 1
---

A kube-bench report can be wrong without saying so. Run for this post, the `0.17.0` release binary in a Linux container that is not a Kubernetes node (no kubelet, no `kubectl`, no cluster) printed a full report that ends:

```text
== Summary total ==
3 checks PASS
9 checks FAIL
35 checks WARN
0 checks INFO
```

Three checks passed on a machine with no Kubernetes on it, and the process exited with status 0. kube-bench found no version, assumed `1.18` and ran `cis-1.6`, its benchmark for Kubernetes v1.16 to v1.18. It skipped every control plane check, because no `kube-apiserver` process was running. Only a log line at `-v 1` says so: `Cant detect version, assuming default 1.18`.

kube-bench is a Go program from Aqua Security that runs the checks of the CIS Kubernetes Benchmark on one node. For each check it runs a shell command and tests the output, and it changes nothing.

kube-bench is implied by the curriculum of the Certified Kubernetes Security Specialist (CKS) exam: "Use CIS benchmark to review the security configuration of Kubernetes components (etcd, kubelet, kubedns, kubeapi)". [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. This post follows one check from its YAML to the report, for three readers:

- **Platform teams** who run it on a schedule and have to know what a count of `FAIL` means.
- **CKS candidates** who have to read a failed check, find the flag or the file it names and fix it.
- **Application teams** who are handed a report and need to know which lines are about their workloads.

Everything below was read from kube-bench `v0.17.0`: its source, its `cfg/` directory and its documentation at that tag.

## Where the CKS puts it

The curriculum has that line under Cluster Setup, 15% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line names a benchmark and no tool. The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for kube-bench or for the Center for Internet Security. It has `kubernetes.io/docs/` and `etcd.io/docs/`, the documentation of the components that the checks read. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say that each node is reached with `ssh` and that `sudo -i` gives elevated privileges there. Every check reads a process or a file on a node. Of the four components in the line, kube-bench's files for `cis-2.0` have checks for etcd, the kubelet and the API server. None of the five files contains the string `dns`.

## The benchmark and the tool

The benchmark and the tool have different owners.

The CIS Kubernetes Benchmark is a document. The Center for Internet Security, "a 501(c)(3) nonprofit organization", publishes it. Its [page](https://www.cisecurity.org/benchmark/kubernetes) calls it "the product of a community consensus process" that "consists of secure configuration guidelines". The PDF sits behind a form and was not read for this post. On 2026-12-28 the page lists version 2.1.0 for Kubernetes, and separate benchmarks for EKS, AKS, GKE, OKE and OpenShift.

kube-bench is Aqua Security's encoding of that document as YAML, with a runner. The [README](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/README.md) says it "implements the CIS Kubernetes Benchmark as closely as possible", and sends complaints about the benchmark itself to CIS. [`cfg/`](https://github.com/aquasecurity/kube-bench/tree/v0.17.0/cfg) at `v0.17.0` has 51 benchmark directories:

- **Twelve for the generic benchmark**, `cis-1.5` to `cis-2.0`. There is no `cis-2.1`.
- **39 for platforms and distributions**: EKS, GKE, AKS, ACK, OpenShift (`rh-*`), k3s, RKE, RKE2, MicroK8s and TKGI, plus one DISA STIG for EKS.

![One node of a cluster. On the host: the processes kube-apiserver, kube-controller-manager, kube-scheduler, etcd, kubelet and kube-proxy, and the files under /etc/kubernetes, /var/lib/kubelet, /var/lib/etcd, /etc/systemd, /lib/systemd and /usr/bin. A kube-bench pod from a Job holds cfg/config.yaml (process names, file paths, the version map), cfg/cis-2.0 (131 checks) and the kube-bench process, which fills in variables such as $kubeletbin, runs each audit with /bin/sh and tests the output. The pod reaches the host three ways: ps through hostPID: true, GET /version and kubectl to the API server, and stat, cat and find through read-only hostPath mounts. It writes the report to its log and changes nothing on the node.](./images/kube-bench-on-a-node.svg)

*What a kube-bench pod reads on a node, and through what.*

The runner needs three things from a node. [`cfg/config.yaml`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cfg/config.yaml) says where to look for each.

- **Processes.** `getBinaries` ([`cmd/util.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cmd/util.go)) looks for each component under a list of names, with `ps -C <name> -o cmd --no-headers`. A pod sees the host's processes only with `hostPID: true`.
- **Files.** `getFiles` takes the first path that exists from a list per component. The kubelet's list starts with `/etc/kubernetes/kubelet-config.yaml` and defaults to `/var/lib/kubelet/config.yaml`. A pod sees them through `hostPath` mounts.
- **The API server**, for the cluster's version and for the `kubectl` commands in the `policies` checks.

What it finds replaces variables in the check files, such as `$kubeletbin` and `$kubeletconf`.

## Which benchmark it runs

Before any check runs, `getBenchmarkVersion` ([`cmd/common.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cmd/common.go)) picks one directory of `cfg/`.

![Decision flow. With --benchmark, kube-bench uses that directory of cfg/. With --version or KUBE_BENCH_VERSION, it goes straight to the version map. Otherwise it looks for a platform suffix in the server's gitVersion (eks, gke, aks, k3s, rke2r, rancher, ocp and two more). A Go switch per platform then picks the benchmark: eksBenchmark("1.33") returns eks-1.8.0. With no platform it detects the Kubernetes version by the first method that works: /version on the API server with the pod's token, kubectl version, kubelet --version, find / for a file named kubelet. With none it assumes 1.18. version_mapping in cfg/config.yaml has no entry for 1.37 or 1.36 and maps 1.35, its last entry, to cis-2.0. Version 1.18 maps to cis-1.6.](./images/kube-bench-pick-benchmark.svg)

*From the flags and the cluster to one directory of `cfg/`.*

`--benchmark` names the directory. `--version`, or `KUBE_BENCH_VERSION`, names a Kubernetes version for the map. Giving both flags is an error.

`version_mapping` has 21 Kubernetes versions, `"1.15"` to `"1.35"`. For a version with no entry, `mapToBenchmarkVersion` subtracts one from the minor until it finds one. Run for this post with `--version 1.37 -v 2`, with the log prefix cut by `grep -o`:

```text
mapToBenchmarkVersion for k8sVersion: "1.37" cisVersion: "" found: false
mapToBenchmarkVersion for k8sVersion: "1.36" cisVersion: "" found: false
mapToBenchmarkVersion for k8sVersion: "1.35" cisVersion: "cis-2.0" found: true
Mapped Kubernetes version: 1.37 to Benchmark version: cis-2.0
```

Three consequences:

- **A cluster newer than the map gets the newest generic benchmark, without a message.** [`docs/platforms.md`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/docs/platforms.md) lists `cis-2.0` for Kubernetes 1.34 and 1.35.
- **A version that cannot be detected becomes `1.18`.** That is `defaultKubeVersion`, and it maps to `cis-1.6`.
- **The platform functions do not fall back the same way.** `eksBenchmark` returns `eks-1.8.0` for 1.32 to 1.34 and `eks-1.5.0` for any version it does not list, newer ones included. `gkeBenchmark` and `aksBenchmark` default to their newest, `gke-1.9.0` and `aks-1.8`.

## One check, from YAML to a state

A benchmark directory has one file per target, each a list of groups of checks. This is check 4.2.1, verbatim from [`cfg/cis-2.0/node.yaml`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/cfg/cis-2.0/node.yaml#L157-L178) with the body of `remediation` cut:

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

- **`id` and `text`** are what the report prints. `--check` and `--group` select by `id`.
- **`audit`** is a shell command. `runAudit` ([`check/check.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/check/check.go)) pipes it to `/bin/sh` and keeps standard output and standard error together. **`audit_config`** is a second one, usually a `cat` of a configuration file.
- **`test_items`** each look for one keyword. `flag` is searched in the output of `audit`. If it is not there, `path`, a JSONPath expression, is evaluated on the output of `audit_config`, parsed as JSON or YAML. A third key, `env`, names an environment variable of the process.
- **`set`** defaults to `true`: the keyword has to be present. With `set: false` it has to be absent.
- **`compare`** tests the value found, with an `op` and a `value`. `compareOp` ([`check/test.go`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/check/test.go)) knows `eq`, `noteq`, `gt`, `gte`, `lt`, `lte`, `has`, `nothave`, `regex`, `valid_elements` and `bitmask`. `bitmask` compares file modes: 600 or more restrictive.
- **`bin_op`** joins several items with `and`, the default, or `or`.
- **`scored` and `type`** decide which state a result becomes.

`Check.run` settles the state in this order:

1. `type: skip`, or an `id` given to `--skip`: `INFO`.
2. `type: manual`: `WARN`. No command runs.
3. No `tests` key and no `type`: `WARN`, scored or not.
4. An audit command exits non-zero: `FAIL` if scored, `WARN` if not.
5. The tests hold: `PASS`. They do not: `FAIL` if scored, `WARN` if not.

So `FAIL` covers a wrong setting and a check that could not run. `WARN` covers both for unscored checks, and every manual one.

A check tests what its YAML says. Three checks were run for this post against a stand-in: a copy of `sleep` named `kubelet`, and a kubelet configuration file with `authentication.anonymous.enabled: false` and `seccompDefault: false`. Check 4.2.1 passed, with the expected result `'{.authentication.anonymous.enabled}' is equal to 'false'`. Check 4.2.14 also passed. Its text is "Ensure that the --seccomp-default parameter is set to true (Manual)", and its one test item has a `flag`, a `path` and no `compare`, so it tests that the key is present. It reported `'{.seccompDefault}' is present` for a file that turns the setting off ([What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets)).

## What `cis-2.0` holds

The benchmark a v1.37 cluster gets has 131 checks in five files.

![Stacked bars of the 131 checks in cfg/cis-2.0 of kube-bench v0.17.0, by target file. master.yaml has 60: 47 scored, 12 unscored with a test, 1 manual. etcd.yaml has 7: 6 scored, 1 unscored with a test. controlplane.yaml has 5: 1 unscored with a test, 4 manual. node.yaml has 25: 12 scored, 13 unscored with a test. policies.yaml has 34: 11 unscored with a test, 23 manual. The 65 scored checks end in PASS or FAIL. The 38 unscored checks with a test end in PASS or WARN. The 28 with type: manual always end in WARN.](./images/kube-bench-cis-2-0-checks.svg)

*Counted for this post from the five files of `cfg/cis-2.0` at `v0.17.0`.*

Half of them can fail. The 65 scored checks are the ones whose text ends in "(Automated)". The other 66 end in "(Manual)" and are not scored. 38 of those have an audit command and tests, and report `PASS` or `WARN`. The last 28 have `type: manual` and report `WARN` on every cluster: 23 are in `policies.yaml`, the only file about workloads. Only skipping them takes those 28 out of the `WARN` count.

## The report and the exit code

The default output is text, per target: a result line for each check, the remediations and a summary. `--noresults`, `--noremediations`, `--nosummary` and `--nototals` each remove one part.

The text report hides one distinction. For a `FAIL`, `prettyPrint` prints the check's `remediation` and nothing else, also when the audit command could not run. For a `WARN` that could not run it prints `audit test did not run:` and the error. [`docs/flags-and-commands.md`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/docs/flags-and-commands.md) says the remediation of a `FAIL` "includes an error message describing why the test could not be run". At `v0.17.0` that message is only in the log at `-v 2` and in the JSON.

`--json` prints one object with `Controls`, a list with one entry per target, and `Totals`. Each check carries `test_number`, `status`, `scored`, `actual_value`, `expected_result` and, when one was recorded, `reason`. From the stand-in run, on a machine with no `kube-proxy`, reduced with `jq` to five keys and wrapped with `fold`:

```json
...
{
  "test_number": "4.3.1",
  "status": "FAIL",
  "scored": true,
  "expected_result": "",
  "reason": "failed to run: \"/bin/ps -fC proxy\", output: \"UID        PID  PPID  C
 STIME TTY          TIME CMD\\n\", error: exit status 1"
}
```

`--junit` writes JUnit XML, where `WARN` and `INFO` become skipped test cases. `--asff` sends one finding per `FAIL` and `WARN` to AWS Security Hub. `--pgsql` stores the JSON in PostgreSQL.

The exit status is 0 whatever the checks say, unless `--exit-code` is set. `exitCodeSelection` returns that number when any target has a `FAIL`. `WARN` never counts. Run for this post with `--exit-code 42` on one failing check, the exit status was 42.

## Managed clusters

On a managed cluster kube-bench reaches the worker nodes and nothing else. [`docs/running.md`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/docs/running.md) says: "It is impossible to inspect the master nodes of managed clusters, e.g. GKE, EKS, AKS and ACK, using kube-bench as one does not have access to such nodes".

`cfg/` has six EKS benchmarks, five for GKE, three for AKS and one for ACK. `eks-1.8.0` has 50 checks:

- **`master.yaml`** has no group at all.
- **`node.yaml`** has 13 checks, all scored, on the kubelet and its files.
- **`policies.yaml`** has 23, of which 14 run `kubectl` and nine are `type: manual`.
- **`controlplane.yaml` and `managedservices.yaml`** have 14 between them, all `type: manual`. kube-bench prints their remediation, text about the AWS console and the `aws` command, and runs none of it.

`job-eks.yaml` pins `--benchmark eks-1.5.0` and `job-gke.yaml` pins `gke-1.2.0`, both older than the newest in `cfg/`.

## In production

In production kube-bench is one pod per node, with wide read access to that node.

**The Job.** The repository ships Job manifests and no `CronJob` or `DaemonSet`. From [`job.yaml`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/job.yaml), with eleven of its mounts cut:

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

`job.yaml` has twelve `hostPath` mounts, all read-only, and no node selector or toleration, so it checks whichever node the scheduler picks. The plain `kube-bench` command then chooses targets from what runs there:

- **`master` and `controlplane`** only if an API server, a scheduler and a controller manager are all found.
- **`etcd`** only if an etcd process is found.
- **`node` and `policies`** always.

`job-master.yaml` adds node affinity for the control plane labels and the matching tolerations, and runs `kube-bench run --targets master`: no `etcd` and no `controlplane` target.

**The configuration that matters.**

- **Pin the benchmark.** `--benchmark cis-2.0` in the command takes detection out of the run.
- **Pin the image.** Only `job.yaml` names `v0.17.0`. Every other job file uses `latest`.
- **Set `--exit-code`** when a failed Job should mean failed checks.
- **Send the report somewhere.** By default it is only in the pod's log. The binary offers `--json` with `--outputfile`, `--asff` and `--pgsql`.
- **Record exceptions as skips.** `--skip` with a list of ids, or `type: skip` in a mounted copy of the YAML, turns a check into `INFO`.

The README also notes that Trivy and the Trivy Operator run CIS scans ([Inside Trivy](/blog/inside-trivy/)).

**What it costs.** The pod's access. The Baseline level of the [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) forbids `hostPID: true` and `hostPath` volumes, so the Job needs a namespace that allows them. Whoever can change the Job's image or command can read `/etc/kubernetes`, `/var/lib/etcd` and `/var/lib/kubelet` on a node.

**What it cannot do.** kube-bench reads configuration at one moment and exits. It does not see what a process does at run time ([Inside Falco](/blog/inside-falco/) covers that), and it fixes nothing. One run covers one node. A `PASS` is the result of the YAML's test, which can be weaker than the check's text (4.2.14 above). It trails the benchmark and Kubernetes: no `cis-2.1`, and a version map that ends at 1.35.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Which version and benchmark were chosen, and which targets were skipped
kube-bench -v 1 2>&1 | grep -E 'Benchmark version|Skipping|assuming default'

# Why one check did not pass: its expected result, or the reason it did not run
kube-bench --benchmark cis-2.0 run --targets node --check 4.2.1 --json

# The benchmark directories of a package install (/opt/kube-bench/cfg in the image)
ls /etc/kube-bench/cfg
```

- **The report belongs to another Kubernetes version**, for example with a group named "Pod Security Policies".
  - Detection fell through to `1.18`: no service account token, and no `kubectl` or `kubelet` on the `PATH`. `job.yaml` mounts the host's `/usr/bin` at `/usr/local/mount-from-host/bin` for that.
  - The JSON has the benchmark in `version`. Pin it with `--benchmark`.
- **Sections 1, 2 and 3 are missing.**
  - The pod ran on a worker node, or without `hostPID: true`, or the control plane processes run under names that are not in the `bins` lists of `cfg/config.yaml`.
  - The log has `== Skipping master checks ==` at `-v 1`.
- **Every scored kubelet check is `FAIL` and the others are `WARN`.**
  - No kubelet process was found, so `$kubeletbin` was not replaced. The shell expands it to nothing, and `ps` answered `error: list of command names must follow -C` in the container run for this post.
- **File checks answer for files that are not there.**
  - In that container `cis-2.0` check 4.1.2 passed: its audit prints `File not found`, which one of its test items accepts. Check 4.1.1 failed on empty output.
- **4.3.1 fails on a node that runs no `kube-proxy` process.**
  - The component is optional, so `$proxybin` becomes `proxy` and `ps -fC proxy` exits with status 1, as in the JSON above.
- **`config file is missing 'target_mapping' section`.**
  - A release binary run from its tarball looks for `/etc/kube-bench/cfg`. Pass `--config-dir` and `--config`, as [`docs/installation.md`](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/docs/installation.md) shows.

## Where each reader goes next

The next step depends on what the report is used for.

- **Platform teams.** Pin `--benchmark` and the image, set `--exit-code`, and schedule a Job per node pool. For what a node's processes do between two reports, read [Inside Falco](/blog/inside-falco/#from-a-syscall-to-an-alert).
- **CKS candidates.** Read a check's `audit` and `remediation` in `cfg/cis-2.0/`, then make the change in the static pod manifest or the kubelet configuration it names, with `kubernetes.io/docs/` open for the flag. The next tool that is set up on the node itself is in [Inside AppArmor on Kubernetes](/blog/inside-apparmor-on-kubernetes/).
- **Application teams.** Look at section 5 of a report: it is the only one about workloads, and 23 of its 34 checks are a `WARN` for a person to follow up. For checks that run on a manifest before it reaches a cluster, read [Inside KubeLinter](/blog/inside-kubelinter/).

The names in this post were checked against kube-bench `v0.17.0`, the Kubernetes v1.37 documentation, the CKS curriculum v1.37 with the Linux Foundation's pages, and cisecurity.org, on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `0.17.0` release binary was run in a Linux container that is not a node, for the output quoted above and for three checks against the stand-in kubelet. One script counted the checks in `cfg/`. If kube-bench behaves differently from what is described, I'd like to hear about it in the issues or the GitHub Discussions of `aquasecurity/kube-bench`, the two places its `CONTRIBUTING.md` names.
