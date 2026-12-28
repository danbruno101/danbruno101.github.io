---
title: "Sixteen security tools around Kubernetes, and where the CKS exam puts them"
description: "A map of sixteen security tools that sit around Kubernetes: what each one does, where it acts between a Dockerfile and a running pod, and its status against the Certified Kubernetes Security Specialist (CKS) curriculum v1.37, the list of documentation allowed in the exam and what changed since v1.29."
pubDate: 2026-12-28T20:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 0
---

Install Kubernetes v1.37 with `kubeadm`, add a CNI plugin and create a Deployment from a public image. The pod runs. Four things show how little was checked on the way:

- The container has no syscall filter. A pod that sets no seccomp profile runs as `Unconfined` unless the kubelet's `seccompDefault` setting is on ([seccomp tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/)).
- Nothing looked at where the image came from. The built-in admission plugin for that, `ImagePolicyWebhook`, "is disabled by default" and hands the decision to a backend webhook that the cluster's owner has to run ([admission controllers](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)).
- Traffic to a pod on another node is encrypted only if the application, the CNI plugin or a service mesh does it. The Kubernetes [security checklist](https://v1-37.docs.kubernetes.io/docs/concepts/security/security-checklist/) says "Not all CNI plugins provide encryption in transit", and offers a service mesh as "an alternative solution".
- Nothing records what the process does next. The audit log covers requests to `kube-apiserver`, and only with `--audit-policy-file`: "If the flag is omitted, no events are logged" ([auditing](https://v1-37.docs.kubernetes.io/docs/tasks/debug/debug-cluster/audit/)).

None of that is a bug. Kubernetes ships the hooks: a field for a seccomp profile, an admission chain, a CNI interface, an audit policy. A kernel feature or a separate project fills each one.

The Certified Kubernetes Security Specialist (CKS) curriculum is a list of those gaps, and it names few of the tools that close them. It names AppArmor, seccomp, Cilium, Istio, Kubesec and KubeLinter, and it uses the terms "CIS benchmark" and "SBOM". Falco and bom are not in the curriculum, and both are on the list of documentation a candidate may open during the exam (the allowed docs list).

This is the first post in a series of seventeen. The other sixteen take one tool each and are being published one at a time. Two are out: [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/) and [Inside Falco](/blog/inside-falco/). The series started from a book, "Certified Kubernetes Security Specialist (CKS) Study Guide" by Benjamin Muschko (O'Reilly, 2023).

This post is written for three readers:

- **Platform teams** who install, tune and debug these tools in production: the map shows which gap each tool closes, and which ones Kubernetes closes itself.
- **CKS candidates** who have to finish a task in a terminal with only the allowed documentation open: each of the 26 curriculum lines is mapped to what answers it.
- **Application teams** whose workload one of these tools blocks or flags: the stage a tool acts at says what it read and what its refusal looks like.

## The curriculum as it is

The curriculum is one PDF in [`cncf/curriculum`](https://github.com/cncf/curriculum). The repo's README lists the CKS curriculum as v1.37. The Linux Foundation's [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say the same of the exam: "The CKS environment is currently running Kubernetes v1.37." Kubernetes `v1.38.0` is out. The [FAQ](https://docs.linuxfoundation.org/tc-docs/certification/faq-cka-ckad-cks) says the environment follows a new minor "within approximately 4 to 8 weeks of the K8s release date".

The candidate instructions and the FAQ give the frame: two hours, 15 to 20 performance-based tasks, a pass mark of 67%, and the CKA passed first. This series describes the curriculum and those public pages, and no exam task.

The curriculum has six domains and 26 competencies:

![Bar chart of the six domains of the CKS curriculum v1.37, with the tools of this series under each. Cluster Setup, 15%, five competencies: kube-bench. Cluster Hardening, 15%, four competencies: built-ins only. System Hardening, 10%, four competencies: AppArmor and seccomp. Minimize Microservice Vulnerabilities, 20%, four competencies: gVisor, Kata Containers, Cilium, Istio and OPA Gatekeeper. Supply Chain Security, 20%, four competencies: Hadolint, Kubesec, KubeLinter, Trivy, bom and cosign. Monitoring, Logging and Runtime Security, 20%, five competencies: Falco. SPIFFE and SPIRE are in no domain.](./images/cks-tools-domain-weights.svg)

*The six domains of the curriculum v1.37 by weight, with the tools of this series.*

Each of the 26 lines is mapped below: eight with the tool that answers them, eighteen under [What Kubernetes ships itself](#what-kubernetes-ships-itself).

### The allowed docs list

The Linux Foundation's [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed) page lists what a candidate may open in the browser inside the exam VM. For the CKS it gives eight entries:

- Kubernetes documentation, `kubernetes.io/docs/`
- Kubernetes blog, `kubernetes.io/blog/`
- Falco documentation, `falco.org/docs/`
- bom documentation, its CLI reference page
- etcd documentation, `etcd.io/docs/`
- NGINX Ingress Controller documentation, the `nginx-configuration` page of its user guide
- Cilium documentation, `docs.cilium.io`
- Istio documentation, `istio.io/latest/docs/`

The page adds "Task-specific documentation provided in the Quick Reference box", which "may include links to the official Kubernetes documentation or other resources that might be needed to solve a task". Documents and packages of the distribution are allowed too.

Twelve of the sixteen tools have no entry on the list. For five of them a page under `kubernetes.io/docs/` does the job:

- **AppArmor and seccomp**, both named in the curriculum: the [AppArmor tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/apparmor/), the [seccomp tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/) and the reference [Seccomp and Kubernetes](https://v1-37.docs.kubernetes.io/docs/reference/node/seccomp/).
- **gVisor and Kata Containers**: [Runtime Class](https://v1-37.docs.kubernetes.io/docs/concepts/containers/runtime-class/), for `handler` and `runtimeClassName`, and "Sandboxing containers" in [Multi-tenancy](https://v1-37.docs.kubernetes.io/docs/concepts/security/multi-tenancy/).
- **cosign**: [Verify Signed Kubernetes Artifacts](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/verify-signed-artifacts/), which verifies release binaries and images with `cosign` and names the Sigstore `policy-controller`.

For Kubesec and KubeLinter, both named in the curriculum, I found no page. None of the 33 `kubernetes.io` pages read for this post names either one, or kube-bench, Hadolint or Trivy.

### What changed since v1.29

Study material written for v1.29 or earlier describes a different curriculum. The weights of two domains swapped: Cluster Setup went from 10% to 15% and System Hardening from 15% to 10%. The competencies went from 28 to 26: fourteen of the 28 were reworded or dropped, and one line is new.

![Seven pairs of curriculum lines, v1.29 on the left and v1.37 on the right. One: Use container runtime sandboxes in multi-tenant environments (e.g. gvisor, kata containers) became Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.), so gVisor and Kata Containers went from named to implied. Two: Implement pod to pod encryption by use of mTLS became Implement Pod-to-Pod encryption (Cilium, Istio). Three: Use static analysis of user workloads (e.g. kubernetes resources, docker files) became Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter), which names two tools and adds container images. Four: Scan images for known vulnerabilities has no line of its own in v1.37. Five: Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories) is new in v1.37. Six: Secure your supply chain: whitelist allowed image registries, sign and validate images became Secure your supply chain (permitted registries, sign and validate artifacts, etc.). Seven: Perform behavioral analytics of syscall process and file activities at the host and container level to detect malicious activities became Perform behavioral analytics to detect malicious activities.](./images/cks-tools-curriculum-v1-29-to-v1-37.svg)

*The seven changes that name or drop a tool. Pairing an old line with a new one is my reading.*

The current PDF and the files the repo keeps as v1.33 and v1.34 in `old-versions/` have one SHA-256 (it starts `a755a5680bec`), so the competencies have not changed since v1.33. The rewrite first shows in the file kept as v1.31, whose PDF metadata says it was last modified on 2024-05-20. Its text differs from today's in one line: "Implement Pod-to-Pod encryption using Cilium". No PDF prints a version: "v1.37" is the README's label on a file unchanged since v1.33.

## Where each tool acts

The sixteen tools act in five places between a `Dockerfile` and a running pod. Each carries one status, the first in this list that applies (Cilium and Istio carry the first two):

- **named in the curriculum**
- **on the allowed docs list**
- **implied by the curriculum**: a line asks for what the tool does and names none, and the entry quotes it
- **in the book, not in the curriculum**
- **my addition**

![Sixteen tools in five columns, in the order a workload passes them, each with its status. Build time: Hadolint (book only), Kubesec (named), KubeLinter (named), Trivy (book only), bom (allowed docs), cosign (implied). Admission: OPA Gatekeeper (book only), and a note that the Sigstore policy-controller checks cosign signatures here. The node's kernel: AppArmor (named), seccomp (named), gVisor (implied), Kata Containers (implied). The network: Cilium and Istio (both named, allowed docs). Run time: Falco (allowed docs), kube-bench (implied), SPIFFE and SPIRE (my addition), and a note that Trivy Operator runs Trivy in the cluster. A legend gives each status in full.](./images/cks-tools-where-each-acts.svg)

*Where each tool acts, and its status.*

### At build time

Six command-line tools run before the cluster sees the workload: four read a file or an image, one describes it and one signs it. A failed check in Hadolint or KubeLinter is a failure exit code in a CI job.

- **Hadolint** lints a `Dockerfile`. It applies its rules and runs ShellCheck on the Bash inside `RUN` instructions ([README](https://github.com/hadolint/hadolint/blob/v2.18.0/README.md)). Status: in the book, not in the curriculum.
- **Kubesec** scans a Kubernetes manifest and prints "a security score and a detailed analysis of your resource" ([README](https://github.com/controlplaneio/kubesec/blob/v2.15.0/README.md)). Status: named in the curriculum, in "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)".
- **KubeLinter** checks Kubernetes YAML files, Helm charts and Kustomize manifests "with a focus on production readiness and security" ([README](https://github.com/stackrox/kube-linter/blob/v0.8.3/README.md)). Status: named in the curriculum, in the same line as Kubesec.
- **Trivy** scans container images, filesystems, Git repositories, virtual machine images and Kubernetes for known vulnerabilities (CVEs), misconfigurations, secrets and licenses ([README](https://github.com/aquasecurity/trivy/blob/v0.77.0/README.md)). Trivy Operator runs the scans inside a cluster. Status: in the book, not in the curriculum.
- **bom** creates, views and transforms Software Bills of Materials in SPDX ([README](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/README.md)). Status: on the allowed docs list. The curriculum line names no tool: "Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories)".
- **cosign** signs container images and other artifacts, and stores the signature in an OCI registry ([README](https://github.com/sigstore/cosign/blob/v3.1.7/README.md)). In the cluster, the Sigstore `policy-controller` is an admission controller that validates "signatures and attestations on container images" ([README](https://github.com/sigstore/policy-controller/blob/v0.15.1/README.md)). It checks only namespaces labelled `policy.sigstore.dev/include: "true"`. Status: implied by the curriculum: "Secure your supply chain (permitted registries, sign and validate artifacts, etc.)".

### At admission

One tool of the series sits in the API server's admission chain, where a request can still be refused. A webhook's refusal has the first form below (here Gatekeeper's), and one from the built-in Pod Security Admission has the second:

```text
admission webhook "validation.gatekeeper.sh" denied the request: <message>
pods "<name>" is forbidden: violates PodSecurity "<level>:<version>": <detail>
```

- **OPA Gatekeeper** is "a validating and mutating webhook that enforces CRD-based policies executed by Open Policy Agent" ([introduction](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/intro.md)). Its [deploy manifest](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/deploy/gatekeeper.yaml) registers that webhook with `failurePolicy: Ignore`, so a request it does not answer is admitted. Its audit reports resources that already violate a policy. Status: in the book, not in the curriculum.

Kubernetes also validates without a webhook: `ValidatingAdmissionPolicy`, stable since v1.30, is "a declarative, in-process alternative to validating admission webhooks" with rules in the Common Expression Language (CEL) ([documentation](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/)).

### On the node's kernel

Four tools stand between a container and the host kernel. The first two restrict a container that shares the host kernel, and one curriculum line names both: "Appropriately use kernel hardening tools such as AppArmor, seccomp". The other two put something between the container and that kernel, and a pod asks for them through the built-in `RuntimeClass` (`runtimeClassName`). If the `RuntimeClass` does not exist or the container runtime cannot run its handler, the pod enters the `Failed` phase.

- **AppArmor** is a Mandatory Access Control mechanism built on the kernel's Linux Security Module framework ([README](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/README.md)). It confines a process to a profile, and a pod asks for one in `securityContext.appArmorProfile`. Status: named in the curriculum.
- **seccomp** is the kernel's syscall filter. A profile sets a default action and the syscalls that get a different one, and a pod asks for a profile in `securityContext.seccompProfile`. Status: named in the curriculum. [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/) covers the field, the `RuntimeDefault` profile, `Localhost` profiles and the Security Profiles Operator.
- **gVisor** is "an application kernel" written in Go that runs in user space and implements a Linux-like interface. Its low-level runtime is `runsc`. Its [README](https://github.com/google/gvisor/blob/release-20261228.0/README.md) says it is "not a syscall filter" and "not a VM in the everyday sense of the term". Status: implied by the curriculum: "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)".
- **Kata Containers** runs containers in "lightweight Virtual Machines (VMs) that feel and perform like containers" ([README](https://github.com/kata-containers/kata-containers/blob/4.5.0/README.md)). Status: implied by the curriculum, by the same line as gVisor.

Three of the sixteen work on syscalls: seccomp filters them, gVisor intercepts them and Falco [observes them](/blog/inside-falco/#from-a-syscall-to-an-alert).

### On the network

Two tools encrypt traffic between pods, and one curriculum line names both: "Implement Pod-to-Pod encryption (Cilium, Istio)". They do not encrypt the same stretch of the path.

- **Cilium** is a networking, observability and security project with an eBPF dataplane. Its transparent encryption covers traffic between Cilium-managed endpoints "using IPsec, WireGuard®, or ztunnel" ([documentation](https://docs.cilium.io/en/v1.20/security/network/encryption/)). [WireGuard](https://docs.cilium.io/en/v1.20/security/network/encryption-wireguard/) and [IPsec](https://docs.cilium.io/en/v1.20/security/network/encryption-ipsec/) encrypt between nodes: "Packets are not encrypted when they are destined to the same node from which they were sent." Neither is the mutual TLS the v1.29 line asked for. The [ztunnel](https://docs.cilium.io/en/v1.20/security/network/encryption-ztunnel/) mode is "transparent Layer 4 mTLS", enrolled per namespace, and beta at `v1.20.6`. Status: named in the curriculum, and on the allowed docs list.
- **Istio** is a service mesh. Its Envoy sidecars set up mutual TLS between workloads ([security concepts](https://istio.io/v1.32/docs/concepts/security/)). In ambient mode, ztunnel provides "secure connectivity" without sidecars ([README](https://github.com/istio/istio/blob/1.32.2/README.md)). A peer authentication policy sets the mode: `PERMISSIVE`, `STRICT` or `DISABLE`. Mesh-wide policies with an unset mode "use the `PERMISSIVE` mode by default", in which "Workloads accept both mutual TLS and plain text traffic". Only `STRICT` refuses plain text. Status: named in the curriculum, and on the allowed docs list.

### At run time

Three tools work on what is already running: one watches syscalls, one checks node and control plane configuration, one issues identities.

- **Falco** is "a kernel monitoring and detection agent that observes events, such as syscalls, based on custom rules" ([README](https://github.com/falcosecurity/falco/blob/0.45.2/README.md)). It alerts and blocks nothing. Status: on the allowed docs list. The curriculum line names no tool: "Perform behavioral analytics to detect malicious activities". [Inside Falco](/blog/inside-falco/) covers the drivers, the rule language, the default rules and the outputs.
- **kube-bench** runs the checks of the CIS Kubernetes Benchmark against a cluster's components ([README](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/README.md)). It reads a node's processes and config files, so as a pod it needs the host's PID namespace and host directories. Status: implied by the curriculum: "Use CIS benchmark to review the security configuration of Kubernetes components (etcd, kubelet, kubedns, kubeapi)".
- **SPIFFE and SPIRE** give a workload an identity. SPIFFE is the set of standards ([README](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/README.md)): the SPIFFE ID, the document that carries it (an SVID) and the Workload API that hands it out. SPIRE, the reference implementation, attests nodes and workloads and issues SVIDs ([README](https://github.com/spiffe/spire/blob/v1.17.0/README.md)). Status: my addition.

## What Kubernetes ships itself

No tool of this series answers eighteen of the 26 lines. Kubernetes answers most of them itself, and the series leaves those parts out.

- **Cluster Setup**
  - "Use Network security policies to restrict cluster level access": `NetworkPolicy`. The API is built in and the enforcement is not: a policy "without a controller that implements it will have no effect".
  - "Properly set up Ingress objects with TLS": `Ingress`, an API without a built-in controller. ingress-nginx is on the allowed docs list and not in this series. The Kubernetes project [announced](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) in November 2025 that maintenance would stop in March 2026.
  - "Protect node metadata and endpoints": a `NetworkPolicy` in front of the cloud's metadata API, by default "accessible by pods running on an instance" ([Securing a Cluster](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/securing-a-cluster/)), and the kubelet flags `--anonymous-auth=false` and `--authorization-mode=Webhook`. Without them the kubelet's endpoint allows anonymous requests. kubeadm's kubelet configuration has both settings.
  - "Verify platform binaries before deploying": `sha256sum --check`, or `cosign verify-blob` against the release signature.
- **Cluster Hardening**
  - "Use Role Based Access Controls to minimize exposure": RBAC.
  - "Exercise caution in using service accounts e.g. disable defaults, minimize permissions on newly created ones": `ServiceAccount` objects and RBAC.
  - "Restrict access to Kubernetes API": authentication, authorization and admission control ([Controlling Access to the Kubernetes API](https://v1-37.docs.kubernetes.io/docs/concepts/security/controlling-access/)).
  - "Upgrade Kubernetes to avoid vulnerabilities": `kubeadm upgrade`.
- **System Hardening**
  - "Minimize host OS footprint (reduce attack surface)" and "Minimize external access to the network": the host's own tooling, not Kubernetes.
  - "Using least-privilege identity and access management" ("Minimize IAM roles" in v1.29): not Kubernetes either. Securing a Cluster says to "limit permissions given to instance credentials".
- **Minimize Microservice Vulnerabilities**
  - "Use appropriate pod security standards": Pod Security Admission, built in. The default level is `privileged`, so a namespace without the label `pod-security.kubernetes.io/enforce` rejects nothing.
  - "Manage kubernetes secrets": encryption at rest. Without `--encryption-provider-config`, "the API server stores plain-text representations of resources into etcd".
- **Supply Chain Security**
  - "Minimize base image footprint": nothing built in. The security checklist says an image "should contain the bare minimum to run the program they package".
  - "permitted registries", in the line quoted at cosign: `ImagePolicyWebhook`.
- **Monitoring, Logging and Runtime Security**
  - "Detect threats within physical infrastructure, apps, networks, data, users and workloads" and "Investigate and identify phases of attack and bad actors within the environment": no tool named and nothing built in. Falco's alerts and the audit log are the evidence at hand, which is my reading.
  - "Ensure immutability of containers at runtime": `securityContext`, where `readOnlyRootFilesystem` mounts the container's root filesystem read-only.
  - "Use Kubernetes audit logs to monitor access": the audit log, off without `--audit-policy-file`. Falco can evaluate rules on the same events ([Kubernetes audit events](/blog/inside-falco/#kubernetes-audit-events)).

## What is not in the curriculum

Four of the sixteen tools have no line in the curriculum v1.37 and no entry on the allowed docs list. Three of them are in the book:

- **OPA Gatekeeper.** OPA was once named. The files kept as v1.19 to v1.24 read "Setup appropriate OS level security domains e.g. using PSP, OPA, security contexts", and the v1.26 file dropped the examples.
- **Hadolint.** The v1.29 static analysis line gave "docker files" as an example, and the v1.37 line does not.
- **Trivy.** "Scan images for known vulnerabilities" was a line of its own in v1.29. The v1.37 static analysis line says "user workloads and container images", and the two tools it names read manifests. Of the sixteen, only Trivy scans an image for vulnerabilities.

A production cluster still has the gaps they close. The security checklist asks that "Container images are regularly scanned during creation and in deployment", and that pod security is enforced by Pod Security Admission "or/and a webhook admission controller".

SPIFFE and SPIRE are my addition, for secretless authentication. The curriculum's line is "Manage kubernetes secrets", and SPIRE's README describes the other route: with an identity SPIRE issued, a workload can "securely authenticate to a secret store, a database, or a cloud provider service".

## Where each reader goes next

Each reader has a place to start in one of the two published posts:

- **Platform teams.** Put detection in place before any enforcement, with the tool that alerts and blocks nothing: [Inside Falco](/blog/inside-falco/).
- **CKS candidates.** Start with the six tools the curriculum names, and with the one that has its post: [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/).
- **Application teams.** Check what a container gets when its pod sets no seccomp profile, which is no filter unless the kubelet's `seccompDefault` setting is on: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).

On 2026-12-28 I read the CKS curriculum v1.37 and its earlier versions at commit `1e0dae4` of `cncf/curriculum`, the Resources Allowed page, the candidate instructions and the FAQ. Kubernetes statements come from the v1.37 documentation and the `v1.37.4` source. Each tool's description was read at the tag in its link, and SPIFFE at commit `14c9d4f`. Nothing here was run on a Kubernetes cluster for this post. The only commands run were `sha256sum`, `pdftotext`, `pdfinfo`, `diff`, `comm` and text filters on the curriculum PDFs and their text. If a status here is out of date, I'd like to hear about it in `#sig-security` on Kubernetes Slack.
