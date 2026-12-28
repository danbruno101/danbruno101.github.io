---
title: "Inside OPA Gatekeeper"
description: "How OPA Gatekeeper decides on a write to the Kubernetes API: how the API server calls an admission webhook and what failurePolicy does, the three webhooks Gatekeeper registers, ConstraintTemplates and constraints, Rego, the CEL engine and the ValidatingAdmissionPolicy objects it generates, audit, mutation, gator, and what to check when a constraint does not fire."
pubDate: 2026-12-28T12:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 8
---

A pod starts with an image from a registry that the cluster's policy does not allow. The constraint exists, and its action is `deny`. For a few seconds no Gatekeeper pod answered, the webhook that carries the policy is registered with `failurePolicy: Ignore`, and `kube-apiserver` admitted the request. The user gets no error. The trace is on the API server: the counter `apiserver_admission_webhook_fail_open_count` and a log line, put together here from the API server's format strings and wrapped:

```text
Failed calling webhook, failing open validation.gatekeeper.sh: failed calling
webhook "validation.gatekeeper.sh": failed to call webhook: <cause>
```

When Gatekeeper answers, the same request is refused, with the constraint's name and the template's message:

```text
admission webhook "validation.gatekeeper.sh" denied the request: [<constraint>] <msg>
```

OPA Gatekeeper is an admission webhook for Kubernetes with a policy engine inside. A `ConstraintTemplate` holds a policy's logic, in Rego or in the Common Expression Language (CEL), a constraint applies it to a set of objects, and an audit loop evaluates the objects already in the cluster.

OPA Gatekeeper is in the book, not in the curriculum. The O'Reilly CKS study guide covers it. The curriculum of the Certified Kubernetes Security Specialist (CKS) exam does not name it. [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it as the one tool of this series in the admission chain. This post follows one request from the API server to Gatekeeper and back, for three readers:

- **Platform teams** who put this webhook in front of every write and have to choose between failing open and failing closed.
- **CKS candidates** who have to read a `ConstraintTemplate` and a constraint and say why a request was refused.
- **Application teams** whose `kubectl apply` is refused, or whose Deployment is accepted and never gets its pods.

Everything below was read from Gatekeeper `v3.24.0`, the OPA `v1.23.0` it links, the Kubernetes `v1.37.4` source and the v1.37 documentation; the full list is at the end.

## Where the CKS puts it

