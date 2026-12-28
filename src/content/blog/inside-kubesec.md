---
title: "Inside Kubesec"
description: "How Kubesec turns one Kubernetes manifest into a score: the 30 rules and their points, schema validation with kubeconform, the JSON report, what decides the exit code, six ways to run it, a CI gate, and the documents a scan can miss."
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

Everything below was read from Kubesec `v2.15.0` and kubeconform `v0.8.0`, and the release binary was run for this post.

## Where the CKS puts it

The curriculum v1.37 puts static analysis in Supply Chain Security, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)". The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for Kubesec. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) list the command-line tools installed on every host: `kubectl`, `yq`, `curl`, `wget` and `man`. That list does not name Kubesec. The binary carries its own reference: `kubesec scan --help` and `kubesec print-rules`. The curriculum names no score to reach.

## One resource, thirty rules

`kubesec scan` takes a file, or `-` for standard input, and does three things.

![Where Kubesec sits. Rendered YAML or JSON reaches kubesec v2.15.0 as a file (only the first argument is read), on standard input, or as an HTTP body on POST /scan. kubesec splits it into documents, validates each with kubeconform v0.8.0 in strict mode against a JSON schema for the kind, and evaluates 30 rules. The schema is downloaded for each document from yannh/kubernetes-json-schema on GitHub or read from --schema-location. The outputs are a JSON report with one object per document found and an exit code of 0, 1 or 2. Kubesec runs on a laptop or in a CI job, before kubectl apply, and never contacts the cluster.](./images/kubesec-where-it-sits.svg)

*One manifest in, one report and one exit code out.*

