---
title: "Inside KubeLinter"
description: "How KubeLinter turns YAML files, Helm charts and Kustomize directories into findings: loading, the 63 built-in checks and the 31 on by default, one run read line by line, configuration, custom checks, ignore annotations, output formats, and the three ways a run exits 0."
pubDate: 2026-12-10
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 11
---

A Helm chart asks for a privileged container. A CI job runs `kube-linter lint` on the chart and passes, with exit code 0. The whole log is one line:

```text
Warning: no valid objects found.
```

The chart's template does not render, so there was nothing to check, and by default that is a pass. Given a Deployment and a Service that it can read, the same command reports seven findings and exits 1. The end of that log:

```text
<standard input>: (object: shop/web /v1, Kind=Service) no pods found matching service 
labels (map[app:webapp]) (check: dangling-service, remediation: Confirm that your 
service's selector correctly matches the labels on one of your deployments.)

Error: found 7 lint errors
```

Both runs were made for this post, and the second log is wrapped with `fold`.

KubeLinter is a command-line tool that reads Kubernetes manifests from files and runs a set of checks on every object. It contacts no cluster: a finding is a block of text and a non-zero exit code.

The Certified Kubernetes Security Specialist (CKS) curriculum names KubeLinter in the same line as Kubesec ([the overview](/blog/kubernetes-security-tools-and-the-cks/)). [Kubesec](/blog/inside-kubesec/) turns a manifest into a score. KubeLinter fails on any finding. This post follows a manifest from the file to the exit code, for three readers:

- **Platform teams** who put it in CI and have to decide which checks run and what a passing job proves.
- **CKS candidates** who have to run it on a manifest, read each finding and change the field it names.
- **Application teams** whose pull request it fails and who need to know what a finding asks for.

Everything below was read from KubeLinter `v0.8.3` and run with its release binary; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 lists static analysis under Supply Chain Security, 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)". The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for KubeLinter's documentation, and the tools that the [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) list as pre-installed do not include it. The binary documents itself:

```bash
# One check, with its remediation and parameters
kube-linter checks list | grep -A5 'Name: latest-tag'
```

The "container images" half of the line is outside KubeLinter, which reads the image reference in a manifest and never opens an image ([Trivy](/blog/inside-trivy/) does). [Hadolint](/blog/inside-hadolint/) lints the Dockerfile behind the image.

## From files to objects

`kube-linter lint` takes one or more paths, or `-` for standard input, and turns them into objects before any check runs.

![Where KubeLinter sits. YAML files, a Helm chart, a Kustomize directory or standard input go into the kube-linter 0.8.3 binary, which reads its configuration, loads and decodes the objects and runs the enabled checks. Out come a report and exit code 0 or 1. The cluster is never contacted.](./images/kubelinter-where-it-sits.svg)

*From paths to an exit code.*

The loading rules are in [`create_contexts.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/lintcontext/create_contexts.go) and [`parse_yaml.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/lintcontext/parse_yaml.go):

- **A file** is read when it is named on the command line, or when it is under a named directory and ends in `.yaml` or `.yml`. A file over 10 MiB is skipped without a message.
- **A Helm chart** is a directory with a `Chart.yaml`, or a `.tgz` file. It is rendered with the Helm `v3.20.0` library.
  - It uses the chart's own `values.yaml`, the release name `test-release` and the namespace `default`.
  - No flag passes other values or a cluster version. A template that reads `.Capabilities.KubeVersion.Version` gets Helm's default, `v1.20.0`.
- **A Kustomize directory** holds a `kustomization.yaml` or `kustomization.yml` and is rendered too. A base next to its overlay is also rendered on its own, so `latest-tag` fails on the base even when the overlay sets the tag.

Each directory of plain files, each chart, each Kustomize directory and standard input is one lint context. A check that compares objects, such as `dangling-service`, sees only its own context.

The decoder has the types of client-go's scheme, built here from `k8s.io/api` `v0.35.2`, plus types from OpenShift, the Prometheus Operator and KEDA:

- **A kind the scheme has** becomes a typed object. A field the type does not have is dropped without a message.
- **Any other kind**, such as a custom resource, becomes an unstructured object. It loads, and the checks for typed workloads do not match it.
- **A known kind with a field of the wrong type** is not loaded.

## Templates and checks

