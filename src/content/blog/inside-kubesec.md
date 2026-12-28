---
title: "Inside Kubesec"
description: "How Kubesec turns one Kubernetes manifest into a score: the 30 rules and what their predicates match, the JSON report, what decides the exit code, a CI gate, and the documents a scan can miss."
pubDate: 2026-12-28T10:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 10
---

A CI job runs `kubesec scan` on a Deployment that sets no `securityContext`. The report says `Passed with a score of 0 points`, and the job fails with exit code 2. A second job scans a pod that mounts the node's root filesystem, runs as UID 0 and adds `SYS_MODULE`. It passes with a score of 3, because the pod names a ServiceAccount. Both were run for this post.

Kubesec reads one Kubernetes resource and adds up points from 30 rules compiled into the binary. It contacts no cluster, and the score counts fields in a file.

Kubesec is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam, and [the overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. This post follows one manifest from the file to the exit code, for three readers:

- **Platform teams** who gate merges on the scan and need to know what the exit code counts.
- **CKS candidates** who have to scan a manifest, read the report and fix what it names.
- **Application teams** whose pull request fails on a score and who want to know which field moves it.

Everything below was read from Kubesec `v2.15.0` and kubeconform `v0.8.0`, and the release binary was run for this post; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 puts static analysis in Supply Chain Security, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)". The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for Kubesec. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) list the command-line tools pre-installed on the SSH hosts: `kubectl`, `yq`, `curl`, `wget` and `man`. Neither Kubesec nor `jq` is on that list. The binary carries its own reference in `kubesec scan --help` and `kubesec print-rules`, and `--format table` needs no `jq`.

## One resource, thirty rules

Kubesec works from the file. The only thing it fetches is a JSON schema.

![Rendered YAML or JSON arrives as a file, on standard input or as the body of POST /scan. Kubesec splits it into documents, validates each against a JSON schema, evaluates 30 rules and writes a JSON report and an exit code. It never contacts the cluster.](./images/kubesec-where-it-sits.svg)

*One manifest in, one report and one exit code out.*

`kubesec scan` takes a file, or `-` for standard input, and does three things.

