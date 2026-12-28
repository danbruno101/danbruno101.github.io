---
title: "Inside KubeLinter"
description: "How KubeLinter turns YAML files, Helm charts and Kustomize directories into findings: loading, the 63 built-in checks and the 31 on by default, one run read line by line, configuration, custom checks, ignore annotations, output formats, and the three ways a run exits 0."
pubDate: 2026-12-28T09:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 11
---

A CI job runs `kube-linter lint` on a Deployment and its Service, and fails with exit code 1. The end of its log, run for this post and wrapped with `fold`:

```text
<standard input>: (object: shop/web /v1, Kind=Service) no pods found matching service 
labels (map[app:webapp]) (check: dangling-service, remediation: Confirm that your 
service's selector correctly matches the labels on one of your deployments.)

Error: found 7 lint errors
```

The opposite failure makes no noise. The same command on a Helm chart whose template does not render prints one line and exits 0. The chart in this run has a privileged container:

```text
Warning: no valid objects found.
```

KubeLinter is a command-line tool that reads Kubernetes manifests from files and runs a set of checks on every object. It contacts no cluster: a finding is a block of text and a non-zero exit code.

KubeLinter is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam, in the same line as Kubesec. [The overview](/blog/kubernetes-security-tools-and-the-cks/) places both among the sixteen tools of this series. [Kubesec](/blog/inside-kubesec/) turns a manifest into a score. KubeLinter fails on any finding. This post follows a manifest from the file to the exit code, for three readers:

- **Platform teams** who put it in CI and have to decide which checks run and what a passing job proves.
- **CKS candidates** who have to run it on a manifest, read each finding and change the field it names.
- **Application teams** whose pull request it fails and who need to know what a finding asks for.

Everything below was read from KubeLinter `v0.8.3` and run with its release binary; the full list of sources is at the end.

## Where the CKS puts it

The curriculum v1.37 lists static analysis under Supply Chain Security, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)". The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for KubeLinter's documentation, and the [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) name no KubeLinter release. The binary documents itself: `kube-linter checks list` prints every built-in check with its remediation, and `kube-linter templates list` prints every template with its parameters. The curriculum names no check and no configuration format. The "container images" half of the line is outside KubeLinter, which reads the image reference in a manifest and never opens an image.

## From files to objects

`kube-linter lint` takes one or more paths, or `-` for standard input, and turns them into objects before any check runs.

![Where KubeLinter sits. Input: YAML files or a directory of them, a Helm chart rendered with its values.yaml, a Kustomize directory, or standard input. The kube-linter 0.8.3 binary loads and renders the input into lint contexts, decodes each document (typed if the scheme has the kind, unstructured if not) and runs the enabled checks, 31 of the 63 built-ins by default plus custom checks. Output: a report in plain, json or sarif, and exit code 0 or 1. The configuration is read first. It runs on a laptop, in a pre-commit hook or in CI, before kubectl apply, and never contacts the cluster.](./images/kubelinter-where-it-sits.svg)

*KubeLinter works on files. Nothing in it talks to a cluster.*

The loading rules are in [`create_contexts.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/lintcontext/create_contexts.go) and [`parse_yaml.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/lintcontext/parse_yaml.go):

- **A file** is read when it is named on the command line, or when it is under a named directory and ends in `.yaml` or `.yml`. A file over 10 MiB is skipped without a message.
- **A Helm chart** is a directory with a `Chart.yaml`, or a `.tgz` file. KubeLinter renders it with the Helm `v3.20.0` library, the chart's own `values.yaml`, the release name `test-release` and the namespace `default`. No flag passes other values.
- **A Kustomize directory** holds a `kustomization.yaml` or `kustomization.yml` and is rendered too.

Each directory of plain files, each chart, each Kustomize directory and standard input is one lint context. A check that compares objects, such as `dangling-service`, sees only its own context.

The decoder has the types of client-go's scheme, built here from `k8s.io/api` `v0.35.2`, plus types from OpenShift, the Prometheus Operator and KEDA. Three cases follow:

- **A kind the scheme has** becomes a typed object. A field the type does not have is dropped without a message.
- **Any other kind**, such as a custom resource, becomes an unstructured object. It loads, and the checks for typed workloads do not match it.
- **A known kind with a field of the wrong type** is not loaded.

## Templates and checks