A template is Go code: a function over one object, with parameters and the object kinds it supports. A check is data: a name, a template, parameter values, a scope and a remediation text. The built-in checks are YAML files compiled into the binary ([`pkg/builtinchecks/yamls`](https://github.com/stackrox/kube-linter/tree/v0.8.3/pkg/builtinchecks/yamls)), and a custom check is the same type, `config.Check`.

The binary has 65 templates and 63 checks, and 31 checks say `Enabled by default: true`. That list is [`default_checks.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/internal/defaultchecks/default_checks.go).

![Stacked bars of the 63 built-in checks by the object they look at, on by default against off. Workloads with a pod template: 25 on, 17 off. Service, Ingress, NetworkPolicy and ServiceMonitor: 2 and 6. PodDisruptionBudget and HorizontalPodAutoscaler: 3 and 2. Role, ClusterRole and their bindings: 0 and 4. Any object: 1 and 2. SecurityContextConstraints: 0 and 1.](./images/kubelinter-checks-by-scope.svg)

*Counted from the output of `kube-linter checks list`.*

A custom check that leaves out a required parameter stops the run (`required param key not found`).

A scope names object kinds from KubeLinter's own list of 26 ([`pkg/objectkinds`](https://github.com/stackrox/kube-linter/tree/v0.8.3/pkg/objectkinds)), not API kinds. `DeploymentLike` covers nine kinds with a pod template, among them `Deployment`, `Pod` and `CronJob`.

The default set is narrower than its size suggests:

- **Every RBAC check is off**: `access-to-secrets`, `access-to-create-pods`, `cluster-admin-role-binding` and `wildcard-in-rules`.
- **`non-isolated-pod`, `default-service-account`, `no-liveness-probe` and `no-readiness-probe` are off.**
- **Two default checks pass a container with no `securityContext`.**
  - `privilege-escalation-container` reports only an explicit `allowPrivilegeEscalation: true`, `privileged: true` or an added `SYS_ADMIN`. The [Kubernetes documentation](https://v1-37.docs.kubernetes.io/docs/tasks/configure-pod-container/security-context/) says an unset `allowPrivilegeEscalation` "will default to true".
  - `drop-net-raw-capability` reads `capabilities` only where a container sets it, so a container with no `capabilities` field passes.
- **No built-in check reads `seccompProfile`.**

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

The command was `kube-linter lint - < before/web.yaml`, with no configuration file. The version line and the first of seven findings, wrapped with `fold`:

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
- **The message.** Text from the template's code. It has no line number: `Diagnostic` has one field, `Message`.
- **The check and its remediation.** The name is what `--exclude` and the ignore annotation take. The remediation is fixed text from the check.

What each of the seven checks asks for:

- **`latest-tag`**: an image tag other than `latest`, or a digest.
- **`no-anti-affinity`**: a `podAntiAffinity` term on `kubernetes.io/hostname` whose selector matches the pod's own labels. The check applies from two replicas.
- **`no-read-only-root-fs`**: `readOnlyRootFilesystem: true`.
- **`run-as-non-root`**: `runAsNonRoot: true`, or a `runAsUser` above 0. With `runAsNonRoot` alone, the kubelet refuses an image whose `USER` is a name ([Inside Hadolint](/blog/inside-hadolint/)).
- **`unset-cpu-requirements`**: a CPU request.
- **`unset-memory-requirements`**: a memory limit.
- **`dangling-service`**: a selector that matches a pod template in the same context and namespace.

The pod template, fixed:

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

With the selector changed to `app: web`, the same command prints `No lint errors found!` and exits 0.

Clean means clean for 31 checks. With `--add-all-built-in` the fixed file has 16 findings, six from `sorted-keys`. It also fails the Restricted level of the [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/). That level requires `allowPrivilegeEscalation: false`, a `drop` list with `ALL` and a [`seccompProfile`](/blog/inside-seccomp-on-kubernetes/#what-the-pod-security-standards-require). The fixed file sets none.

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

On the fixed manifest this file gives nine findings, among them `required-label-team` (`no label matching "team=<any>" found`).

Each key under `checks` has a flag, such as `--exclude`. A flag replaces the file's value for its key. With `--exclude sorted-keys`, the file above gives eleven findings: `required-annotation-email` and `required-label-owner` are back.

`ignorePaths` (`--ignore-paths`) takes globs of paths to skip, and a directory needs `/**` at its end (`docs/**`).

A built-in check cannot be redefined: a custom check with its name stops the run (`duplicate check name: latest-tag`). To change one, exclude it and add a custom check on its template under another name. `kube-linter checks list` prints the template and its parameters. `unset-cpu-requirements` has `requirementsType: request`, so it never asks for a CPU limit. This replacement does:

```yaml
checks:
  exclude:
  - unset-cpu-requirements
customChecks:
- name: unset-cpu-request-or-limit
  template: cpu-requirements
  params:
    requirementsType: any
    lowerBoundMillis: 0
    upperBoundMillis: 0
```

The bounds are the range to flag, and a missing value counts as 0. Without `upperBoundMillis` every container is flagged.

## Custom checks and exceptions

`kube-linter templates list` prints the parameters of each template. Without a `scope`, a custom check takes the kinds its template supports: `Any` for `required-label` and `cel-expression`.

In `required-label` and the eight other templates that use [`matcher.ForString`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/matcher/string.go), a string parameter is an unanchored regular expression, and a leading `!` negates it. `key: team` accepts a label named `platform-team`, and `key: ^team$` does not.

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

Two parts of it need a reason:

- **No scope.** A scope cannot name `Rollout` (`unknown object kind: Rollout`). The check runs on every object and filters on `object.kind`.
- **`has()` around optional fields.** An absent field is a finding too (`no such key: privileged`).

On a `Rollout` with a privileged container, the default checks print `No lint errors found!`. This check reports `CEL check expression returned:`, then the string. A syntax error in the expression does not stop the run. It becomes the finding `failed to compile CEL expression` on every object.

One annotation turns a check off for one object:

```yaml
metadata:
  annotations:
    ignore-check.kube-linter.io/no-read-only-root-fs: "writes a cache under /var"
```

- **Where.** On the object's own `metadata.annotations`, not on the pod template.
- **The value** is not read. The [documentation](https://github.com/stackrox/kube-linter/blob/v0.8.3/docs/configuring-kubelinter.md) asks for an explanation there.
- **`kube-linter.io/ignore-all`** skips every check for the object.
- **No trace.** No output format lists what [`run.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/pkg/run/run.go) skipped.

## Output and the exit code

`--format` takes `plain` (the default), `json` or `sarif`, and `--output` names a file. Both flags repeat and pair up by position.

- **`plain`** prints a version line and the findings on standard output, and the `Error:` line on standard error.
- **`json`** has `Checks` (every enabled check with its parameters), `Reports` (one entry per finding) and `Summary`, where `ChecksStatus` is `Passed` or `Failed`.
- **`sarif`** is SARIF `2.1.0`. Every result has `startLine: 1`.

`main()` in [`kube-linter.go`](https://github.com/stackrox/kube-linter/blob/v0.8.3/cmd/kube-linter/kube-linter.go) turns any error into `Error: <text>` on standard error and exit code 1. Findings are one such error, an unknown check name another. Exit code 0 has three causes:

- **No finding.** `No lint errors found!`
- **No check enabled.** `Warning: no checks enabled.`
- **No object loaded.** `Warning: no valid objects found.`, or exit code 1 with `--fail-if-no-objects-found`.

Neither warning leaves a report, not even an `--output` file.

![The five steps of kube-linter lint: build the set of checks, load the paths, test for one valid object, run each check on each object, count the findings. Two endings fail the job: a configuration error and found N lint errors. Three pass it: no checks enabled, no valid objects found (a failure with --fail-if-no-objects-found) and no lint errors found.](./images/kubelinter-run-to-exit-code.svg)

*From the set of checks to the exit code.*

## In production

KubeLinter is one static binary. The work is deciding what a pass means.

**Install.** The [release](https://github.com/stackrox/kube-linter/releases/tag/v0.8.3) has binaries for Linux, macOS and Windows and the image `stackrox/kube-linter`. It has no checksum file. Each binary has a [cosign](/blog/inside-cosign/) bundle, which `cosign verify-blob` checks with the repository's `kubelinter-cosign.pub`.

**Pre-commit.** [`.pre-commit-hooks.yaml`](https://github.com/stackrox/kube-linter/blob/v0.8.3/.pre-commit-hooks.yaml) defines three hooks. One of them, `kube-linter-docker`, runs the image `stackrox/kube-linter:v0.6.4`. [pre-commit](https://pre-commit.com/) passes file names to a hook by default. A chart template named as a file is parsed as plain YAML and dropped. A Service committed without its Deployment gets `dangling-service`.

**CI.** Lint directories and charts, not changed files. `--fail-if-no-objects-found` fires only when nothing loaded: one valid object hides a dropped chart. With `-v`, each dropped chart or document is a warning on standard error. This step fails on such a warning:

```bash
status=0
kube-linter lint -v --fail-if-no-objects-found deploy/ 2> load.log || status=1
cat load.log
if grep -q 'failed to load object' load.log; then status=1; fi
exit $status
```

Name the directory that holds the manifests, not `.`. Any YAML file with no `kind`, `.kube-linter.yaml` included, is a load error and fails this step. `ignorePaths` skips the ones among the manifests.

A chart that needs other values has to be rendered first and piped in ([`helm template`](https://helm.sh/docs/helm/helm_template/)):

```bash
helm template web ./chart -f values-prod.yaml |
  kube-linter lint --fail-if-no-objects-found -
```

**The configuration that matters.** An unknown key at the top level or under `checks` is ignored: `excludes` for `exclude` loads without a message. Only under a check's `params` is it an error. Validate the file against [`kube-lint-config.json`](https://github.com/stackrox/kube-linter/blob/v0.8.3/schemas/kube-lint-config.json).

**What it costs.** Triage. A finding has no severity, so each one fails the job until someone fixes the manifest, excludes the check or annotates the object.

**What it cannot do.** It does not see what admission changes, what runs in the cluster or what is inside an image. It stops nothing at the API server: a manifest applied around CI is never checked. The same rule can be enforced at admission with [OPA Gatekeeper](/blog/inside-opa-gatekeeper/).

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# Every load error that a normal run hides
kube-linter lint -v <path>

# The checks this run enables
kube-linter lint --format json <path> | jq -r '.Checks[].name'
```

- **The job passes with `Warning: no valid objects found.`** (run)
  - A chart failed to render or has no `values.yaml`, and was dropped whole.
  - A chart rendered to invalid YAML. KubeLinter renders in Helm's lint mode, where `required` and `fail` return an empty string and no error ([`engine.go`](https://github.com/helm/helm/blob/v3.20.0/pkg/engine/engine.go)).
  - A field has the wrong type.
  - No file in the directory ends in `.yaml` or `.yml`.
- **The job passes with `No lint errors found!` and a chart was skipped** (run)
  - One valid object hides the warning. The CI step above catches it.
  - `--fail-on-invalid-resource` turns a load error into a `failed-to-load-object` finding. `v0.8.3` marks the flag deprecated.
  - The `schema-validation` check it names instead only sees objects that loaded.
- **A custom resource passes the default checks** (run)
  - It loads as an unstructured object, outside `DeploymentLike`.
  - Write a [`cel-expression` check](#custom-checks-and-exceptions).
- **`check "<name>" not found`** (run)
  - A name in `include` is not a check. A wrong name in `exclude` is accepted without a message.
- **`dangling-service` on a Service that has a Deployment** (run)
  - The two files are in different directories, so in different contexts.
  - Put both in one directory.
- **A misspelled field is not a finding** (run)
  - The decoder dropped it.
  - The `schema-validation` check, off by default, reports it. It fetches `master` schemas from `raw.githubusercontent.com`, not the cluster's version.
  - A custom check on the `kubeconform` template can set `kubernetesVersion`.

## Where each reader goes next

The next step depends on what the finding is for.

- **Platform teams.** Run it on whole directories, fail on a load warning, and review the `exclude` list and the ignore annotations. Then enforce the rules that must hold at the API server: [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).
- **CKS candidates.** Practice the loop on one manifest: run, read the check name, change the field, run again. Then generate a software bill of materials (SBOM), from the same domain: [Inside bom](/blog/inside-bom/).
- **Application teams.** Look the check up with `kube-linter checks list`, fix the field, and annotate only with a reason. Then scan the image the manifest names: [Inside Trivy](/blog/inside-trivy/).

The names in this post were checked on 2026-12-28 against KubeLinter `v0.8.3` and the Helm `v3.20.0`, viper `v1.21.0` and kubeconform `v0.7.0` code it builds on. The other sources are the Kubernetes v1.37 documentation, the CKS curriculum v1.37 and the Linux Foundation's candidate pages. Nothing here was run on a Kubernetes cluster for this post. The `kube-linter` `0.8.3` release binary was run in a Linux container on files written for this post, and cosign `v3.1.7` verified it. If KubeLinter behaves differently from what is described, I'd like to hear about it in the KubeLinter Slack workspace linked from the project's [README](https://github.com/stackrox/kube-linter/blob/v0.8.3/README.md#community).
