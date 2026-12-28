---
title: "Sixteen security tools around Kubernetes, and where the CKS exam puts them"
description: "A map of sixteen security tools that sit around Kubernetes: what each one does, where it acts between a Dockerfile and a running pod, and its status against the Certified Kubernetes Security Specialist (CKS) curriculum v1.37, the list of documentation allowed in the exam and what changed since v1.29."
pubDate: 2026-12-28T20:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 0
---

Install Kubernetes v1.37 with `kubeadm`, add a CNI plugin and create a Deployment from a public image. The pod runs. Four things show how little was checked on the way:

- The container has no syscall filter. A pod that sets no seccomp profile runs as `Unconfined` unless the kubelet was started with `--seccomp-default` ([seccomp tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/)).
- Nothing looked at where the image came from. The built-in admission plugin for that is `ImagePolicyWebhook`. It "is disabled by default", and it hands the decision to a backend webhook that the cluster's owner has to run ([admission controllers](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)).
- Traffic to a pod on another node is encrypted only if the CNI plugin does it. The Kubernetes [security checklist](https://v1-37.docs.kubernetes.io/docs/concepts/security/security-checklist/) says "Not all CNI plugins provide encryption in transit".
- Nothing records what the process does next. The audit log covers requests to `kube-apiserver`, and only with `--audit-policy-file`: "If the flag is omitted, no events are logged" ([auditing](https://v1-37.docs.kubernetes.io/docs/tasks/debug/debug-cluster/audit/)).

None of that is a bug. Kubernetes ships the hooks: a field for a seccomp profile, an admission chain, a CNI interface, an audit policy. A kernel feature or a separate project fills each one.

The Certified Kubernetes Security Specialist (CKS) curriculum is a list of those gaps, and it names few of the tools that close them. It names AppArmor, seccomp, Cilium, Istio, Kubesec and KubeLinter, and it uses the terms "CIS benchmark" and "SBOM". Falco and bom are not in the curriculum, and both are on the list of documentation a candidate may open during the exam (the allowed docs list).

This post is a map of sixteen tools: what each one does, where it acts, and its status against the curriculum. It is the first post in a series of seventeen. The other sixteen take one tool each and are being published one at a time. Two are out: [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/) and [Inside Falco](/blog/inside-falco/).

It is written for three readers:

- **Platform teams** who install, tune and debug these tools in production. The map shows which gap each tool closes, and which gaps Kubernetes closes itself.
- **CKS candidates** who have to finish a task in a terminal with only the allowed documentation open. Every entry carries the tool's status: named in the curriculum, on the allowed docs list, implied by it, in the book only, or my addition.
- **Application teams** whose workload one of these tools blocks or flags. The stage a tool acts at says what it read: a `Dockerfile`, a manifest, an image or a running process.

## The curriculum as it is

The curriculum is one PDF in [`cncf/curriculum`](https://github.com/cncf/curriculum). The repo's README lists the CKS curriculum as v1.37. The Linux Foundation's [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say the same of the exam: "The CKS environment is currently running Kubernetes v1.37." Kubernetes `v1.38.0` is already out. The [FAQ](https://docs.linuxfoundation.org/tc-docs/certification/faq-cka-ckad-cks) says the environment "will be aligned with the most recent K8s minor version within approximately 4 to 8 weeks of the K8s release date".

The same two pages give the frame. The exam is two hours of 15 to 20 performance-based tasks on a Linux command line. The pass mark is 67%. A candidate must have passed the CKA first. This series describes the curriculum and those public pages, and no exam task.

The curriculum has six domains and 26 competencies. The weights add up to 100%:

![Bar chart of the six domains of the CKS curriculum v1.37, with the tools of this series under each. Cluster Setup, 15%, five competencies: kube-bench. Cluster Hardening, 15%, four competencies: built-ins only. System Hardening, 10%, four competencies: AppArmor and seccomp. Minimize Microservice Vulnerabilities, 20%, four competencies: gVisor, Kata Containers, Cilium, Istio and OPA Gatekeeper. Supply Chain Security, 20%, four competencies: Hadolint, Kubesec, KubeLinter, Trivy, bom and cosign. Monitoring, Logging and Runtime Security, 20%, five competencies: Falco. SPIFFE and SPIRE are in no domain.](./images/cks-tools-domain-weights.svg)

*The six domains of the curriculum v1.37 by weight, and the tools of this series in each.*

Eleven of the sixteen tools sit in two domains, Minimize Microservice Vulnerabilities and Supply Chain Security. Cluster Hardening has none: its four competencies (RBAC, service accounts, access to the API, upgrades) are done with what Kubernetes ships.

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

The page adds "Task-specific documentation provided in the Quick Reference box", which "may include links to the official Kubernetes documentation or other resources that might be needed to solve a task". Documents and packages that come with the distribution are allowed too.

Read against the curriculum, the list does not line up with the names:

- Cilium and Istio are in both.
- AppArmor and seccomp are named in the curriculum and have no entry of their own. Both have a tutorial on `kubernetes.io`, which is on the list.
- Kubesec and KubeLinter are named in the curriculum, and their documentation is not on the list.
- Falco and bom are on the list, and the curriculum names neither.

### What changed since v1.29

Study material written for v1.29 or earlier describes a different curriculum. The weights of two domains swapped: Cluster Setup went from 10% to 15% and System Hardening from 15% to 10%. The competencies went from 28 to 26: fourteen of the 28 were reworded or dropped, and one line is new.

![Seven pairs of curriculum lines, v1.29 on the left and v1.37 on the right. One: Use container runtime sandboxes in multi-tenant environments (e.g. gvisor, kata containers) became Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.), so gVisor and Kata Containers went from named to implied. Two: Implement pod to pod encryption by use of mTLS became Implement Pod-to-Pod encryption (Cilium, Istio). Three: Use static analysis of user workloads (e.g. kubernetes resources, docker files) became Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter). Four: Scan images for known vulnerabilities has no line in v1.37. Five: Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories) is new in v1.37. Six: Secure your supply chain: whitelist allowed image registries, sign and validate images became Secure your supply chain (permitted registries, sign and validate artifacts, etc.). Seven: Perform behavioral analytics of syscall process and file activities at the host and container level to detect malicious activities became Perform behavioral analytics to detect malicious activities.](./images/cks-tools-curriculum-v1-29-to-v1-37.svg)

*The seven changes that name or drop a tool, each line quoted as printed. Pairing an old line with a new one is my reading; the curriculum does not state it.*

The repo keeps earlier PDFs in `old-versions/`, and their checksums date the change. This was run for this post on the files at commit `1e0dae4` of `cncf/curriculum`:

```text
$ sha256sum CKS_Curriculum_*.pdf | awk '{print substr($1,1,12), $2}'
a755a5680bec CKS_Curriculum_current.pdf
...
9c611cef7043 CKS_Curriculum_v1.26.pdf
9c611cef7043 CKS_Curriculum_v1.27.pdf
9c611cef7043 CKS_Curriculum_v1.28.pdf
9c611cef7043 CKS_Curriculum_v1.29.pdf
89a0333efbcc CKS_Curriculum_v1.31.pdf
89a0333efbcc CKS_Curriculum_v1.32.pdf
a755a5680bec CKS_Curriculum_v1.33.pdf
a755a5680bec CKS_Curriculum_v1.34.pdf
```

The current PDF is byte for byte the file kept as v1.33 and v1.34, so the competencies have not changed since v1.33. The rewrite first shows in the file kept as v1.31 (`old-versions/` has no `CKS_Curriculum_v1.30.pdf`). Its text differs from today's in one line: it reads "Implement Pod-to-Pod encryption using Cilium". The v1.33 file changed it to "(Cilium, Istio)".

## Where each tool acts

The Linux Foundation's FAQ describes the certification as being about "securing container-based applications and Kubernetes platforms during build, deployment and runtime". The sixteen tools spread over the same path, in five places:

![Sixteen tools in five columns, in the order a workload passes them, each with its status. Build time, reading a Dockerfile, a manifest or an image before the cluster sees it: Hadolint (in the book, not in the curriculum), Kubesec (named), KubeLinter (named), Trivy (in the book, not in the curriculum), bom (on the allowed docs list), cosign (implied). Admission, when the API server asks a webhook before it stores the object: OPA Gatekeeper (in the book, not in the curriculum). cosign signatures are checked here too, by the Sigstore policy-controller. The node's kernel, between a container and the host kernel: AppArmor (named), seccomp (named), gVisor (implied), Kata Containers (implied). The network, traffic between pods from node to node: Cilium and Istio (both named and on the allowed docs list). Run time, what is already running: Falco (on the allowed docs list), kube-bench (implied), SPIFFE and SPIRE (my addition). Trivy Operator runs Trivy in the cluster.](./images/cks-tools-where-each-acts.svg)

*Where each tool acts, and its status against the curriculum v1.37 and the allowed docs list.*

Each entry below gives what the tool does, in its own project's words where they are short, and its status. Three of the sixteen work on syscalls: seccomp filters them, gVisor implements them in its own kernel, and Falco observes them.

### At build time

Six command-line tools read a file or an image before the cluster sees it.

- **Hadolint** lints a `Dockerfile`. It parses the file into an AST, applies its rules to it, and uses ShellCheck on the Bash inside `RUN` instructions ([README](https://github.com/hadolint/hadolint/blob/v2.18.0/README.md)). Status: in the book, not in the curriculum.
- **Kubesec** scores a Kubernetes manifest. `kubesec scan` prints "a security score and a detailed analysis of your resource" ([README](https://github.com/controlplaneio/kubesec/blob/v2.15.0/README.md)). Status: named in the curriculum.
- **KubeLinter** checks Kubernetes YAML files, Helm charts and Kustomize manifests "with a focus on production readiness and security" ([README](https://github.com/stackrox/kube-linter/blob/v0.8.3/README.md)). A failed check returns a non-zero exit code. Status: named in the curriculum.
- **Trivy** is a scanner with several targets. Its [README](https://github.com/aquasecurity/trivy/blob/v0.77.0/README.md) lists container images, filesystems, Git repositories, virtual machine images and Kubernetes. In them it finds known vulnerabilities (CVEs), misconfigurations, secrets, licenses and the packages in use. Trivy Operator runs the scans inside a cluster. Status: in the book, not in the curriculum.
- **bom** creates, views and transforms Software Bills of Materials in SPDX. It "was created as part of the project to create an SBOM for the Kubernetes project" ([README](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/README.md)). Status: on the allowed docs list.
- **cosign** signs container images and other artifacts, and stores the signature in an OCI registry ([README](https://github.com/sigstore/cosign/blob/v3.1.7/README.md)). Verification can also happen in the cluster. The Sigstore `policy-controller` is an admission controller that validates "signatures and attestations on container images". Status: implied by the curriculum: "Secure your supply chain (permitted registries, sign and validate artifacts, etc.)".

### At admission

One tool sits in the API server's admission chain, where a request can still be refused.

- **OPA Gatekeeper** is "a validating and mutating webhook that enforces CRD-based policies executed by Open Policy Agent" ([introduction](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/intro.md)). Its audit also reports resources that already violate a policy. Status: in the book, not in the curriculum.

### On the node's kernel

Four tools stand between a container and the host kernel. The first two restrict a container that shares the host kernel. The other two put something between the container and that kernel, and a pod asks for them through a `RuntimeClass` (`runtimeClassName`), which is built in.

- **AppArmor** is a Mandatory Access Control mechanism built on the kernel's Linux Security Module framework ([README](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/README.md)). It confines a process to a profile, and a pod asks for one in `securityContext.appArmorProfile`. Status: named in the curriculum.
- **seccomp** is the kernel's syscall filter. A profile lists the syscalls a process may make, and a pod asks for one in `securityContext.seccompProfile`. Status: named in the curriculum. [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/) covers the field, the `RuntimeDefault` profile and `Localhost` profiles.
- **gVisor** is "an application kernel" written in Go that runs in userspace and implements a Linux-like interface. Its OCI runtime is `runsc`. Its [README](https://github.com/google/gvisor/blob/release-20261228.0/README.md) says what it is not: "not a syscall filter" and "not a VM in the everyday sense of the term". Status: implied by the curriculum: "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)".
- **Kata Containers** runs containers in "lightweight Virtual Machines (VMs) that feel and perform like containers" ([README](https://github.com/kata-containers/kata-containers/blob/4.5.0/README.md)). Status: implied by the curriculum, in the same line as gVisor: "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)".

### On the network

Two tools encrypt traffic between pods. Both are named in one curriculum line: "Implement Pod-to-Pod encryption (Cilium, Istio)".

- **Cilium** is a networking, observability and security project with an eBPF dataplane. Its transparent encryption covers traffic between Cilium-managed endpoints "using IPsec, WireGuard®, or ztunnel" ([documentation](https://docs.cilium.io/en/v1.20/security/network/encryption/)). At `v1.20.6` the ztunnel mode is marked beta. Status: named in the curriculum, and on the allowed docs list.
- **Istio** is a service mesh. Its Envoy sidecars set up mutual TLS between workloads ([security concepts](https://istio.io/v1.32/docs/concepts/security/)). A peer authentication policy sets the mode: `PERMISSIVE`, `STRICT` or `DISABLE`. In ambient mode, ztunnel provides "secure connectivity and observability for workloads without sidecar proxies" ([README](https://github.com/istio/istio/blob/1.32.2/README.md)). Status: named in the curriculum, and on the allowed docs list.

### At run time

Three tools look at what is already running. They have little else in common.

- **Falco** is "a kernel monitoring and detection agent that observes events, such as syscalls, based on custom rules" ([README](https://github.com/falcosecurity/falco/blob/0.45.2/README.md)). It detects and alerts. Status: on the allowed docs list. [Inside Falco](/blog/inside-falco/) covers the drivers, the rule language, the default rules and the outputs.
- **kube-bench** runs the checks of the CIS Kubernetes Benchmark against a cluster's components ([README](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/README.md)). It reads a node's running processes and config files, so in a pod it needs the host's PID namespace and host directories. Status: implied by the curriculum: "Use CIS benchmark to review the security configuration of Kubernetes components (etcd, kubelet, kubedns, kubeapi)".
- **SPIFFE and SPIRE** give a workload an identity. SPIFFE is the set of standards ([README](https://github.com/spiffe/spiffe/blob/14c9d4f/README.md)). It defines the SPIFFE ID, the document that carries it (an SVID) and the Workload API that hands it out. SPIRE is the reference implementation, which attests nodes and workloads and issues SVIDs ([README](https://github.com/spiffe/spire/blob/v1.17.0/README.md)). Status: my addition.

## What Kubernetes ships itself

Much of the curriculum is done with parts of Kubernetes, and the series leaves those out. Each gets one line here, with the curriculum line it answers:

- **`NetworkPolicy`** for "Use Network security policies to restrict cluster level access". The API is built in and the enforcement is not: a policy "without a controller that implements it will have no effect".
- **RBAC and `ServiceAccount` objects** for the Cluster Hardening lines on role based access control and service accounts.
- **Pod Security Admission** for "Use appropriate pod security standards". It is a built-in admission controller, applied per namespace.
- **`securityContext`** for "Ensure immutability of containers at runtime". `readOnlyRootFilesystem` mounts the container's root filesystem read-only. The same block carries the AppArmor and seccomp fields.
- **Encryption at rest** for "Manage kubernetes secrets". Without `--encryption-provider-config`, "the API server stores plain-text representations of resources into etcd".
- **Audit logs** for "Use Kubernetes audit logs to monitor access", through `--audit-policy-file`.
- **`ImagePolicyWebhook`** for the "permitted registries" in the supply chain line.
- **`kubeadm upgrade`** for "Upgrade Kubernetes to avoid vulnerabilities".
- **Ingress** for "Properly set up Ingress objects with TLS". The API is built in and the controller is not. The series leaves out ingress-nginx, which is on the allowed docs list: the Kubernetes project [announced its retirement](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) in November 2025, with best-effort maintenance until March 2026.
- **The host's own tooling** for "Minimize host OS footprint (reduce attack surface)", "Minimize external access to the network" and "Verify platform binaries before deploying".

etcd is on the allowed docs list too. The curriculum names it as a component to review, and the series treats it as one.

## What is not in the curriculum

Four of the sixteen tools have no line in the curriculum v1.37 and no entry on the allowed docs list.

The series started from a book: "Certified Kubernetes Security Specialist (CKS) Study Guide" by Benjamin Muschko (O'Reilly, 2023). Three tools are in the book, not in the curriculum:

- **OPA Gatekeeper.** OPA was once named: the curriculum files kept as v1.19 to v1.24 read "Setup appropriate OS level security domains e.g. using PSP, OPA, security contexts". The v1.26 file dropped the examples, and v1.37 opens the same domain with "Use appropriate pod security standards".
- **Hadolint.** The v1.29 line on static analysis gave "docker files" as an example. The v1.37 line gives Kubesec and KubeLinter.
- **Trivy.** "Scan images for known vulnerabilities" was a line of its own in v1.29, and v1.37 has no such line.

A production cluster still has the gaps they close. The Kubernetes security checklist asks that "Container images are regularly scanned during creation and in deployment", and that pod security is enforced by Pod Security Admission "or/and a webhook admission controller".

SPIFFE and SPIRE are my addition. They are in no CKS domain. I added them for secretless authentication. The curriculum's line is "Manage kubernetes secrets". SPIRE's README describes the other route: with an identity SPIRE issued, a workload can "securely authenticate to a secret store, a database, or a cloud provider service".

## Where each reader goes next

Two of the sixteen tool posts are published, and each reader has a reason to start with one of them:

- **Platform teams** who want detection in place before any enforcement start with the tool that detects, alerts and blocks nothing: [Inside Falco](/blog/inside-falco/).
- **CKS candidates** start with the six tools the curriculum names. One of them has its post: [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/).
- **Application teams** meet seccomp without asking for it. On a node started with `--seccomp-default`, every pod that sets no profile gets `RuntimeDefault`: [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/).

The curriculum and the Linux Foundation pages were read on 2026-12-28: the CKS curriculum v1.37 and its earlier versions at commit `1e0dae4` of `cncf/curriculum`, and the Resources Allowed, Important Instructions and FAQ pages. Kubernetes statements come from the v1.37 documentation. Each tool's description was read at the tag in its link: kube-bench `v0.17.0`, AppArmor `v5.0.2`, gVisor `release-20261228.0`, Kata Containers `4.5.0`, Cilium `v1.20.6`, Istio `1.32.2`, OPA Gatekeeper `v3.24.0`, Hadolint `v2.18.0`, Kubesec `v2.15.0`, KubeLinter `v0.8.3`, Trivy `v0.77.0`, bom `v0.8.0`, cosign `v3.1.7`, `policy-controller` `v0.15.1`, Falco `0.45.2` and SPIRE `v1.17.0`, with SPIFFE at commit `14c9d4f`. Nothing here was run on a Kubernetes cluster for this post. The only commands run were `sha256sum` and `pdftotext` on the curriculum PDFs. An error in the curriculum itself goes to the issue tracker of `cncf/curriculum`, as its README asks. If a status here is out of date, I'd like to hear about it in `#sig-security` on Kubernetes Slack.
