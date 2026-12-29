---
title: "Inside OPA Gatekeeper"
description: "How OPA Gatekeeper decides on a write to the Kubernetes API: how the API server calls an admission webhook and what failurePolicy does, the three webhooks Gatekeeper registers, ConstraintTemplates and constraints, Rego, the CEL engine and the ValidatingAdmissionPolicy objects it generates, audit, mutation, gator, and what to check when a constraint does not fire."
pubDate: 2026-11-30
updatedDate: 2026-12-28
series: "Kubernetes security tools and the CKS"
seriesOrder: 8
---

A pod starts with an image from a registry that the cluster's policy does not allow. The constraint exists, and its action is `deny`. For a few seconds no Gatekeeper pod answered. The webhook that carries the policy is registered with `failurePolicy: Ignore`, so `kube-apiserver` admitted the request. The user gets no error. The trace is on the API server: the counter `apiserver_admission_webhook_fail_open_count` and this log line, put together from the API server's format strings and wrapped:

```text
Failed calling webhook, failing open validation.gatekeeper.sh: failed calling
webhook "validation.gatekeeper.sh": failed to call webhook: <cause>
```

When Gatekeeper answers, the same request is refused, with the constraint's name and the template's message:

```text
admission webhook "validation.gatekeeper.sh" denied the request: [<constraint>] <msg>
```

OPA Gatekeeper is an admission webhook for Kubernetes with a policy engine inside. A `ConstraintTemplate` holds a policy's logic, in Rego or in the Common Expression Language (CEL). A constraint applies that logic to a set of objects. An audit loop evaluates the objects already in the cluster.

The language decides who enforces the policy at admission. For a policy in Rego, such as the library's registry template `k8sallowedrepos`, the webhook is Gatekeeper's only check, and the failure above lets the pod in. From a CEL source Gatekeeper also generates a `ValidatingAdmissionPolicy`, which the API server enforces itself.

The O'Reilly CKS study guide covers OPA Gatekeeper. The curriculum of the Certified Kubernetes Security Specialist (CKS) exam does not name it. [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it at admission, as the general policy engine of the series. The other webhook there is the Sigstore `policy-controller` ([Inside cosign](/blog/inside-cosign/)). This post follows one request from the API server to Gatekeeper and back, for three readers:

- **Platform teams** who put this webhook in front of every write and have to choose between failing open and failing closed.
- **CKS candidates** who have to read a `ConstraintTemplate` and a constraint and say why a request was refused.
- **Application teams** whose `kubectl apply` is refused, or whose Deployment is accepted and never gets its pods.

Everything below was read from Gatekeeper `v3.24.0`, the OPA `v1.23.0` it links, the Kubernetes `v1.37.4` source and the v1.37 documentation; the full list is at the end.

## Where the CKS puts it