A template is Go code: a function over one object, with a list of parameters and the object kinds it supports. A check is data: a name, a template, values for the parameters, a scope of object kinds and a remediation text. The built-in checks are YAML files compiled into the binary ([`pkg/builtinchecks/yamls`](https://github.com/stackrox/kube-linter/tree/v0.8.3/pkg/builtinchecks/yamls)), and a custom check is the same type, `config.Check`.

`kube-linter templates list` prints 65 templates. `kube-linter checks list` prints 63 checks, and 31 of them say `Enabled by default: true`. That list is [`default_checks.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/internal/defaultchecks/default_checks.go).

![Stacked bars of the 63 built-in checks of KubeLinter 0.8.3 by the object they look at, split into on by default and off by default. Workloads with a pod template: 25 on, 17 off. Service, Ingress, NetworkPolicy and ServiceMonitor: 2 on, 6 off. PodDisruptionBudget and HorizontalPodAutoscaler: 3 on, 2 off. Role, ClusterRole and their bindings: 0 on, 4 off. Any object: 1 on, 2 off. SecurityContextConstraints: 0 on, 1 off. In all, 31 on and 32 off.](./images/kubelinter-checks-by-scope.svg)

*Counted for this post from the output of `kube-linter checks list`.*

Four templates have no built-in check and exist for custom ones, `cel-expression` among them. Ten templates have a required parameter.

A scope names object kinds from KubeLinter's own list of 26 ([`pkg/objectkinds`](https://github.com/stackrox/kube-linter/tree/v0.8.3/pkg/objectkinds)), not API kinds. `DeploymentLike` covers nine kinds with a pod template, among them `Deployment`, `Pod` and `CronJob`.

The default set is narrower than its size suggests:

- **Every RBAC check is off**: `access-to-secrets`, `access-to-create-pods`, `cluster-admin-role-binding` and `wildcard-in-rules`.
- **`non-isolated-pod`, `default-service-account`, `no-liveness-probe` and `no-readiness-probe` are off.**
- **Two default checks pass a container with no `securityContext`.**
  - `privilege-escalation-container` reports only an explicit `allowPrivilegeEscalation: true`, `privileged: true` or an added `SYS_ADMIN`. The [Kubernetes documentation](https://v1-37.docs.kubernetes.io/docs/tasks/configure-pod-container/security-context/) says an unset `allowPrivilegeEscalation` "will default to true".
  - `drop-net-raw-capability` reads `capabilities` only where a container sets it, so a container that drops nothing passes.

A manifest can pass the 31 defaults and have its pods refused by a namespace that enforces the Restricted [Pod Security Standard](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/), which requires `allowPrivilegeEscalation: false` and a `drop` list with `ALL`.

## One run, read line by line

This file is the input of the run that opens the post.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
      - name: web
        image: registry.example.com/shop/web
        ports:
        - containerPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  selector:
    app: webapp
  ports:
  - port: 80
    targetPort: 8080
```

Run for this post as `kube-linter lint - < before/web.yaml`, with no configuration file. The first of seven findings, wrapped with `fold`:

```text
KubeLinter 0.8.3

<standard input>: (object: shop/web apps/v1, Kind=Deployment) The container "web" is 
using an invalid container image, "registry.example.com/shop/web". Please use images 
that are not blocked by the `BlockList` criteria : [".*:(latest)$" "^[^:]*$" 
"(.*/[^:]+)$"] (check: latest-tag, remediation: Use a container image with a specific 
tag other than latest.)
...
```

A finding has four parts, set by the template string in [`command.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/command/lint/command.go):

- **The file.** `<standard input>` here. A path argument is printed as an absolute path.
- **The object.** Namespace and name, then the API version and kind.
- **The message.** Text from the template's code, with no line number: its type, `Diagnostic`, has one field, `Message`.
- **The check and its remediation.** `--exclude` and an ignore annotation take the name. The remediation is fixed text from the check.

The seven checks, and the change each one asks for:

- **`latest-tag`**: an image tag other than `latest`.
- **`no-anti-affinity`**: a `podAntiAffinity` term on `kubernetes.io/hostname`.
- **`no-read-only-root-fs`**: `readOnlyRootFilesystem: true`.
- **`run-as-non-root`**: `runAsNonRoot: true`, or a `runAsUser` above 0.
- **`unset-cpu-requirements`**: a CPU request. The default check asks for no CPU limit.
- **`unset-memory-requirements`**: a memory limit.
- **`dangling-service`**: a selector that matches a pod template in the same context and namespace.

The pod template after those changes:

```yaml
    spec:
      affinity:
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
          - weight: 100
            podAffinityTerm:
              topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels:
                  app: web
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
      containers:
      - name: web
        image: registry.example.com/shop/web:1.4.2
        ports:
        - containerPort: 8080
        resources:
          requests:
            cpu: 100m
            memory: 128Mi
          limits:
            memory: 128Mi
        securityContext:
          readOnlyRootFilesystem: true
```

With the selector changed to `app: web`, the same command exits 0:

```text
KubeLinter 0.8.3

No lint errors found!
```

Clean means clean for 31 checks. With `--add-all-built-in` the fixed file has 16 findings, six of them from `sorted-keys`.

## Choosing the checks

KubeLinter reads the file given to `--config`. Without the flag it looks in the working directory for `.kube-linter.yaml`, then `.kube-linter.yml`. The file has two keys, `checks` and `customChecks`:

```yaml
checks:
  addAllBuiltIn: true
  exclude:
  - sorted-keys
  - required-annotation-email
  - required-label-owner
customChecks:
- name: required-label-team
  template: required-label
  params:
    key: team
  scope:
    objectKinds:
    - DeploymentLike
  remediation: Set the label team to the name of the owning team.
```

`GetEnabledChecksAndValidate` in [`config_resolver.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/configresolver/config_resolver.go) builds the set in a fixed order:

1. The 31 defaults, unless `doNotAutoAddDefaults` is `true`.
2. All 63 built-in checks, if `addAllBuiltIn` is `true`.
3. Every entry of `customChecks`.
4. The names in `include`.
5. Minus the names in `exclude`, which wins over everything above.

Each key under `checks` has a flag, such as `--exclude`. Run for this post on the fixed manifest, this file gives nine findings. One is `required-label-team`, with the message `no label matching "team=<any>" found`.

A string parameter is a regular expression, and a leading `!` negates it, unless the template marks the parameter otherwise.

The `cel-expression` template can check a kind KubeLinter has no type for. Its parameter `check` is a CEL expression over `object` and `objects` (every object of the context). An empty string passes, and any other text becomes the message.

```yaml
customChecks:
- name: rollout-not-privileged
  template: cel-expression
  params:
    check: >-
      object.kind == "Rollout" &&
      object.spec.template.spec.containers.exists(c,
        has(c.securityContext) && has(c.securityContext.privileged)
        && c.securityContext.privileged)
      ? "a container is privileged" : ""
```

Run for this post on a `Rollout` custom resource with a privileged container, the default checks print `No lint errors found!` and this check reports it.

One annotation turns a check off for one object:

```yaml
metadata:
  annotations:
    ignore-check.kube-linter.io/no-read-only-root-fs: "writes a cache under /var"
```

- **Where.** On the object's own `metadata.annotations`, not on the pod template.
- **The value** is not read. The [documentation](https://github.com/stackrox/kube-linter/blob/v0.8.3/docs/configuring-kubelinter.md) asks for an explanation there.
- **`kube-linter.io/ignore-all`** skips every check for the object.
- **No trace.** [`run.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/run/run.go) moves to the next check, and no output format lists what was skipped.

## Output and the exit code

`--format` takes `plain` (the default), `json` or `sarif`, and `--output` names a file. Both flags repeat and pair up by position.

- **`plain`** prints a version line and the findings on standard output, and the `Error:` line on standard error.
- **`json`** has `Checks` (every enabled check with its parameters), `Reports` (one entry per finding) and `Summary`, where `ChecksStatus` is `Passed` or `Failed`.
- **`sarif`** is SARIF `2.1.0`. Every result has `startLine: 1`, because a finding has no line number.

`main.go` turns any error into `Error: <text>` and exit code 1. Findings are one such error. An unknown check name, an unreadable configuration file and a missing path are others. Exit code 0 has three causes.

![The five steps of kube-linter lint and how each can end. Step 1 builds the set of checks: an unknown check, template or parameter is an Error and exit 1, and an empty set is Warning: no checks enabled, exit 0. Step 2 loads the paths and drops a chart that fails to render or a document that fails to decode. Step 3: with no valid object the run ends in Warning: no valid objects found, exit 0, or exit 1 with --fail-if-no-objects-found. Step 4 runs each enabled check on each object, unless its scope or an annotation excludes the object. Step 5: any finding is Error: found N lint errors, exit 1, and none is No lint errors found!, exit 0. Three of the five endings pass the job.](./images/kubelinter-run-to-exit-code.svg)

*One run, from the set of checks to the exit code.*

## In production

KubeLinter is one static binary and a configuration file. The work is deciding what a passing job means.

**Install.** The [release](https://github.com/stackrox/kube-linter/releases/tag/v0.8.3) has binaries for Linux, macOS and Windows and the image `stackrox/kube-linter`. It has no checksum file: `.goreleaser.yaml` sets `checksum: disable: true`. Each binary has a [cosign](/blog/inside-cosign/) bundle. For this post, `cosign verify-blob` accepted the Linux binary with the repository's `kubelinter-cosign.pub`.

**Pre-commit.** [`.pre-commit-hooks.yaml`](https://github.com/stackrox/kube-linter/blob/v0.8.3/.pre-commit-hooks.yaml) defines three hooks. At `v0.8.3` one of them, `kube-linter-docker`, runs the image `stackrox/kube-linter:v0.6.4`. [pre-commit](https://pre-commit.com/) passes file names to a hook by default. A chart template named as a file is parsed as plain YAML and dropped, and a Service committed without its Deployment gets `dangling-service`.

**CI.** Lint directories and charts, not changed files, and add `--fail-if-no-objects-found`. A chart that needs other values has to be rendered first and piped in ([`helm template`](https://helm.sh/docs/helm/helm_template/)):

```bash
helm template web ./chart -f values-prod.yaml | kube-linter lint -
```

**The configuration that matters.** KubeLinter ignores a key it does not know: `excludes` for `exclude` loads without a message. Validate the file against [`kube-lint-config.json`](https://github.com/stackrox/kube-linter/blob/v0.8.3/schemas/kube-lint-config.json).

**What it costs.** Triage. A finding has no severity, so each one fails the job until someone fixes the manifest, excludes the check or annotates the object.

**What it cannot do.** It reads files. It does not see what admission changes, what runs in the cluster or what is inside an image. It stops nothing at the API server: a manifest applied around CI is never checked. The same rule can be enforced at admission with [OPA Gatekeeper](/blog/inside-opa-gatekeeper/).

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Every load error that a normal run hides
kube-linter lint -v <path>

# The checks this run enables
kube-linter lint --format json <path> | jq -r '.Checks[].name'
```

- **The job passes with `Warning: no valid objects found.`**
  - A chart failed to render. The whole chart is dropped as one invalid object.
  - A chart rendered to invalid YAML. KubeLinter renders in Helm's lint mode, where `required` and `fail` return an empty string and no error ([`engine.go`](https://github.com/helm/helm/blob/v3.20.0/pkg/engine/engine.go)).
  - A field has the wrong type, or no file ends in `.yaml` or `.yml`.
- **The job passes with `No lint errors found!` and a chart was skipped.** One valid object anywhere in the run hides the warning.
  - `--fail-on-invalid-resource` turns a load error into a `failed-to-load-object` finding. `v0.8.3` marks the flag deprecated.
  - The `schema-validation` check it names instead only sees objects that loaded.
- **A custom resource passes every check.** It is unstructured and outside `DeploymentLike`. Write a `cel-expression` check.
- **`check "<name>" not found`.** A name in `include` is not a check. A wrong name in `exclude` is accepted without a message.
- **`required param key not found`.** A custom check leaves out a parameter its template requires.
- **`dangling-service` on a Service that has a Deployment.** The two files are in different directories, so in different contexts.
- **A misspelled field is not a finding.** The decoder dropped it. The `schema-validation` check, off by default, reports it. It fetches schemas over the network.

## Where each reader goes next

The next step depends on what the finding is for.

- **Platform teams.** Run it on whole directories with `--fail-if-no-objects-found`, and review the `exclude` list and the ignore annotations. Then enforce the rules that must hold at the API server: [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).
- **CKS candidates.** Practise the loop on one manifest: run, read the check name, change the field, run again. Then do the same with the other tool the curriculum line names: [Inside Kubesec](/blog/inside-kubesec/).
- **Application teams.** Look the check up with `kube-linter checks list`, fix the field, and annotate only with a reason. Lint the Dockerfile behind the image tag as well: [Inside Hadolint](/blog/inside-hadolint/).

The names in this post were checked against KubeLinter `v0.8.3`, `engine.go` of Helm `v3.20.0`, the Kubernetes v1.37 documentation, the CKS curriculum v1.37 and the Linux Foundation's candidate pages on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `kube-linter` `0.8.3` release binary was run in a Linux container on files written for this post. It listed its checks and templates, linted the manifests, charts and configuration files described here, and validated both versions of the manifest against the Kubernetes `v1.37.4` schema. cosign `v3.1.7` verified the binary. If KubeLinter behaves differently from what is described, I'd like to hear about it in the KubeLinter Slack workspace linked from the project's [README](https://github.com/stackrox/kube-linter/blob/v0.8.3/README.md#community), or in an issue on `stackrox/kube-linter`.