Admission policy falls in the domain Minimize Microservice Vulnerabilities, which is 20% of the exam. Its first line reads "Use appropriate pod security standards", and the built-in Pod Security Admission answers it. The word "admission" does not appear in the [curriculum](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) v1.37. OPA was named as an example until v1.24 ([What is not in the curriculum](/blog/kubernetes-security-tools-and-the-cks/#what-is-not-in-the-curriculum)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for Gatekeeper or OPA, and the [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) mention neither. Under `kubernetes.io/docs/`, the page [Dynamic Admission Control](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/) covers the webhook mechanism that the next section describes.

## How the API server calls a webhook

An admission webhook is an HTTPS endpoint that `kube-apiserver` calls while it handles a write. A read never reaches one: "reads bypass the admission control layer" ([admission controllers](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)).

![Where Gatekeeper sits. Inside kube-apiserver a write request passes five steps from left to right: authenticate and authorize, mutating admission (webhooks in serial), ValidatingAdmissionPolicy (CEL, in process), validating webhooks (called in parallel), and etcd, where the object is stored. In the namespace gatekeeper-system, gatekeeper-controller-manager runs with 3 replicas and serves three paths. Mutating admission sends an AdmissionReview to /v1/mutate, the webhook mutation.gatekeeper.sh, failurePolicy Ignore, timeout 1 second. The validating step sends one to /v1/admit, validation.gatekeeper.sh, Ignore, 3 seconds, and for namespaces to /v1/admitlabel, check-ignore-label.gatekeeper.sh, Fail, 3 seconds. gatekeeper-audit runs with 1 replica: it lists resources every 60 seconds, writes violations to each constraint's status and generates constraint CRDs, policies and bindings.](./images/gatekeeper-admission-chain.svg)

*The API server calls Gatekeeper twice per write. The audit pod reads the cluster on a timer.*

After authentication and authorization, admission plugins run in a fixed order ([`plugins.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/kubeapiserver/options/plugins.go)). Three of them matter here:

- **Mutating webhooks** are "called in serial; each one may modify the object".
- **`ValidatingAdmissionPolicy`** evaluates CEL rules inside the API server.
- **Validating webhooks** are "called in parallel; if any of them rejects the request, the request fails". They see the object after every mutation.

A `MutatingWebhookConfiguration` or a `ValidatingWebhookConfiguration` registers one or more webhooks. Each webhook says which requests it wants and what happens when the call fails:

- **`rules`** match on `operations`, `apiGroups`, `apiVersions`, `resources` and `scope`. The resource `"*"` matches all resources "but not subresources".
- **`namespaceSelector` and `objectSelector`** filter on the labels of the namespace or of the object.
- **`matchConditions`** are CEL expressions that all have to be true.
- **`timeoutSeconds`** is between 1 and 30 and defaults to 10.
- **`failurePolicy`** is `Fail` or `Ignore` and defaults to `Fail`.

The call is a POST with an `AdmissionReview` object of `admission.k8s.io/v1` as JSON. Its `request` carries a `uid`, the `operation`, the caller's `userInfo`, the `object` and, for an update, the `oldObject`. The webhook answers with the same kind. `response.uid` and `response.allowed` are required. A refusal can add a `status` with a `code` and a `message`, any answer can add `warnings`, and a mutating webhook can add a base64 `patch` with `patchType: JSONPatch`.

`failurePolicy` covers errors in calling the webhook: a network error, a timeout, a non-2xx status, a malformed response. With `Ignore` the request continues as if the webhook did not exist. With `Fail` it is rejected. An answer is never a failure: "An explicit rejection, correctly transmitted, always denies the API request, regardless of the `failurePolicy` setting".

The API server puts its own prefix in front of a webhook's refusal ([`statuserror.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/errors/statuserror.go)): `admission webhook "<name>" denied the request: <message>`.

## What Gatekeeper registers

[`deploy/gatekeeper.yaml`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/deploy/gatekeeper.yaml) creates two webhook configurations with three webhooks, behind one Service, `gatekeeper-webhook-service`:

- **`mutation.gatekeeper.sh`**, in `gatekeeper-mutating-webhook-configuration`: path `/v1/mutate`, `failurePolicy: Ignore`, `timeoutSeconds: 1`.
- **`validation.gatekeeper.sh`**, in `gatekeeper-validating-webhook-configuration`: path `/v1/admit`, `failurePolicy: Ignore`, `timeoutSeconds: 3`.
- **`check-ignore-label.gatekeeper.sh`**, in the same configuration: path `/v1/admitlabel`, `failurePolicy: Fail`, `timeoutSeconds: 3`, for `namespaces` only.

The first two match `CREATE` and `UPDATE` on every resource of every API group. Their rules add 18 named subresources, such as `pods/ephemeralcontainers` and `deployments/scale`. `DELETE` is not in the rules, so no constraint sees a deletion until the operation is added.

Their `namespaceSelector` leaves out two sets of namespaces, and the API server never calls Gatekeeper for them:

- **`gatekeeper-system`**, by the label `kubernetes.io/metadata.name`.
- **Any namespace with the label key `admission.gatekeeper.sh/ignore`.**

The third webhook guards that label. It refuses the label on any namespace that no `--exempt-namespace` flag covers, and the manifest passes that flag once, for `gatekeeper-system`. Without the check, permission to label a namespace would be permission to switch policy off in it, which is why this webhook is `Fail`.

So Gatekeeper fails open by default: "when the webhook is down, or otherwise unreachable, constraints will not be enforced" ([failing closed](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/failing-closed.md)). Failing open ends where Gatekeeper answers. When a review fails inside Gatekeeper, the handler returns `admission.Errored` with code 500 ([`policy.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/webhook/policy.go)). That is an answer with `allowed: false`, and the request is refused under either policy.

![What decides one request at validation.gatekeeper.sh, as four questions in order. One: does the request match the rules and the namespaceSelector of the webhook? If not, Gatekeeper is not called (ignore label, or namespace gatekeeper-system). Two: does a Gatekeeper pod answer within timeoutSeconds 3? If not, the request is admitted by failurePolicy Ignore and kube-apiserver logs "failing open". Three: does the review run without an internal error in Gatekeeper? If not, the request is refused with allowed false and code 500, because failurePolicy does not apply to an answer. Four: does a constraint whose match selects the object report a violation? If not, the request is admitted. If yes, the enforcementAction of each violated constraint decides: deny, the default, refuses with code 403 and the message; warn admits and returns the message as a warning; dryrun admits, and the violation is seen in audit and with --log-denies.](./images/gatekeeper-request-decision.svg)

*A request is admitted without a message in four of these cases. Only one of them means the object satisfied the policy.*

Two Deployments run in `gatekeeper-system`. `gatekeeper-controller-manager` has three replicas with `--operation=webhook` and `--operation=mutation-webhook`. `gatekeeper-audit` has one replica with the operations `audit`, `status`, `mutation-status` and `generate`.

## Templates and constraints

A policy is two objects. The `ConstraintTemplate` holds the logic and the schema of its parameters. This one is `k8spspprivilegedcontainer` from [`gatekeeper-library`](https://github.com/open-policy-agent/gatekeeper-library/blob/b6285b3b42d1c967cc907973baf5912f28626f7f/library/pod-security-policy/privileged-containers/template.yaml) at commit `b6285b3`, with the annotations, the descriptions and both policy sources cut:

```yaml
apiVersion: templates.gatekeeper.sh/v1
kind: ConstraintTemplate
metadata:
  name: k8spspprivilegedcontainer
spec:
  crd:
    spec:
      names:
        kind: K8sPSPPrivilegedContainer
      validation:
        openAPIV3Schema:
          type: object
          properties:
            exemptImages:
              type: array
              items:
                type: string
  targets:
    - target: admission.k8s.gatekeeper.sh
      code:
      - engine: K8sNativeValidation
        source:
          # ... eight variables and one validation, in CEL
      - engine: Rego
        source:
          rego: |
            package k8spspprivileged
            # ... the violation rule shown in the next section
```

- **`metadata.name`** has to be the kind in lower case. The framework rejects any other name.
- **`names.kind`** becomes a new kind. Gatekeeper generates a cluster-scoped `CustomResourceDefinition` for it in the group `constraints.gatekeeper.sh`, served as `v1beta1`.
- **`openAPIV3Schema`** is the schema of the constraint's `parameters`. A `v1` template needs a structural schema, and the API server then rejects a constraint whose parameters have the wrong type.
- **`targets`** has exactly one entry, with the target `admission.k8s.gatekeeper.sh`. The policy is in `code`, one entry per engine, or in the older field `rego`.

The constraint is an object of the new kind. This is the library's sample, in full:

```yaml
apiVersion: constraints.gatekeeper.sh/v1beta1
kind: K8sPSPPrivilegedContainer
metadata:
  name: psp-privileged-container
spec:
  match:
    kinds:
      - apiGroups: [""]
        kinds: ["Pod"]
    excludedNamespaces: ["kube-system"]
  parameters:
    exemptImages:
    - "safeimages.com/*"
```

- **`match`** selects objects by `kinds`, `scope`, `namespaces`, `excludedNamespaces`, `labelSelector`, `namespaceSelector` and `name`. An object has to satisfy every matcher that is set, and a constraint without `match` matches everything ([how to use Gatekeeper](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/howto.md)).
- **`parameters`** is handed to the template.
- **`enforcementAction`** defaults to `deny`.
  - `warn` admits the request and returns the message as a warning.
  - `dryrun` admits it and returns nothing.
  - `scoped` reads `scopedEnforcementActions`, which sets an action per enforcement point: `validation.gatekeeper.sh`, `audit.gatekeeper.sh`, `gator.gatekeeper.sh` and `vap.k8s.io`.

For a refusal, Gatekeeper joins one line per violated `deny` constraint, each built as `[<constraint name>] <msg>`.

## Rego, and what OPA does here

Open Policy Agent (OPA) is a general-purpose policy engine, and Rego is its language. Gatekeeper runs no OPA server. It links OPA as a Go library ([`go.mod`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/go.mod)) through the constraint framework, and the manifest starts it with `--disable-opa-builtin={http.send}`, so a template cannot make HTTP calls.

This is the Rego rule of the template above, with its last statement wrapped:

```text
violation[{"msg": msg, "details": {}}] {
    # spec.containers.privileged field is immutable.
    not is_update(input.review)

    c := input_containers[_]
    not is_exempt(c)
    c.securityContext.privileged
    msg := sprintf(
      "Privileged container is not allowed: %v, securityContext: %v",
      [c.name, c.securityContext])
}
```

- **`violation`** is the one rule a template has to define. The framework wraps each template in a hook that queries `data.template.violation[r]` and reads `r.msg` and `r.details` ([`rego.go`](https://github.com/open-policy-agent/frameworks/blob/d5552c6adcde/constraint/pkg/client/drivers/rego/rego.go)). Every element of that set is one violation.
- **`input.review`** is the `request` of the `AdmissionReview`, and `input.parameters` is the constraint's `parameters`.
- **Every statement of the body has to hold.** `c := input_containers[_]` tries each container in turn. `input_containers` is a helper rule over `containers`, `initContainers` and `ephemeralContainers`.
- **A missing field is undefined, not an error.** OPA's [documentation](https://github.com/open-policy-agent/opa/blob/v1.23.3/docs/docs/policy-language.md) says "Expressions that refer to undefined values are also undefined". A container without `securityContext` makes `c.securityContext.privileged` undefined, and the rule yields nothing for it. That is the intent here. In a rule that should fire because a field is missing, the same behavior gives a policy that never fires.

Two syntaxes exist. The `rego` field, and a `Rego` source without a version, are parsed as Rego v0. The v1 syntax (`violation contains ... if`) is accepted only in `code`, with `version: "v1"` in the source ([constraint templates](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/constrainttemplates.md)). OPA's own CLI defaults to v1. Run for this post on the v0 rule of Gatekeeper's `demo/basic` template, `opa eval` at `1.23.3` stopped with `` `if` keyword is required before rule body `` and evaluated it with `--v0-compatible`.

## CEL, and the policies Gatekeeper generates

The template above has a second engine. `K8sNativeValidation` holds `variables` and `validations` in CEL, as a `ValidatingAdmissionPolicy` does. Its status at `v3.24.0`:

- **CEL in a template is stable** since v3.18, and `--enable-k8s-native-validation` defaults to `true`.
- **One engine runs per template.** `K8sNativeValidation` "has higher priority than the `Rego` engine with no fallback mechanism". The older `rego` field takes precedence over a Rego entry in `code`.
- **Generating `ValidatingAdmissionPolicy` objects is beta and on by default.** `--default-create-vap-for-templates` and `--default-create-vap-binding-for-constraints` both default to `true` ([`constraint_controller.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/controller/constraint/constraint_controller.go)). For a template with a CEL source, the `generate` operation creates the policy `gatekeeper-<template name>`. Each of its constraints gets a binding, `gatekeeper-<kind in lower case>-<constraint name>`.

The API server then evaluates the policy itself, one step before the validating webhooks, and the chain stops at the first refusal. The text comes from the API server ([`dispatcher.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/apiserver/pkg/admission/plugin/policy/validating/dispatcher.go)):

```text
ValidatingAdmissionPolicy '<policy>' with binding '<binding>' denied request: <message>
```

So on a default install on Kubernetes v1.30 or later, the generated policy refuses a privileged pod before any validating webhook is called. The refusal does not name `validation.gatekeeper.sh`. It also does not wait for a Gatekeeper pod: the documentation lists "able to fail closed without impacting availability" among the reasons for the feature. A generated policy inherits the webhook's `namespaceSelector`. A template with Rego only stays in the webhook.

`gator`, Gatekeeper's command-line tool, evaluates the same objects without a cluster. This is `gator test`, run for this post with the `v3.24.0` binary on the template, the constraint and the library's `example_disallowed.yaml`. The paths are copies in the run directory, and `fold` wrapped the lines:

```text
$ gator test -f privileged/template.yaml -f 
privileged/samples/psp-privileged-container/constraint.yaml -f 
privileged/samples/psp-privileged-container/example_disallowed.yaml
v1/Pod nginx-privileged-disallowed: ["psp-privileged-container"] Message: "Privileged 
container is not allowed: nginx, securityContext.privileged: true, Privileged container 
is not allowed: nginx-init, securityContext.privileged: true"
exit status: 1
```

That is the CEL message: one violation that names both containers. With `--enable-k8s-native-validation=false` the same command printed two violations, one per container, each ending in `securityContext: {\"privileged\": true}`, which is the Rego message. The wording of a refusal says which engine ran.

`gator test` exits with 1 for a violated `deny` constraint and with 0 when the violated constraint is `warn` or `dryrun`. `gator verify` runs a suite file of cases with expected results. The library's suite for this template, run for this post, with six lines cut:

```text
$ gator verify -v privileged/suite.yaml
=== RUN   privileged-containers-disallowed
    === RUN   example-disallowed
    --- PASS: example-disallowed	(0.011s)
...
    === RUN   exempted-image
    --- PASS: exempted-image	(0.010s)
--- PASS: privileged-containers-disallowed	(0.067s)
ok	privileged/suite.yaml	0.067s
PASS

exit status: 0
```

![Stacked bar chart of the 49 ConstraintTemplates in gatekeeper-library at commit b6285b3, by directory and policy engine. library/general has 30 templates: 29 with Rego only and 1 that also carries CEL. library/pod-security-policy has 19: 4 with Rego only and 15 that also carry CEL. Every template has Rego, and in the 16 with both, CEL is the engine that runs.](./images/gatekeeper-library-templates.svg)

*Counted for this post from the `template.yaml` files of the library at commit `b6285b3`.*

The library has 49 templates, and every one has Rego. 16 also carry CEL, 15 of them in `library/pod-security-policy`.

## Audit and replicated data

The webhook sees requests. The audit pod evaluates what is already stored: objects older than a constraint, objects admitted while the webhook failed open, and objects under `dryrun` and `warn` constraints.

- **Interval.** `--audit-interval` defaults to 60 seconds.
- **Scope.** A run lists every resource from the API server, 500 objects per page (`--audit-chunk-size`). `--audit-match-kind-only=true` limits the lists to the kinds that constraints name, and only when every constraint names kinds.
- **Results.** They go to each constraint's `status`: `auditTimestamp`, `totalViolations` and a `violations` list of at most 20 entries (`--constraint-violations-limit`), each message cut at 256 characters ([`manager.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/audit/manager.go)). Every violation is also a log line with `event_type: violation_audited`.
- **What audit lacks.** There is no request, so `userInfo`, `operation` and `dryRun` under `input.review` are empty. The documentation calls a template that relies on them "not auditable".

Audit reports and changes nothing. It never deletes or evicts an object.

Some rules need other objects, such as "this Ingress host is unique". A template reads them under `data.inventory`, and only kinds that are replicated appear there. The `Config` resource, which has to be named `config`, lists kinds under `spec.sync.syncOnly`. A `SyncSet` lists them under `spec.gvks` ([replicating data](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/sync.md)). A kind that is not listed is absent, the expression over it is undefined, and the rule does not fire. Five of the library's templates declare what they need in the annotation `metadata.gatekeeper.sh/requires-sync-data`, and `gator sync test` checks a sync configuration against it.

## Mutation

The mutating webhook applies mutators, which are separate custom resources with no Rego. There are four kinds in `mutations.gatekeeper.sh` ([mutation](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/mutation.md)):

- **`AssignMetadata`** "defines changes to the metadata section of a resource".
- **`Assign`** makes "any change outside the metadata section".
- **`ModifySet`** "adds or removes entries from a list, such as the arguments to a container".
- **`AssignImage`** "defines changes to the components of an image string".

A mutator selects objects with "the same match criteria" as a constraint. Mutation runs before validation, so a constraint sees the mutated object. `mutation.gatekeeper.sh` has a one-second timeout and `failurePolicy: Ignore`, so a default that matters for security needs a constraint behind it.

## Against the built-ins

Kubernetes ships two admission mechanisms that need no webhook. Pod Security Admission enforces the Pod Security Standards per namespace, selected by a label. Its profiles are fixed, so it cannot say "images from this registry only". `ValidatingAdmissionPolicy` takes any CEL rule and runs in the API server. Gatekeeper's documentation lists what stays with Rego: referential policies and external data. Gatekeeper adds audit, mutation and `gator` to both. [The overview](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself) has the two built-ins, and the Sigstore `policy-controller`, another admission controller, validates image signatures ([Inside cosign](/blog/inside-cosign/)).

## In production

Gatekeeper sits on the write path of the whole API, so its settings are availability settings.

**Install.** Apply `deploy/gatekeeper.yaml` at the tag, or install the Helm chart `3.24.0` from `https://open-policy-agent.github.io/gatekeeper/charts`. The manifest creates the namespace, 18 `CustomResourceDefinition` objects, the two Deployments and a `PodDisruptionBudget` with `minAvailable: 1` for the three webhook pods. Those pods have a preferred anti-affinity on `kubernetes.io/hostname` and the priority class `system-cluster-critical`.

**Failing open or closed.** The chart value is `validatingWebhookFailurePolicy`, default `Ignore`.

- **`Ignore`** admits whatever arrives while no pod answers, except what a generated policy refuses. Alert on `apiserver_admission_webhook_fail_open_count` and read the audit results.
- **`Fail`** ties every matched write to Gatekeeper's availability. The documentation describes the deadlock: with every node gone, a request to add a Node "cannot succeed until the webhook can serve". The way out is to delete the `ValidatingWebhookConfiguration`. That always works: webhooks "are never called on admission requests for ValidatingWebhookConfiguration and MutatingWebhookConfiguration objects" ([`types.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/api/admissionregistration/v1/types.go)).
- **`check-ignore-label.gatekeeper.sh` is already `Fail`.** While no webhook pod answers, a `CREATE` or `UPDATE` of a Namespace is rejected.

**What it costs.** Every matched `CREATE` and `UPDATE` waits for two calls, with budgets of one and three seconds. Each container requests `100m` CPU and `512Mi` of memory, with a `512Mi` limit. Audit lists the whole cluster every 60 seconds by default. Gatekeeper serves metrics on port 8888, among them `gatekeeper_validation_request_duration_seconds`, `gatekeeper_audit_duration_seconds` and `gatekeeper_violations`.

**What it cannot do.** It sees no read, and no `DELETE` or `CONNECT` with the shipped rules. A constraint on Pods does not refuse a Deployment: "the Deployment itself will not be blocked", and the refusal goes to the controller that creates the pods. `ExpansionTemplate`, in beta, lets a constraint on Pods evaluate the workload that creates them. A new constraint is enforced by each webhook pod once that pod has loaded it. Referential rules read a cache, and the flag's own help says they "may be subject to race conditions".

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# The three webhooks: failurePolicy, timeoutSeconds, namespaceSelector
kubectl get validatingwebhookconfiguration,mutatingwebhookconfiguration \
  -l gatekeeper.sh/system=yes -o yaml

# Are webhook pods running and ready
kubectl get pods -n gatekeeper-system -l gatekeeper.sh/operation=webhook

# A template: created, and errors reported by each Gatekeeper pod
kubectl get constrainttemplate <name> -o jsonpath='{.status}'

# Every constraint, with its enforcement action and violation count
kubectl get constraints

# One constraint: byPod, auditTimestamp, totalViolations, violations
kubectl get <kind> <name> -o yaml

# Policies and bindings that Gatekeeper generated from CEL templates
kubectl get validatingadmissionpolicy,validatingadmissionpolicybinding

# How often the API server admitted a request because a webhook failed
kubectl get --raw /metrics | grep apiserver_admission_webhook_fail_open_count

# The same decision without a cluster
gator test -f template.yaml -f constraint.yaml -f manifest.yaml
```

- **A request that should be refused is admitted, with no message.**
  - No pod answered within the timeout. The fail-open counter moves and the API server logs `failing open`.
  - The namespace has the `admission.gatekeeper.sh/ignore` label, or the `Config` resource or the constraint excludes it.
  - The constraint is `dryrun`. Run for this post, `gator test` printed the violation and exited with 0.
  - `match` selects nothing. With `kinds: ["Pods"]` in the constraint, `gator test` printed nothing and exited with 0. Kinds are matched as written.
  - The rule reads a field the object lacks, or a kind that is not synced, and is undefined.
  - A webhook pod has not loaded the constraint. `status.byPod` has one entry per pod, with `enforced`.
- **A Namespace cannot be created or updated.**
  - No webhook pod answers and `check-ignore-label.gatekeeper.sh` is `Fail`. The message starts with `Internal error occurred: failed calling webhook`.
- **Applying a constraint fails with `no matches for kind`.**
  - The template did not compile, so its kind was never created. The error is in the template's `status.byPod[].errors`, with the code `ingest_error` and a message that starts with `Could not ingest Rego`.
  - `gator` reports the same compiler error. Run for this post on v1 syntax in the `rego` field, with the command and the exit status cut:

```text
...
auditing objects: adding template "k8srequiredlabels": invalid ConstraintTemplate: 1 
error occurred: template:3: rego_parse_error: unexpected : token: expected \n or ; or }
	violation contains {"msg": msg, "details": {"missing_labels": missing}} if {
	                         ^
...
```

- **The same symptom, and the Rego parses.**
  - No rule is named `violation`. `gator` rejects that template with `missing required rules: [violation]`.
- **A template loads and nothing is ever reported.**
  - A result has no `msg`. The hook reads `r.msg` and gives a default only to `details`.
- **The refusal does not mention Gatekeeper.**
  - It starts with `ValidatingAdmissionPolicy 'gatekeeper-`. A generated policy refused the request in the API server.
- **A Deployment is created and has no pods.**
  - The constraint matches Pods, and the pod creations are refused. The message is on the controller's side, not in the output of `kubectl apply`.
- **Audit shows 20 violations and no more.**
  - That is the cap on the list. `totalViolations` has the count.

## Where each reader goes next

The next step depends on which side of the webhook the reader is on.

- **Platform teams.** Decide `validatingWebhookFailurePolicy` on purpose and alert on the fail-open counter. Then add the check no constraint makes by itself, the signature of the image: [Inside cosign](/blog/inside-cosign/).
- **CKS candidates.** Learn the built-ins before Gatekeeper, because the curriculum line asks for pod security standards: [What Kubernetes ships itself](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself).
- **Application teams.** Run `gator test` with the cluster's templates and constraints against the manifest before `kubectl apply` does. For checks that need no policy files from the cluster, lint the manifest: [Inside KubeLinter](/blog/inside-kubelinter/).

The names in this post were checked against OPA Gatekeeper `v3.24.0`, its constraint framework at commit `d5552c6adcde`, OPA `v1.23.0` as the library Gatekeeper links and `v1.23.3` for the CLI and the documentation, `gatekeeper-library` at commit `b6285b3`, controller-runtime `v0.25.3`, the Kubernetes `v1.37.4` source and the v1.37 documentation on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `gator` `v3.24.0` and `opa` `1.23.3` release binaries ran in a Linux container, on the library's template, constraint and sample pods, on Gatekeeper's `demo/basic` files and on four broken copies of them, and a shell script counted the library's templates. If Gatekeeper behaves differently from what is described, I'd like to hear about it in `#opa-gatekeeper` on OPA Slack.