Admission policy falls in the domain Minimize Microservice Vulnerabilities, which is 20% of the exam. Its first line reads "Use appropriate pod security standards", and the built-in Pod Security Admission answers it. The word "admission" does not appear in the [curriculum](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) v1.37. OPA was named as an example until v1.24 ([What is not in the curriculum](/blog/kubernetes-security-tools-and-the-cks/#what-is-not-in-the-curriculum)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for Gatekeeper or OPA. Under `kubernetes.io/docs/`, [Dynamic Admission Control](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/) covers the webhook mechanism.

## How the API server calls a webhook

An admission webhook is an HTTPS endpoint that `kube-apiserver` calls while it handles a write. A read never reaches one: "reads bypass the admission control layer" ([admission controllers](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)).

![Where Gatekeeper sits. Inside kube-apiserver a write request passes five steps from left to right: authenticate and authorize, mutating admission (webhooks in serial), ValidatingAdmissionPolicy (CEL, in process), validating webhooks (called in parallel), and etcd. In the namespace gatekeeper-system, gatekeeper-controller-manager (3 replicas) serves /v1/mutate for mutation.gatekeeper.sh (failurePolicy Ignore, timeout 1 second), /v1/admit for validation.gatekeeper.sh (Ignore, 3 seconds) and /v1/admitlabel for check-ignore-label.gatekeeper.sh (Fail, 3 seconds, namespaces only). gatekeeper-audit (1 replica) lists resources every 60 seconds, writes violations to each constraint's status and generates constraint CRDs, policies and bindings.](./images/gatekeeper-admission-chain.svg)

*Each matched write gets one mutating call and one validating call, and a Namespace gets a third.*

After authentication and authorization, admission plugins run in a fixed order ([`plugins.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/kubeapiserver/options/plugins.go)). Three of them matter here:

- **Mutating webhooks** are "called in serial; each one may modify the object".
- **`ValidatingAdmissionPolicy`** evaluates CEL rules inside the API server.
- **Validating webhooks** are "called in parallel; if any of them rejects the request, the request fails". They see the object after every mutation.

A `MutatingWebhookConfiguration` or a `ValidatingWebhookConfiguration` registers one or more webhooks. Each webhook says which requests it wants and what happens when the call fails:

- **`rules`** match on `operations`, `apiGroups`, `apiVersions`, `resources` and `scope`. The resource `"*"` matches all resources "but not subresources".
- **`namespaceSelector` and `objectSelector`** filter on the labels of the namespace or of the object. A `namespaceSelector` never skips a cluster-scoped object other than a Namespace.
- **`matchConditions`** are CEL expressions that all have to be true.
- **`timeoutSeconds`** is between 1 and 30 and defaults to 10.
- **`failurePolicy`** is `Fail` or `Ignore` and defaults to `Fail`.

The call is a POST with an `AdmissionReview` object of `admission.k8s.io/v1` as JSON. Its `request` carries a `uid`, the `operation`, the caller's `userInfo`, the `object` and, for an update, the `oldObject`. The webhook answers with the same kind. Its `response` has to carry `uid` and `allowed`, and a refusal can add a `status` with a `code` and a `message`. The API server puts `admission webhook "<name>" denied the request:` in front of that message ([`statuserror.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/errors/statuserror.go)).

`failurePolicy` covers errors in calling the webhook: a network error, a timeout, a non-2xx status, a malformed response. With `Ignore` the request continues. With `Fail` it is rejected. An answer is never a failure: "An explicit rejection, correctly transmitted, always denies the API request, regardless of the `failurePolicy` setting".

## What Gatekeeper registers

[`deploy/gatekeeper.yaml`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/deploy/gatekeeper.yaml) creates two webhook configurations with three webhooks, behind one Service, `gatekeeper-webhook-service`:

- **`mutation.gatekeeper.sh`**, in `gatekeeper-mutating-webhook-configuration`: path `/v1/mutate`, `failurePolicy: Ignore`, `timeoutSeconds: 1`.
- **`validation.gatekeeper.sh`**, in `gatekeeper-validating-webhook-configuration`: path `/v1/admit`, `failurePolicy: Ignore`, `timeoutSeconds: 3`.
- **`check-ignore-label.gatekeeper.sh`**, in the same configuration: path `/v1/admitlabel`, `failurePolicy: Fail`, `timeoutSeconds: 3`, for `namespaces` only.

The first two webhooks match `CREATE` and `UPDATE` on every resource of every API group. Their rules add 18 named subresources, such as `pods/ephemeralcontainers` and `deployments/scale`. `DELETE` and `CONNECT` are not in the rules, so no constraint sees a deletion or a `kubectl exec` until the operation is added.

Their `namespaceSelector` leaves out two sets of namespaces, and the API server never calls Gatekeeper for them:

- **`gatekeeper-system`**, by the label `kubernetes.io/metadata.name`.
- **Any namespace with the label key `admission.gatekeeper.sh/ignore`.**

The third webhook guards that label. It refuses the label on any namespace that no `--exempt-namespace` flag covers. The manifest passes that flag once, for `gatekeeper-system`. Without the check, permission to label a namespace would be permission to switch policy off in it, which is why this webhook is `Fail`.

The `Config` resource can exclude namespaces too. Gatekeeper decides that itself, so the API server still calls the webhook ([exempting namespaces](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/exempt-namespaces.md)).

So Gatekeeper fails open by default: "when the webhook is down, or otherwise unreachable, constraints will not be enforced" ([failing closed](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/failing-closed.md)). For a Rego template the webhook is the only enforcement. A CEL source is also enforced by a policy that calls no webhook ([The generated policy](#the-generated-policy)).

`Ignore` covers only a call that fails. An error inside Gatekeeper is an answer. The validating handler returns `admission.Errored` with code 500 ([`policy.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/webhook/policy.go)). That is `allowed: false`, and the request is refused under either policy. These errors lead there:

- Gatekeeper cannot read the request's Namespace.
- An `ExpansionTemplate` fails.
- The review itself fails.

The mutating handler also answers its own errors with code 500, so `mutation.gatekeeper.sh` can refuse a request although it is `Ignore`.

Two Deployments run in `gatekeeper-system`:

- **`gatekeeper-controller-manager`** has three replicas with `--operation=webhook` and `--operation=mutation-webhook`.
- **`gatekeeper-audit`** has one replica with the operations `audit`, `status`, `mutation-status` and `generate`. The last one "should be run as a singleton" ([operations](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/operations.md)).

While the audit pod is down, the webhooks keep enforcing what they have loaded. A new template gets no constraint kind, and no policy or binding is generated. `status.byPod` on templates and constraints is no longer refreshed.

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

- **`metadata.name`** has to be the kind in lower case.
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
  - `scoped` reads `scopedEnforcementActions`, which sets an action per enforcement point. Those are the places where a constraint is evaluated: `validation.gatekeeper.sh`, `audit.gatekeeper.sh`, `gator.gatekeeper.sh` and `vap.k8s.io`.

For a refusal, Gatekeeper joins one line per violated `deny` constraint, each built as `[<constraint name>] <msg>`.

![Flowchart of one request at validation.gatekeeper.sh, unless a generated policy refused it one step earlier inside kube-apiserver. Five checks in order, each with the outcome when it fails. The rules or the namespaceSelector do not match: Gatekeeper is not called (ignore label, or namespace gatekeeper-system). No pod answers within timeoutSeconds 3: admitted by failurePolicy Ignore, and kube-apiserver logs "failing open". The Config resource excludes the namespace: admitted with allowed true and no review. The review hits an internal error: refused with allowed false and code 500, whatever the failurePolicy. No constraint whose match selects the object reports a violation: admitted. Otherwise the enforcementAction decides. deny, the default, refuses with code 403 and the message. warn admits with the message as a warning. dryrun admits, and the violation shows in audit and with --log-denies.](./images/gatekeeper-request-decision.svg)

*A request is admitted without a message in five of these cases. Only one of them means the object satisfied the policy.*

## Rego, and what OPA does here

Open Policy Agent (OPA) is a general-purpose policy engine, and Rego is its language. Gatekeeper runs no OPA server. It links OPA as a Go library ([`go.mod`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/go.mod)) through the constraint framework. The manifest starts Gatekeeper with `--disable-opa-builtin={http.send}`, so a template cannot call `http.send`. Outbound calls go through an external data `Provider` and the `external_data` built-in.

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

- **`violation`** is the one rule a template has to define. The framework wraps each template in a hook that queries `data.template.violation[r]` and reads `r.msg` and `r.details` ([`rego.go`](https://github.com/open-policy-agent/frameworks/blob/d5552c6adcde0cd72281a56b4a9ca30dd5082f91/constraint/pkg/client/drivers/rego/rego.go)).
- **`input.review`** is the `request` of the `AdmissionReview`, and `input.parameters` is the constraint's `parameters`.
- **Every statement of the body has to hold.** `c := input_containers[_]` tries each container in turn, and `input_containers` is a helper rule over `containers`, `initContainers` and `ephemeralContainers`.
- **A missing field is undefined, not an error.** OPA's [documentation](https://github.com/open-policy-agent/opa/blob/v1.23.3/docs/docs/policy-language.md) says "Expressions that refer to undefined values are also undefined". A container without `securityContext` makes `c.securityContext.privileged` undefined, and the rule yields nothing for it. In a rule that should fire because a field is missing, the same behavior gives a policy that never fires.

Two syntaxes exist. The `rego` field, and a `Rego` source without a version, are parsed as Rego v0. The v1 syntax (`violation contains ... if`) is accepted only in `code`, with `version: "v1"` in the source ([constraint templates](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/constrainttemplates.md)). OPA's own CLI defaults to v1. On the v0 rule of Gatekeeper's `demo/basic` template, `opa eval` at `1.23.3` stopped with `` `if` keyword is required before rule body ``. With `--v0-compatible` it evaluated the rule.

## CEL, and the policies Gatekeeper generates

The template above has a second engine. `K8sNativeValidation` holds `variables` and `validations` in CEL, as a `ValidatingAdmissionPolicy` does. Its status at `v3.24.0`:

- **CEL in a template is stable** since v3.18, and `--enable-k8s-native-validation` defaults to `true`.
- **One engine runs per template.** `K8sNativeValidation` "has higher priority than the `Rego` engine with no fallback mechanism". The older `rego` field takes precedence over a Rego entry in `code`.
- **A CEL error is not caught when the template loads**, unlike a Rego error ([`driver.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/drivers/k8scel/driver.go)). In the webhook, a CEL expression that does not compile makes every matched object a violation, unless the source sets `failurePolicy: Ignore`.
- **Generating `ValidatingAdmissionPolicy` objects is beta and on by default.** `--default-create-vap-for-templates` and `--default-create-vap-binding-for-constraints` both default to `true` ([`constraint_controller.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/controller/constraint/constraint_controller.go)).

The wording of a refusal shows which engine ran; [gator, without a cluster](#gator-without-a-cluster) has both.

In the library, all 49 templates have Rego and 16 also carry CEL:

![Stacked bars of the 49 templates in gatekeeper-library. library/general has 30: 29 with Rego only and 1 that also carries CEL. library/pod-security-policy has 19: 4 with Rego only and 15 that also carry CEL. Where both exist, CEL is the engine that runs.](./images/gatekeeper-library-templates.svg)

*Counted from the `template.yaml` files of the library at commit `b6285b3`.*

## The generated policy

A constraint whose template has a CEL source is enforced twice. The API server evaluates the generated policy itself, one step before the validating webhooks, and the chain stops at the first refusal. On a default install on Kubernetes v1.30 or later, that policy refuses a privileged pod before any validating webhook is called, and without a Gatekeeper pod.

A client reads the policy's refusal in this form, put together from the API server's format strings ([`dispatcher.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/apiserver/pkg/admission/plugin/policy/validating/dispatcher.go)) and wrapped:

```text
pods "<name>" is forbidden: ValidatingAdmissionPolicy 'gatekeeper-<template>'
with binding 'gatekeeper-<kind>-<constraint>' denied request: <message>
```

Its code is 422, where the webhook's refusal has 403.

The audit pod writes the policies and bindings, because it has the `generate` operation. For a template with a CEL source it works in this order:

1. It creates the constraint CRD.
2. It annotates the template with a time 30 seconds ahead (`--default-wait-for-vapb-generation`).
3. It creates the policy `gatekeeper-<template>`.
4. For each constraint it waits until that time, "to make sure api-server has cached constraint CRD".
5. It creates the binding `gatekeeper-<kind>-<constraint>`, with the kind in lower case and a `paramRef` that names the constraint.

The webhook does not skip a constraint that has a binding. It alone enforces during the 30 seconds and whenever generation fails.

In the constraint, `status.byPod[].enforcementPointsStatus` has an entry for `vap.k8s.io`:

- `waiting`, then `generated`, for a template with a CEL source.
- `error` for a Rego-only template. The webhook still enforces the constraint.

A failure to create the binding is in `status.byPod[].errors`.

Three things bound the generated policy:

- **Not every template gets one.** A template with Rego only stays in the webhook, and so does a CEL template with `generateVAP: false` in its source.
- **Its scope is the webhook's.** It inherits the webhook's `namespaceSelector` and the `Config` exclusions.
- **Its `failurePolicy` is its own.** It is `Fail` unless the CEL source's `failurePolicy` or a Gatekeeper flag says otherwise. The API server also has to resolve the constraint. When it cannot, "`failurePolicy: Fail` rejects matching requests" ([Validating Admission Policy](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/validating-admission-policy.md)).

## gator, without a cluster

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

That is the CEL message: one violation that names both containers. With `--enable-k8s-native-validation=false` the same command printed two violations, one per container. Each ended in `securityContext: {\"privileged\": true}`, which is the Rego message.

- **Exit code.** `gator test` exits with 1 for a violated `deny` constraint, and with 0 when the violated constraint is `warn` or `dryrun`.
- **No request.** It reviews each file as audit reviews a stored object ([`test.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/gator/test/test.go)). The webhook's `rules` and the ignore label play no part.
- **Suites.** `gator verify` runs a suite file of cases with expected results. The library's suite for this template passed its five cases.

## Audit and replicated data

The webhook sees requests. The audit pod evaluates what is already stored: objects older than a constraint, objects admitted while the webhook failed open, and objects under `dryrun` and `warn` constraints.

- **Interval.** `--audit-interval` defaults to 60 seconds.
- **Scope.** A run lists every resource from the API server, 500 objects per page (`--audit-chunk-size`). `--audit-match-kind-only=true` limits it to the kinds that constraints name, and only if every constraint names kinds.
- **Results.** They go to each constraint's `status`: `auditTimestamp`, `totalViolations` and a `violations` list of at most 20 entries (`--constraint-violations-limit`), each message cut at 256 characters ([`manager.go`](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/pkg/audit/manager.go)). Every violation is also a log line with `event_type: violation_audited`.
- **What audit lacks.** Audit builds `input.review` from the stored object, with no request, so `userInfo`, `operation`, `oldObject` and `dryRun` are empty. The documentation calls a template that relies on `userInfo` "not auditable".

Audit never deletes or evicts an object.

A rule that needs other objects, such as "this Ingress host is unique", is called referential. A template reads the other objects under `data.inventory`:

```text
data.inventory.cluster[<groupVersion>][<kind>][<name>]
data.inventory.namespace[<namespace>][<groupVersion>][<kind>][<name>]
```

Only kinds that are replicated appear there. The `Config` resource, which has to be named `config`, lists kinds under `spec.sync.syncOnly`. A `SyncSet` lists them under `spec.gvks` ([replicating data](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/sync.md)). A kind that is not listed is absent, the expression over it is undefined, and the rule does not fire. Five of the library's templates declare what they need in the annotation `metadata.gatekeeper.sh/requires-sync-data`, and `gator sync test` checks a sync configuration against it.

## Mutation

The mutating webhook applies mutators, separate custom resources with no Rego. Four kinds exist in `mutations.gatekeeper.sh` ([mutation](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/mutation.md)):

- **`AssignMetadata`** changes the metadata section.
- **`Assign`** changes any field outside the metadata section.
- **`ModifySet`** adds or removes list entries, such as arguments.
- **`AssignImage`** changes parts of an image string.

A mutator selects objects with "the same match criteria" as a constraint. `mutation.gatekeeper.sh` is `Ignore`, so a default that matters for security needs a constraint behind it.

## Against the built-ins

Kubernetes ships two admission mechanisms that need no webhook, and [the overview](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself) has both. Pod Security Admission enforces the Pod Security Standards per namespace. Its levels are fixed, so it cannot say "images from this registry only". `ValidatingAdmissionPolicy` takes any CEL rule and runs in the API server. Gatekeeper adds audit, mutation and `gator` to both. Its documentation lists what stays with Rego: referential policies and external data. Image signatures are the work of `policy-controller` ([Inside cosign](/blog/inside-cosign/)).

## In production

Gatekeeper sits on the write path of the whole API, so its settings are availability settings.

**Install.** Apply `deploy/gatekeeper.yaml` at the tag, or install the Helm chart `3.24.0` from `https://open-policy-agent.github.io/gatekeeper/charts`. The three webhook pods have a `PodDisruptionBudget` with `minAvailable: 1` and the priority class `system-cluster-critical`.

**Failing open or closed.** The chart value is `validatingWebhookFailurePolicy`, default `Ignore`.

- **`Ignore`** admits whatever arrives while no pod answers, except what a generated policy refuses. Three places show such a request:
  - The API server's fail-open counter, which the last command below reads. Alert on it. It counts per webhook and does not say which object got through.
  - Gatekeeper's audit, which reports the object on its next run.
  - The API server's [audit log](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself), if it is on and records the request. The event has an annotation with the key below, which names the webhook.

    ```text
    failed-open.validating.webhook.admission.k8s.io/round_0_index_<i>
    ```

- **`Fail`** ties every matched write to Gatekeeper's availability.
  - The documentation describes the deadlock: with every node gone, a request to add a Node "cannot succeed until the webhook can serve".
  - The way out is to delete the `ValidatingWebhookConfiguration`. That always works: webhooks "are never called on admission requests for ValidatingWebhookConfiguration and MutatingWebhookConfiguration objects" ([`types.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/api/admissionregistration/v1/types.go)).
  - That deletion does not stop a generated policy. Delete the constraint for that, because the audit pod puts back a deleted binding.
- **`check-ignore-label.gatekeeper.sh` is already `Fail`.** While no webhook pod answers, a `CREATE` or `UPDATE` of a Namespace is rejected.

**What it costs.** Every matched `CREATE` and `UPDATE` waits for two calls, with budgets of one and three seconds. Each container requests `100m` CPU and `512Mi` of memory, with a `512Mi` limit. Gatekeeper serves metrics on port 8888, among them `gatekeeper_validation_request_duration_seconds`, `gatekeeper_audit_duration_seconds` and `gatekeeper_violations`.

**What it cannot do.** It sees no read, and no `DELETE` or `CONNECT` with the shipped rules. A constraint on Pods does not refuse a Deployment: "the Deployment itself will not be blocked". The refusal goes to the controller that creates the pods. `ExpansionTemplate`, in beta, lets a constraint on Pods evaluate the workload that creates them. Referential rules read a cache, and the flag's own help says they "may be subject to race conditions".

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# The three webhooks: failurePolicy, timeoutSeconds, namespaceSelector
kubectl get validatingwebhookconfiguration,mutatingwebhookconfiguration \
  -l gatekeeper.sh/system=yes -o yaml

# Are webhook pods running and ready
kubectl get pods -n gatekeeper-system -l gatekeeper.sh/operation=webhook

# Errors inside the webhook: failed reviews and mutations
kubectl logs -n gatekeeper-system -l gatekeeper.sh/operation=webhook --tail=-1

# A template: errors and vapGenerationStatus, per Gatekeeper pod
kubectl get constrainttemplate <name> -o jsonpath='{.status}'

# Every constraint: enforcement action and violation count
kubectl get constraints

# One constraint: byPod, auditTimestamp, totalViolations, violations
kubectl get <kind> <name> -o yaml

# The generated policies and bindings
kubectl get validatingadmissionpolicy,validatingadmissionpolicybinding

# How often a webhook failed open
kubectl get --raw /metrics | grep apiserver_admission_webhook_fail_open_count

# Why a ReplicaSet has no pods: events and the ReplicaFailure condition
kubectl describe replicaset <name>
```

- **A request that should be refused is admitted, with no message.** The causes follow the figure under "Templates and constraints".
  - The namespace has the `admission.gatekeeper.sh/ignore` label.
  - No pod answered within the timeout. The fail-open counter moves and the API server logs `failing open`.
  - The `Config` resource excludes the namespace for `webhook`.
  - A webhook pod has not loaded the constraint. `status.byPod` has one entry per pod, with `enforced`.
  - `match` selects nothing. With `kinds: ["Pods"]` in the constraint, `gator test` printed nothing and exited with 0 (run). Kinds are matched as written.
  - The rule reads a field the object lacks, or a kind that is not synced, and is undefined.
  - The constraint is `dryrun`. `gator test` printed the violation and exited with 0 (run).
- **A request is refused with code 500 and an error in place of a constraint's message.**
  - A review failed inside Gatekeeper. The webhook pod logs `error executing query`, or `failed to mutate object` for a mutation.
- **A Namespace cannot be created or updated.**
  - No webhook pod answers and `check-ignore-label.gatekeeper.sh` is `Fail`. The message starts with `Internal error occurred: failed calling webhook`.
- **Applying a constraint fails with `no matches for kind`.**
  - The template did not compile, and compiling comes before the CRD. The error is in the template's `status.byPod[].errors`, with the code `ingest_error` and a message that starts with `Could not ingest Rego`.
  - The template has v1 syntax in the `rego` field. `gator test` stopped on it with `rego_parse_error: unexpected : token` (run).
  - No rule is named `violation`. `gator` rejects that template with `missing required rules: [violation]` (run).
  - The audit pod is down, or the constraint was applied before that pod had created the CRD.
- **A template loads and nothing is ever reported.**
  - A result has no `msg`. The hook reads `r.msg` and gives a default only to `details`.
- **A refusal has no `admission webhook` prefix.**
  - It reads `<resource> "<name>" is forbidden:` and then `ValidatingAdmissionPolicy 'gatekeeper-`, with code 422. A generated policy refused the request in the API server.
- **A Deployment is created and has no pods.**
  - The constraint matches Pods, and the pod creations are refused. The ReplicaSet controller records a `Warning` event with the reason `FailedCreate` and the message `Error creating: <the refusal>`. It also sets the condition `ReplicaFailure`.
- **Audit shows 20 violations and no more.**
  - `--constraint-violations-limit` caps the `violations` list. `totalViolations` has the count.

## Where each reader goes next

The next step depends on the side of the webhook.

- **Platform teams.** Decide `validatingWebhookFailurePolicy` on purpose and alert on the fail-open counter. Then add the check no constraint makes by itself, the signature of the image: [Inside cosign](/blog/inside-cosign/).
- **CKS candidates.** Learn the built-ins before Gatekeeper, because the curriculum line asks for pod security standards: [What Kubernetes ships itself](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself). Then start on static analysis, where the curriculum names two tools: [Inside Kubesec](/blog/inside-kubesec/).
- **Application teams.** Run `gator test` with the cluster's templates and constraints against the manifest before `kubectl apply` does. For a check that needs no policy files from the cluster, score the manifest: [Inside Kubesec](/blog/inside-kubesec/).

The names in this post were checked against OPA Gatekeeper `v3.24.0`, its constraint framework at commit `d5552c6adcde`, OPA `v1.23.0` as the library Gatekeeper links and `v1.23.3` for the CLI and the documentation, `gatekeeper-library` at commit `b6285b3`, controller-runtime `v0.25.3`, the Kubernetes `v1.37.4` source and the v1.37 documentation on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `gator` `v3.24.0` and `opa` `1.23.3` release binaries ran in a Linux container, on the library's files for one template, on Gatekeeper's `demo/basic` files and on four broken copies of them. A shell script counted the library's templates. If Gatekeeper behaves differently from what is described, I'd like to hear about it in `#opa-gatekeeper` on OPA Slack.