1. **Split.** Input that parses as JSON is one document. Anything else is cut where a line is exactly `---` ([`ruleset.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/pkg/ruler/ruleset.go#L324)).
2. **Validate.** [kubeconform](https://github.com/yannh/kubeconform/blob/v0.8.0/pkg/validator/validator.go#L76) checks each document with `Strict: true`, so a field the schema does not know is an error. With no flag it downloads the `master` schemas of `yannh/kubernetes-json-schema` from `raw.githubusercontent.com`. A document that fails gets `"valid": false` and no rule runs on it.
3. **Evaluate.** Every rule that lists the document's `kind` runs. The score is the sum of the points of those that matched.

The rules are a Go slice in [`ruleset.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/pkg/ruler/ruleset.go#L34), and no flag or file adds one. This is one of them:

```go
{
  Predicate: rules.AllowPrivilegeEscalation,
  ID:        "AllowPrivilegeEscalation",
  Selector:  "containers[] .securityContext .allowPrivilegeEscalation == true",
  Reason:    "Ensure a non-root process can not gain more privileges",
  Kinds:     []string{"Pod", "Deployment", "StatefulSet", "DaemonSet"},
  Points:    -7,
},
```

`Predicate` is the Go function that does the check. `Selector` is text for the report: nothing evaluates it, and a predicate can match more or less than it says. The sign of `Points` decides where the rule lands in the report:

- **Positive points, 17 rules.** A match goes to `passed` and adds the points. No match goes to `advise` and adds nothing.
- **Negative points, 13 rules.** A match goes to `critical` and subtracts the points. No match appears nowhere, so `allowPrivilegeEscalation: false` earns nothing.

`critical` means only that the points are negative, although `--format table` heads the column `Severity`: `SeccompUnconfined` costs one point and lands there.

![Bar chart of the 30 rules by points. Seventeen add points, 21 in all: two worth 3 and fifteen worth 1. Thirteen take away 152: two at minus 1, one each at minus 3, 5 and 7, five at minus 9 and three at minus 30.](./images/kubesec-rules-by-points.svg)

*Counted from the output of `kubesec print-rules` at `v2.15.0`.*

A predicate returns a count, usually of containers, and the rule matches when it is above 0 ([`ruleset.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/pkg/ruler/ruleset.go#L480)): one container is enough, and the points are added once.

The `Kinds` lists decide what Kubesec scores:

- **`Pod`, `Deployment`, `DaemonSet`:** 27 rules, and a highest score of 19.
- **`StatefulSet`:** 29 rules, two of them for `volumeClaimTemplates`, and a highest score of 21.
- **`ReplicaSet`, `Job`, `CronJob`:** one rule, `SecretsAsEnvironmentVariables`. A Job with a privileged container, run for this post, got `Passed with a score of 0 points`.
- **`RoleBinding`, `ClusterRoleBinding`:** one rule, `BindingsToSystemAnonymous`.
- **Every other kind:** no rule, and the message `This resource kind is not supported by kubesec`.

## A report, key by key

The first manifest is a Deployment named `http-echo` with one container and an image. Its scan was run for this post. Fourteen of the fifteen `advise` entries are cut, and the run script printed the last line.

```text
$ kubesec scan deployment.yaml
[
  {
    "object": "Deployment/http-echo.default",
    "valid": true,
    "fileName": "deployment.yaml",
    "message": "Passed with a score of 0 points",
    "score": 0,
    "scoring": {
      "advise": [
...
        {
          "id": "LimitsCPU",
          "selector": "containers[] .resources .limits .cpu",
          "reason": "Enforcing CPU limits prevents DOS via resource exhaustion",
          "points": 1
        },
...
      ]
    }
  }
]
exit code: 2
```

The report is a JSON array with one object per document:

- **`object`** is `<kind>/<name>.<namespace>`, with `default` when the manifest names no namespace.
- **`valid`** is `false` when schema validation failed, and **`message`** is then the validator's error.
- **`scoring`** holds `critical`, `passed` and `advise`. An empty list is left out, and each list is sorted by points, largest first.

The hardened manifest sets what thirteen of those fifteen ask for. This is its pod template `spec`, valid against the `v1.37.4` schema:

```yaml
spec:
  serviceAccountName: http-echo
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
    runAsGroup: 10001
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: http-echo
      image: registry.example.com/http-echo:1.0.0
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities:
          drop: ["ALL"]
      resources:
        requests:
          cpu: 50m
          memory: 64Mi
        limits:
          cpu: 200m
          memory: 64Mi
```

The scan now reports `Passed with a score of 15 points` and exits 0: twelve rules worth 1 and `ServiceAccountName` worth 3. `drop: ["ALL"]` satisfies both `CapDropAny` and `CapDropAll`. A second container with no `securityContext`, added for this post, left the score at 15.

The three `runAs` fields and the seccomp profile count at pod level, as here: a container that leaves one out takes the pod's result ([`helper.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/pkg/rules/helper.go#L25-L67)). `RunAsUser` and `RunAsGroup` need a value above 10000. A pod that set both to 10000, run for this post, kept both in `advise`.

`ApparmorAny` (3) and `HostUsers` (1) stay in `advise`: whether a node can load an AppArmor profile or run a pod in a user namespace is a fact about the cluster. `ApparmorAny` reads the `appArmorProfile` field ([Inside AppArmor on Kubernetes](/blog/inside-apparmor-on-kubernetes/)). The annotation that field replaced, set on the pod above, earned nothing.

## What decides the exit code

The message and the exit code use different thresholds. The message says `Passed` at a score of 0 or more. `kubesec scan` exits 0 when every report has a score above 0, and 2 when one does not ([`scan.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/cmd/scan.go#L144-L150)). `--exit-code` changes the 2.

![Decision flow. An invalid document, or one of a kind no rule lists, gets score 0. Otherwise the score is the sum of the matched rules. kubesec scan exits 0 if every score is above 0, 2 if any is 0 or below, and 1 with no report.](./images/kubesec-report-decision.svg)

*Three checks per document, then one exit code for the whole input.*

Exit code 1 means there is no report: a missing file, an empty file, an unknown ID in `--rules`, or one document that is not valid YAML, whatever came before it. The error goes to standard output, where a script expects JSON.

Two results follow, each run for this post:

- **A rendered chart fails.** A ServiceAccount, a Service and the hardened Deployment in one file exit 2: the two unsupported kinds score 0. A Job or a ClusterRoleBinding, whose only rule is negative, fails the same way.
- **Negative rules alone always fail.** `--rules Privileged,CapSysAdmin,HostNetwork` on the hardened Deployment scores 0 and exits 2. With `--rules`, a kind that none of the chosen rules lists gets the unsupported-kind message.

## How to read a score

A score adds up 30 fixed checks on one file. It does not rank workloads by risk.

A passing score can hide what the rules do not look for. The pod from the first paragraph mounts `hostPath: /`, sets `runAsUser: 0` and adds `SYS_MODULE`. No negative rule covers any of that: UID 0 only leaves `RunAsUser` in `advise`, and `ServiceAccountName` gives the pod 3 points.

It can also hide what a rule looks for and misses. Several predicates in [`pkg/rules`](https://github.com/controlplaneio/kubesec/tree/v2.15.0/pkg/rules) are a text search. Each Kubesec result below was run for this post:

- **`CapSysAdmin`** searches `capabilities.add` for the text `SYS_ADMIN`. `add: ["ALL"]` costs nothing, although containerd then adds every capability ([`spec_opts.go`](https://github.com/containerd/containerd/blob/v2.4.4/internal/cri/opts/spec_opts.go#L209)).
- **`DockerSock`** matches a `hostPath` that contains `/var/run/docker.sock`. `/run/docker.sock`, the same socket where `/var/run` links to `/run`, costs nothing.
- **`ProcMount`** matches any `hostPath` that contains `/proc`: `/data/processed` costs 9 points.
- **`BindingsToSystemAnonymous`** searches subject names for `system:anonymous`. A binding of `cluster-admin` to `system:unauthenticated`, the group of every anonymous request, scored 0.
- **`AllowPrivilegeEscalation`** matches an explicit `true`. Leaving the field out costs nothing, and the kubelet does not ask for `no_new_privs` ([`util.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/securitycontext/util.go#L179-L191)).
- **The two `VolumeClaim` rules** match a StatefulSet with no `volumeClaimTemplates`. One with no `securityContext` scores 2 and exits 0, where the same pod template in a Deployment scores 0 and exits 2.

A low score can describe a workload the cluster already protects. On a node with `seccompDefault` on, a container that sets no profile and is not privileged gets `RuntimeDefault` ([What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets)), and Kubesec still leaves `SeccompAny` in `advise`.

Read `critical` first and treat `advise` as fields to consider. Compare a manifest with its own earlier score.

## Six ways to run it

The [README](https://github.com/controlplaneio/kubesec/blob/v2.15.0/README.md) documents six ways to run Kubesec. Three are in its repository.

- **The command.** `kubesec scan` writes `json`, `table` or `template` output (`--format`). The repository ships `templates/sarif.tpl` for SARIF.
- **The HTTP server.** `kubesec http 8080` accepts a manifest on `POST /scan`, takes `?rule=<ID>` to filter and serves Prometheus metrics on `/metrics`. A pod at -37, run for this post, got a 200.
- **The container image.** `docker.io/kubesec/kubesec:v2` was not pulled for this post. Its [`Dockerfile`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/Dockerfile) starts `kubesec http 8080` and sets `SCHEMA_LOCATION=/schemas`. That directory holds the `master` schemas of Pod, DaemonSet, Deployment and StatefulSet, fetched when the image is built. Every other kind gets `could not find schema for <Kind>`, so a Job's one rule never runs. `--schema-location default` restores the upstream URL.

The other three live elsewhere, and only their READMEs were read. `https://v2.kubesec.io/scan` is ControlPlane's hosted API: the README says "Do not submit sensitive YAML to this public service". The [`kubectl` plugin's README](https://github.com/controlplaneio/kubectl-kubesec/blob/v1.1.0/README.md) says "By default the plugin will send scan requests to the hosted version". The [admission webhook](https://github.com/controlplaneio/kubesec-webhook/blob/v0.1.1/README.md), whose newest tag is `v0.1.1`, rejects workloads below `-min-score`.

## In production

In production Kubesec is a step in a CI job.

**Install.** The release has archives for Linux and macOS and a `kubesec_checksums.txt`. The archive used here matched it.

**Configuration.** Pin the schema. `--kubernetes-version 1.37.4` (no `v`) replaces `master`, and `--schema-location` takes a directory or a URL. `K8S_SCHEMA_VER` and `SCHEMA_LOCATION` set the same from the environment. A directory holds one file per kind ([`registry.go`](https://github.com/yannh/kubeconform/blob/v0.8.0/pkg/registry/registry.go#L22-L39)):

```text
schemas/v1.37.4-standalone-strict/deployment-apps-v1.json
```

With the download blocked, a scan with both flags, run for this post, read that file and reported 15.

Kubesec has no threshold flag, so a gate reads the JSON. This one takes a manifest and a minimum score. With `--exit-code 0`, a scan fails only when there is no report:

```bash
manifest=$1 min=$2
kubesec scan --exit-code 0 "$manifest" > report.json || { cat report.json; exit 1; }

# Every document in the file has a report.
docs=$(grep -c '^kind:' "$manifest")
[ "$docs" -eq "$(jq length report.json)" ] || exit 1

# Valid, nothing critical, no unscored pods, workloads at the minimum.
jq -e --argjson min "$min" '
  all(.[]; .valid)
  and all(.[]; (.scoring.critical // []) == [])
  and all(.[]; .object
    | test("^(Job|CronJob|ReplicaSet|ReplicationController|List)/") | not)
  and all(.[] | select(.object | test("^(Pod|Deployment|StatefulSet|DaemonSet)/"));
          .score >= $min)
' report.json > /dev/null
```

Run for this post on nine files with a minimum of 10, it passed only the rendered chart. It failed the privileged Job and a privileged pod behind `--- # debug pod`.

**What it costs.** By default each document costs one schema download, with no cache: [`schema.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/pkg/ruler/schema.go#L37) builds a new validator per document. `master` is not a release: a scan validates against whatever it holds that day.

**What it cannot do.** Kubesec scores one resource at a time: it does not follow a ServiceAccount to its RBAC or a pod to a NetworkPolicy. It reads rendered YAML and does not render Helm or Kustomize. No rule can be switched off for one resource. A Job, a CronJob and a ReplicaSet get one rule. A ReplicationController and a `kind: List` get none, so the gate refuses all five. `kubectl get pods -o yaml` prints a `kind: List`.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# One line per object the scan found: validity, score, message
kubesec scan --exit-code 0 app.yaml |
  jq -r '.[] | [.object, .valid, .score, .message] | @tsv'

# Which rules matched and which did not, on standard error
kubesec scan --debug app.yaml
```

- **`"valid": false` and a message that starts `failed downloading schema at`** (run).
  - The runner cannot reach the schema host.
  - Use `--schema-location` with a local directory.
- **`"valid": false` and `additional properties '<field>' not allowed`** (run).
  - Strict validation found a field the schema lacks. `readOnlyRootFileSystem`, with a capital S, produced it.
  - The message names the schema URL and the field's path.
- **`could not find schema for <Kind>`** (run).
  - The kind is a custom resource (a cert-manager `Certificate` produced it), or the schema directory lacks its file.
  - No flag skips a kind. Scan workloads in a file of their own.
- **Exit code 2, and every workload says `Passed`** (run).
  - One report has a score of 0, and the first command above shows which.
- **A document is missing from the report** (run).
  - The splitter cuts only on a line that is exactly `---`. The hardened Deployment, then `--- # debug pod`, then a privileged pod produced one report, a score of 15 and exit code 0.
  - A trailing space after `---` did the same. So did CRLF line endings, which `detectLineBreak` accepts only on Windows.
  - The uncut chunk goes to `yaml.YAMLToJSON`, which decodes the first YAML document and stops. The rest is dropped without an error.
  - A second file argument is ignored: `kubesec scan a.yaml b.yaml` reports `a.yaml` only.
  - Count the documents, as the gate does.
- **`/healthz` returns an empty reply in HTTP mode** (run).
  - The handler panics in `(*httpError).Msg` on each request, and `/scan` keeps answering.
  - Probe `/metrics` instead.

## Where each reader goes next

The next step depends on what the score is used for.

- **Platform teams.** Pin `--kubernetes-version`, keep the schemas local and gate on the JSON with a document count. Add checks that can be configured one by one: [Inside KubeLinter](/blog/inside-kubelinter/#in-production).
- **CKS candidates.** Practice the loop: scan, read `critical` and `advise`, edit, scan again. Then learn the other tool in the same curriculum line: [Inside KubeLinter](/blog/inside-kubelinter/).
- **Application teams.** Fix what is in `critical`, then set the `advise` fields the workload can run with. Read what the cluster can refuse at admission: [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).

The names in this post were checked against Kubesec `v2.15.0`, kubeconform `v0.8.0`, `sigs.k8s.io/yaml` `v1.6.0`, Kubernetes `v1.37.4`, containerd `v2.4.4`, `kubectl-kubesec` `v1.1.0`, `kubesec-webhook` `v0.1.1`, the `v1.37.4` schemas of `yannh/kubernetes-json-schema`, the CKS curriculum v1.37 and the Linux Foundation pages on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `kubesec` `v2.15.0` release binary was run in a Linux container: 39 `scan` commands on test manifests, the gate script and two earlier versions of it, and `print-rules` in both formats. Its HTTP server got eight requests on the loopback address. If Kubesec behaves differently from what is described, I'd like to hear about it in an issue on `controlplaneio/kubesec`.