1. **Split.** Input that parses as JSON is one document. Anything else is cut where a line is exactly `---` ([`ruleset.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/pkg/ruler/ruleset.go#L324)).
2. **Validate.** [kubeconform](https://github.com/yannh/kubeconform/blob/v0.8.0/pkg/validator/validator.go#L76) checks each document with `Strict: true`, so a field the schema does not know is an error. With no flag it downloads the `master` schemas of `yannh/kubernetes-json-schema` from `raw.githubusercontent.com`. A document that fails gets `"valid": false` and no rule runs on it.
3. **Evaluate.** Every rule that lists the document's `kind` runs. The score is the sum of the points of those that matched.

The rules are a Go slice in `pkg/ruler/ruleset.go`. No flag or file adds one. This is one of them:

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

`Predicate` is the Go function that does the check. `Selector` and `Reason` are text for the reader: nothing evaluates the selector. The sign of `Points` decides where the rule lands in the report:

- **Positive points, 17 rules.** A match goes to `passed` and adds the points. No match goes to `advise` and adds nothing.
- **Negative points, 13 rules.** A match goes to `critical` and subtracts the points. No match appears nowhere, so `allowPrivilegeEscalation: false` earns nothing.

`critical` is not a severity: `SeccompUnconfined` costs one point and lands there too.

![Bar chart of the 30 rules of kubesec v2.15.0 by points. Seventeen rules add points when they match, 21 points in all: two worth 3 (ApparmorAny, ServiceAccountName) and fifteen worth 1. Thirteen rules take points away when they match, minus 152 in all: two at minus 1, one each at minus 3, minus 5 and minus 7, five at minus 9 (DockerSock, HostIPC, HostNetwork, HostPID, ProcMount) and three at minus 30 (BindingsToSystemAnonymous, CapSysAdmin, Privileged). Each bar is labelled with its rule IDs.](./images/kubesec-rules-by-points.svg)

*Counted for this post from the output of `kubesec print-rules` at `v2.15.0`.*

A rule matches once, and one container is enough: a second container with no `securityContext`, added to the hardened Deployment below for this post, left the score at 15.

The `Kinds` lists decide what Kubesec scores:

- **`Pod`, `Deployment`, `DaemonSet`:** 27 rules, and a highest score of 19.
- **`StatefulSet`:** 29 rules, two of them for `volumeClaimTemplates`, and a highest score of 21.
- **`ReplicaSet`, `Job`, `CronJob`:** one rule, `SecretsAsEnvironmentVariables`. A Job with a privileged container, run for this post, got `Passed with a score of 0 points`.
- **`RoleBinding`, `ClusterRoleBinding`:** one rule, `BindingsToSystemAnonymous`.
- **Every other kind:** no rule, and the message `This resource kind is not supported by kubesec`.

## A report, key by key

The first manifest is a Deployment named `http-echo` with one container and an image. Run for this post, with fourteen of the fifteen `advise` entries cut. The script that ran the command printed the last line:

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

- **`object`** is `<kind>/<name>.<namespace>`. A manifest with no namespace gets `default`.
- **`valid`** is the result of schema validation. `false` means no rule ran.
- **`fileName`** is the argument as given, `STDIN` for standard input, or `API` in HTTP mode.
- **`message`** is the validator's error, the unsupported-kind sentence, or `Passed` or `Failed` with the `score`.
- **`score`** is the sum, and **`scoring`** holds `critical`, `passed` and `advise`. Each entry has the rule's `id`, `selector`, `reason` and `points`. An empty list is left out.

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

The scan now reports `Passed with a score of 15 points` and exits 0: twelve rules worth 1 and `ServiceAccountName` worth 3. `drop: ["ALL"]` satisfies both `CapDropAny` and `CapDropAll`. `ApparmorAny` (3) and `HostUsers` (1) stay in `advise`: whether a node can load an AppArmor profile or run a pod in a user namespace is a fact about the cluster.

## What decides the exit code

The message and the exit code use different thresholds. The message says `Passed` at a score of 0 or more. `kubesec scan` exits 0 only when every report has a score above 0, and exits 2 when one has 0 or less ([`scan.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/cmd/scan.go#L144-L150)). `--exit-code` changes the 2. Exit code 1 means there is no report: a missing file, an empty file and an unknown ID in `--rules` all end there.

![How kubesec scores one document and picks the exit code. If no schema is found or the document is invalid against it, the report has valid false and score 0. If no rule lists the kind, the report has valid true, score 0 and the unsupported-kind message. Otherwise the score is the sum of the points of the rules that matched: below 0 the message says Failed, at 0 or more it says Passed. After the last document, kubesec scan exits 0 if every score is above 0, 2 if any score is 0 or below, and 1 if there is no report.](./images/kubesec-report-decision.svg)

*Three checks per document, then one exit code for the whole input.*

Four results follow, each run for this post:

- **A rendered chart fails.** A ServiceAccount, a Service and the hardened Deployment in one file exit 2: the two unsupported kinds score 0.
- **Five kinds always fail.** A kind with one rule, a negative one, never scores above 0. The Job above exited 2.
- **Negative rules alone always fail.** `--rules Privileged,CapSysAdmin,HostNetwork` on the hardened Deployment scores 0 and exits 2.
- **HTTP mode answers 200 for any score.** A pod at -37 did.

## Six ways to run it

The [README](https://github.com/controlplaneio/kubesec/blob/v2.15.0/README.md) documents six ways to run Kubesec. The first three are in this repository.

- **The command.** `kubesec scan` writes `json`, `table` or `template` output (`--format`). The repository ships `templates/sarif.tpl` for SARIF.
- **The HTTP server.** `kubesec http 8080` accepts a manifest on `POST /scan`, takes `?rule=<ID>` to filter and serves Prometheus metrics on `/metrics`.
- **The container image.** `docker.io/kubesec/kubesec:v2`. Its [`Dockerfile`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/Dockerfile) starts `kubesec http 8080` by default and sets `SCHEMA_LOCATION=/schemas`, a directory with schemas for four kinds: Pod, DaemonSet, Deployment and StatefulSet.
- **The hosted service.** `https://v2.kubesec.io/scan` is ControlPlane's hosted API. The README says "Do not submit sensitive YAML to this public service." Nothing was sent there for this post.
- **The `kubectl` plugin.** [`controlplaneio/kubectl-kubesec`](https://github.com/controlplaneio/kubectl-kubesec/blob/v1.1.0/README.md) is a separate repository. Its README says "By default the plugin will send scan requests to the hosted version", and `--url` points it at another server.
- **The admission webhook.** [`controlplaneio/kubesec-webhook`](https://github.com/controlplaneio/kubesec-webhook/blob/v0.1.1/README.md) is a separate repository whose newest tag is `v0.1.1`. It rejects workloads below `-min-score` in namespaces labelled `kubesec-validation=enabled`. How the API server calls a webhook is in [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).

## How to read a score

A score adds up 30 fixed checks on one file. It does not rank workloads by risk.

A passing score can hide what the rules do not look for. The pod from the first paragraph mounts `hostPath: /`, sets `runAsUser: 0` and adds `NET_ADMIN`, `SYS_PTRACE` and `SYS_MODULE`. No rule covers any of that, and `ServiceAccountName` gives it 3 points.

A low score can describe a workload the cluster already protects. On a node with `seccompDefault` on, a container that sets no profile and is not privileged gets `RuntimeDefault` ([What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets)). Kubesec reads the file and leaves `SeccompAny` in `advise`.

Read `critical` first and treat `advise` as a list of fields to consider. Compare a manifest with its own earlier score. [KubeLinter](/blog/inside-kubelinter/) takes the other approach: a set of checks that each pass or fail, with no score.

## In production

In production Kubesec is a step in a CI job, and three things matter: the binary, the schemas and what the gate tests.

**Install.** The release has archives for Linux and macOS and a `kubesec_checksums.txt`. The archive used for this post matched it.

**Configuration.** Pin the schema. `--kubernetes-version 1.37.4` (no `v`) replaces `master`, and `--schema-location` takes a directory or a URL laid out like the upstream repository. `K8S_SCHEMA_VER` and `SCHEMA_LOCATION` are the same settings as environment variables. Run for this post with the download blocked, `--kubernetes-version 1.37.4 --schema-location schemas` read the schema from disk and reported 15.

Kubesec has no threshold flag, so a gate reads the JSON. This one ran for this post against six files:

```bash
manifest=$1 min=$2
kubesec scan --exit-code 0 "$manifest" > report.json || exit 1

# Every document in the file has a report.
docs=$(grep -c '^kind:' "$manifest")
[ "$docs" -eq "$(jq length report.json)" ] || exit 1

# Nothing invalid, nothing critical, workloads at the minimum.
jq -e --argjson min "$min" '
  all(.[]; .valid)
  and all(.[]; (.scoring.critical // []) == [])
  and all(.[] | select(.object | test("^(Pod|Deployment|StatefulSet|DaemonSet)/"));
          .score >= $min)
' report.json > /dev/null
```

**What it costs.** By default each document costs one schema download, with no cache: [`schema.go`](https://github.com/controlplaneio/kubesec/blob/v2.15.0/pkg/ruler/schema.go#L37) builds a new validator per document. The Deployment schema on `master` was 756,246 bytes on 2026-12-28. `master` is not a release, so a scan validates against whatever it holds that day.

**What it cannot do.** Kubesec scores one resource at a time: it does not follow a ServiceAccount to its RBAC or a pod to a NetworkPolicy. It reads rendered YAML and does not render Helm or Kustomize. It knows nothing of the cluster's admission policy or node defaults. Its rules cannot be extended, or switched off for one resource. The privileged Job from earlier passes the gate above.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post. Kubesec needs no cluster: each was reproduced with the release binary in a container.

```bash
# One line per object the scan found: validity, score, message
kubesec scan --exit-code 0 app.yaml |
  jq -r '.[] | [.object, .valid, .score, .message] | @tsv'

# Which rules matched and which did not, on standard error
kubesec scan --debug app.yaml
```

- **`"valid": false` and a message that starts `failed downloading schema at`.**
  - The runner cannot reach the schema host.
  - Use `--schema-location` with a local directory.
- **`"valid": false` and `additional properties '<field>' not allowed`.**
  - Strict validation found a field the schema lacks. `readOnlyRootFileSystem`, with a capital S, produced it.
  - The message names the schema URL and the path to the field.
- **`could not find schema for <Kind>`.**
  - The kind is a custom resource (a cert-manager `Certificate` produced it), or the schema directory lacks its file.
  - No flag skips a kind. Filter the input before the scan.
- **Exit code 2, and every workload says `Passed`.**
  - One report has a score of 0: an unsupported kind, a `kind: List` or a kind with one rule.
- **A document is missing from the report.**
  - The splitter cuts only on a line that is exactly `---`. The hardened Deployment, then `--- # debug pod`, then a privileged pod produced one report, a score of 15 and exit code 0. A trailing space after `---` did the same, and so did CRLF line endings on Linux.
  - A second file argument is ignored: `kubesec scan a.yaml b.yaml` reports `a.yaml` only.
  - The gate above counts documents for this reason.
- **`/healthz` returns an empty reply in HTTP mode.**
  - The handler panics in `(*httpError).Msg` on each request, while `/scan` on the same server keeps answering.
  - Probe `/metrics` instead.

## Where each reader goes next

The next step depends on what the score is used for.

- **Platform teams.** Pin `--kubernetes-version`, keep the schemas local and gate on the JSON with a document count. Add checks that can be configured one by one: [Inside KubeLinter](/blog/inside-kubelinter/#in-production).
- **CKS candidates.** Practise the loop: scan, read `critical` and `advise`, edit, scan again. Then learn the other tool in the same curriculum line: [Inside KubeLinter](/blog/inside-kubelinter/).
- **Application teams.** Fix what is in `critical`, then set the `advise` fields the workload can run with. Read what the cluster can refuse at admission: [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).

The names in this post were checked against Kubesec `v2.15.0`, kubeconform `v0.8.0`, `kubectl-kubesec` `v1.1.0`, `kubesec-webhook` `v0.1.1`, the `v1.37.4` schemas of `yannh/kubernetes-json-schema`, the CKS curriculum v1.37 and the Linux Foundation pages on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `kubesec` `v2.15.0` release binary was run in a Linux container: 29 `scan` commands on test manifests, a gate script on six files, `print-rules`, and the HTTP server on the loopback address for eight requests. If Kubesec behaves differently from what is described, I'd like to hear about it in an issue on `controlplaneio/kubesec`.
