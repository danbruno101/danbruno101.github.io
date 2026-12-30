---
title: "Sixteen security tools around Kubernetes, and where the CKS exam puts them"
description: "A map of sixteen security tools that sit around Kubernetes: what each one does, where it acts between a Dockerfile and a running pod, and its status against the Certified Kubernetes Security Specialist (CKS) curriculum v1.37, the list of documentation allowed in the exam and what changed since v1.29."
pubDate: 2026-11-02
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 0
---

Install Kubernetes v1.37 with `kubeadm`, add a CNI plugin and create a Deployment from a public image. The pod runs. Nobody checked who built the image. No filter limits which syscalls its process can make. What it sends to a pod on another node may cross the network in plain text, and if the process starts doing something else tomorrow, nothing records it.

None of that is a bug. Kubernetes ships the hooks: a field for a seccomp profile, an admission chain, a CNI interface, an audit policy. A setting, a kernel feature or a separate project fills each one.

The Certified Kubernetes Security Specialist (CKS) curriculum is a list of those gaps, and it names few of the tools that close them. It names AppArmor, seccomp, Cilium, Istio, Kubesec and KubeLinter, and it uses the terms "CIS benchmark" and "SBOM". Falco and bom are not in the curriculum, and both are on the list of documentation a candidate may open during the exam (the allowed docs list).

The four gaps in that first paragraph are defaults:

- **The image.** The built-in admission plugin that could ask about it, `ImagePolicyWebhook`, "is disabled by default" and needs a backend webhook that the cluster's owner runs ([admission controllers](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)).
- **Syscalls.** A pod that sets no seccomp profile runs as `Unconfined` unless the kubelet's `seccompDefault` setting is on ([seccomp tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/)).
- **Traffic between nodes.** It is encrypted only if the application, the CNI plugin or a service mesh does it. "Not all CNI plugins provide encryption in transit" ([security checklist](https://v1-37.docs.kubernetes.io/docs/concepts/security/security-checklist/)).
- **What the process does.** The audit log covers only requests to `kube-apiserver`, and without `--audit-policy-file` "no events are logged" ([auditing](https://v1-37.docs.kubernetes.io/docs/tasks/debug/debug-cluster/audit/)).

This is the first post in a series of seventeen. The other sixteen take one tool each, in the order of the curriculum's domains. SPIFFE and SPIRE, my addition, come last. Each entry below links its post. The series started from a book, "Certified Kubernetes Security Specialist (CKS) Study Guide" by Benjamin Muschko (O'Reilly, 2023).

This post is written for three readers:

- **Platform teams** who install, tune and debug these tools in production: the map shows which gap each tool closes, and which ones Kubernetes closes itself.
- **CKS candidates** who have to finish a task in a terminal with only the allowed documentation open: each of the 26 curriculum lines is mapped to what answers it.
- **Application teams** whose workload one of these tools blocks or flags: the stage a tool acts at says what it read and what its refusal looks like.

## The curriculum as it is

The curriculum is one PDF in [`cncf/curriculum`](https://github.com/cncf/curriculum). The repo's README lists the CKS curriculum as v1.37. The Linux Foundation's [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say the same of the exam: "The CKS environment is currently running Kubernetes v1.37." Kubernetes `v1.38.0` is out. The [FAQ](https://docs.linuxfoundation.org/tc-docs/certification/faq-cka-ckad-cks) says the environment follows a new minor "within approximately 4 to 8 weeks of the K8s release date".

The candidate instructions and the FAQ give the frame: two hours, 15 to 20 performance-based tasks on a Linux command line, a pass mark of 67%, and the CKA passed first. Each task is done on a host reached with `ssh`, where `sudo -i` gives elevated privileges. Those SSH hosts have `kubectl`, `yq`, `curl`, `wget` and `man` pre-installed, and the base system has none of them. This series describes the curriculum and those public pages, and no exam task.

The curriculum has six domains and 26 competencies:

![Bar chart of the six domains of the CKS curriculum v1.37, with the tools of this series under each. Cluster Setup, 15%, five competencies: kube-bench. Cluster Hardening, 15%, four competencies: built-ins only. System Hardening, 10%, four competencies: AppArmor and seccomp. Minimize Microservice Vulnerabilities, 20%, four competencies: gVisor, Kata Containers, Cilium, Istio and OPA Gatekeeper. Supply Chain Security, 20%, four competencies: Hadolint, Kubesec, KubeLinter, Trivy, bom and cosign. Monitoring, Logging and Runtime Security, 20%, five competencies: Falco. SPIFFE and SPIRE are in no domain.](./images/cks-tools-domain-weights.svg)

*The six domains of the curriculum v1.37 by weight, with the tools of this series.*

Eleven of the sixteen tools sit in two domains, Minimize Microservice Vulnerabilities and Supply Chain Security, and Cluster Hardening has none.

Each of the 26 lines is mapped below. Eight are quoted at the tool that answers them. For the other eighteen no tool of the series is the main answer: [What Kubernetes ships itself](#what-kubernetes-ships-itself).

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

etcd is not a tool of this series: the curriculum names it as a component to review.

The page adds "Task-specific documentation provided in the Quick Reference box", which "may include links to the official Kubernetes documentation or other resources that might be needed to solve a task". Documents and packages of the distribution are allowed too.

Twelve of the sixteen tools have no entry on the list. For five of them a page under `kubernetes.io/docs/` does the job:

- **AppArmor and seccomp**: the [AppArmor tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/apparmor/), the [seccomp tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/) and the reference [Seccomp and Kubernetes](https://v1-37.docs.kubernetes.io/docs/reference/node/seccomp/).
- **gVisor and Kata Containers**: [Runtime Class](https://v1-37.docs.kubernetes.io/docs/concepts/containers/runtime-class/), for `handler` and `runtimeClassName`, and "Sandboxing containers" in [Multi-tenancy](https://v1-37.docs.kubernetes.io/docs/concepts/security/multi-tenancy/).
- **cosign**: [Verify Signed Kubernetes Artifacts](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/verify-signed-artifacts/), which verifies release binaries and images with `cosign` and names the Sigstore `policy-controller`.

Of the 33 `kubernetes.io` pages read for this post, one names OPA Gatekeeper ([Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/)) and one names SPIFFE, not SPIRE ([Service Accounts](https://v1-37.docs.kubernetes.io/docs/concepts/security/service-accounts/)), each in a link that leaves the list. None names the other five: Kubesec and KubeLinter, both named in the curriculum, kube-bench, Hadolint and Trivy.

### What changed since v1.29

Study material written for v1.29 or earlier describes a different curriculum. The weights of two domains swapped: Cluster Setup went from 10% to 15% and System Hardening from 15% to 10%. The competencies went from 28 to 26: fourteen of the 28 were reworded or dropped, and one line is new.

![Seven pairs of curriculum lines, v1.29 on the left and v1.37 on the right. One: Use container runtime sandboxes in multi-tenant environments (e.g. gvisor, kata containers) became Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.), so gVisor and Kata Containers went from named to implied. Two: Implement pod to pod encryption by use of mTLS became Implement Pod-to-Pod encryption (Cilium, Istio). Three: Use static analysis of user workloads (e.g. kubernetes resources, docker files) became Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter), which names two tools and adds container images. Four: Scan images for known vulnerabilities has no line of its own in v1.37. Five: Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories) is new in v1.37. Six: Secure your supply chain: whitelist allowed image registries, sign and validate images became Secure your supply chain (permitted registries, sign and validate artifacts, etc.). Seven: Perform behavioral analytics of syscall process and file activities at the host and container level to detect malicious activities became Perform behavioral analytics to detect malicious activities.](./images/cks-tools-curriculum-v1-29-to-v1-37.svg)

*The seven changes that name or drop a tool. Pairing an old line with a new one is my reading.*

The repo keeps earlier PDFs in `old-versions/`, and their checksums date the change. This was run for this post on the files at commit `1e0dae4` (`CKS_Curriculum_current.pdf` is the repo's `CKS_Curriculum.pdf`):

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

The current PDF is byte for byte the file kept as v1.33 and v1.34, so the competencies have not changed since v1.33. `old-versions/` has no `CKS_Curriculum_v1.30.pdf`, so the rewrite first shows in the file kept as v1.31. Its PDF metadata says it was last modified on 2024-05-20. Its text differs from today's in one line: "Implement Pod-to-Pod encryption using Cilium". The v1.33 file changed it to "(Cilium, Istio)".

## Where each tool acts

The sixteen tools act in five places between a `Dockerfile` and a running pod. Each tool carries one status: the first in this list that applies to it.

- **named in the curriculum**
- **on the allowed docs list**
- **implied by the curriculum**: a line asks for what the tool does and names none, and the entry quotes it
- **in the book, not in the curriculum**
- **my addition**

Cilium and Istio are the exception and carry the first two.

![Sixteen tools in five columns, in the order a workload passes them, each with its status. Build time: Hadolint (book only), Kubesec (named), KubeLinter (named), Trivy (book only), bom (allowed docs), cosign (implied). Admission: OPA Gatekeeper (book only), and a note that the Sigstore policy-controller checks cosign signatures here. The node's kernel: AppArmor (named), seccomp (named), gVisor (implied), Kata Containers (implied). The network: Cilium and Istio (both named, allowed docs). Run time: Falco (allowed docs), kube-bench (implied), SPIFFE and SPIRE (my addition), and a note that Trivy Operator runs Trivy in the cluster. A legend gives each status in full.](./images/cks-tools-where-each-acts.svg)

*Where each tool acts, and its status.*

### At build time

Six command-line tools run before the cluster sees the workload. A failed check in Hadolint or KubeLinter is a failure exit code in a CI job.

- **Hadolint** lints a `Dockerfile`. It applies its rules and runs ShellCheck on the shell code inside `RUN` instructions ([README](https://github.com/hadolint/hadolint/blob/v2.18.0/README.md)). Status: in the book, not in the curriculum. [Inside Hadolint](/blog/inside-hadolint/) covers the rules, the configuration and the exit code.
- **Kubesec** scans a Kubernetes manifest and prints "a security score and a detailed analysis of your resource" ([README](https://github.com/controlplaneio/kubesec/blob/v2.15.0/README.md)). Status: named in the curriculum, in "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)". [Inside Kubesec](/blog/inside-kubesec/) covers the 30 rules, the report and what a score means.
- **KubeLinter** checks Kubernetes YAML files, Helm charts and Kustomize manifests "with a focus on production readiness and security" ([README](https://github.com/stackrox/kube-linter/blob/v0.8.3/README.md)). Status: named in the curriculum, in the same line as Kubesec. [Inside KubeLinter](/blog/inside-kubelinter/) covers the 63 checks, custom checks and the runs that pass without linting anything.
- **Trivy** scans container images, filesystems, Git repositories, virtual machine images and Kubernetes for known vulnerabilities (CVEs), misconfigurations, secrets and licenses ([README](https://github.com/aquasecurity/trivy/blob/v0.77.0/README.md)). Trivy Operator runs the scans inside a cluster. Status: in the book, not in the curriculum. [Inside Trivy](/blog/inside-trivy/) covers one image scan, the vulnerability database, the filters and Trivy Operator.
- **bom** creates, views and transforms Software Bills of Materials in SPDX ([README](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/README.md)). Status: on the allowed docs list. The curriculum line names no tool: "Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories)". [Inside bom](/blog/inside-bom/) covers the document it writes and the SBOM of a Kubernetes release.
- **cosign** signs container images and other artifacts, and stores the signature in an OCI registry ([README](https://github.com/sigstore/cosign/blob/v3.1.7/README.md)). In the cluster, the Sigstore `policy-controller` is an admission controller that validates "signatures and attestations on container images" ([README](https://github.com/sigstore/policy-controller/blob/v0.15.1/README.md)). It checks only namespaces labelled `policy.sigstore.dev/include: "true"`. Status: implied by the curriculum: "Secure your supply chain (permitted registries, sign and validate artifacts, etc.)". [Inside cosign](/blog/inside-cosign/) covers key-pair and keyless signing, attestations, and why `policy-controller` `v0.15.1` does not find a cosign `v3.1.7` signature by default.

### At admission

One tool of the series is built for general policy in the API server's admission chain, where a request can still be refused. The Sigstore `policy-controller`, listed at cosign above, is a second webhook there, for signatures and attestations. A webhook's refusal has the first form below (here Gatekeeper's), and one from the built-in Pod Security Admission has the second:

```text
admission webhook "validation.gatekeeper.sh" denied the request: <message>
pods "<name>" is forbidden: violates PodSecurity "<level>:<version>": <detail>
```

- **OPA Gatekeeper** is "a validating and mutating webhook that enforces CRD-based policies executed by Open Policy Agent" ([introduction](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/intro.md)). Its [deploy manifest](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/deploy/gatekeeper.yaml) registers that webhook with `failurePolicy: Ignore`, so a request it does not answer is admitted. For a template written in CEL it also generates a `ValidatingAdmissionPolicy`, and the refusal then comes from the API server and names no webhook. Its audit reports resources that already violate a policy. Status: in the book, not in the curriculum. [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/) covers the webhooks, templates and constraints, and the audit.

### On the node's kernel

Four tools stand between a container and the host kernel. Two of them act on syscalls, and so does Falco at run time: seccomp filters them, gVisor intercepts them and Falco [observes them](/blog/inside-falco/#from-a-syscall-to-an-alert).

The first two restrict a container that shares the host kernel. One curriculum line names both: "Appropriately use kernel hardening tools such as AppArmor, seccomp". The other two put something between the container and that kernel. A pod asks for them through the built-in `RuntimeClass` (`runtimeClassName`). A pod that names a `RuntimeClass` that does not exist is refused at admission. When the container runtime has no such handler, the pod gets a `FailedCreatePodSandBox` event ([RuntimeClass, from the object to the handler](/blog/inside-gvisor/#runtimeclass-from-the-object-to-the-handler)).

- **AppArmor** is a Mandatory Access Control mechanism built on the kernel's Linux Security Module framework ([README](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/README.md)). It confines a process to a profile, and a pod asks for one in `securityContext.appArmorProfile`. Status: named in the curriculum. [Inside AppArmor on Kubernetes](/blog/inside-apparmor-on-kubernetes/) covers the profile language, loading a profile and containerd's default.
- **seccomp** is the kernel's syscall filter. A profile sets a default action and the syscalls that get a different one, and a pod asks for a profile in `securityContext.seccompProfile`. Status: named in the curriculum. [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/) covers the field, the `RuntimeDefault` profile, `Localhost` profiles and the Security Profiles Operator.
- **gVisor** is "an application kernel" written in Go that runs in user space and implements a Linux-like interface. Its low-level runtime is `runsc`. Its [README](https://github.com/gvisor/gvisor/blob/release-20261228.0/README.md) says it is "not a syscall filter" and "not a VM in the everyday sense of the term". Status: implied by the curriculum: "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)". [Inside gVisor](/blog/inside-gvisor/) covers the Sentry, the syscalls it implements and `RuntimeClass`.
- **Kata Containers** runs containers in "lightweight Virtual Machines (VMs) that feel and perform like containers" ([README](https://github.com/kata-containers/kata-containers/blob/4.5.0/README.md)). Status: implied by the curriculum, by the same line as gVisor. [Inside Kata Containers](/blog/inside-kata-containers/) covers the virtual machine, how it is sized and how it compares with gVisor.

### On the network

Two tools encrypt traffic between pods, and one curriculum line names both: "Implement Pod-to-Pod encryption (Cilium, Istio)". They do not encrypt the same stretch of the path.

- **Cilium** is a networking, observability and security project with an eBPF dataplane. Its transparent encryption covers traffic between Cilium-managed endpoints "using IPsec, WireGuard®, or ztunnel" ([documentation](https://docs.cilium.io/en/v1.20/security/network/encryption/)). [WireGuard](https://docs.cilium.io/en/v1.20/security/network/encryption-wireguard/) and [IPsec](https://docs.cilium.io/en/v1.20/security/network/encryption-ipsec/) encrypt between nodes: "Packets are not encrypted when they are destined to the same node from which they were sent." Neither is the mutual TLS the v1.29 line asked for. The [ztunnel](https://docs.cilium.io/en/v1.20/security/network/encryption-ztunnel/) mode is "transparent Layer 4 mTLS", enrolled per namespace, and beta at `v1.20.6`. Status: named in the curriculum, and on the allowed docs list. [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/) covers the three modes, the keys and what stays in plain text.
- **Istio** is a service mesh. Its Envoy sidecars set up mutual TLS between workloads ([security concepts](https://istio.io/v1.32/docs/concepts/security/)). In ambient mode, ztunnel provides "secure connectivity" without sidecars ([README](https://github.com/istio/istio/blob/1.32.2/README.md)). A peer authentication policy sets the mode: `PERMISSIVE`, `STRICT`, `DISABLE`, or `UNSET` to inherit it. Mesh-wide policies with an unset mode "use the `PERMISSIVE` mode by default", in which "Workloads accept both mutual TLS and plain text traffic". Only `STRICT` refuses plain text. Status: named in the curriculum, and on the allowed docs list. [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/) covers both data planes, the certificates and the policies.

### At run time

Three tools work on what is already running.

- **Falco** is "a kernel monitoring and detection agent that observes events, such as syscalls, based on custom rules" ([README](https://github.com/falcosecurity/falco/blob/0.45.2/README.md)). It alerts and blocks nothing. Status: on the allowed docs list. The curriculum line names no tool: "Perform behavioral analytics to detect malicious activities". [Inside Falco](/blog/inside-falco/) covers the drivers, the rule language, the default rules and the outputs.
- **kube-bench** runs the checks of the CIS Kubernetes Benchmark against a cluster's components ([README](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/README.md)). It reads a node's processes and config files, so as a pod it needs the host's PID namespace and host directories. Status: implied by the curriculum: "Use CIS benchmark to review the security configuration of Kubernetes components (etcd, kubelet, kubedns, kubeapi)". [Inside kube-bench](/blog/inside-kube-bench/) covers how it picks a benchmark, what a check reads and how to read the report.
- **SPIFFE and SPIRE** give a workload an identity. SPIFFE is the set of standards ([README](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/README.md)): the SPIFFE ID, the document that carries it (an SVID) and the Workload API that hands it out. SPIRE, the reference implementation, attests nodes and workloads and issues SVIDs ([README](https://github.com/spiffe/spire/blob/v1.17.0/README.md)). Status: my addition. [Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/) covers attestation, SVIDs and how a pod gets one.

## What Kubernetes ships itself

For eighteen of the 26 lines, no tool of this series is the main answer. Kubernetes answers most of them. The host, the cloud platform or nothing built in answers the rest, and each entry starts with what answers the line.

- **Cluster Setup**
  - **`NetworkPolicy`**: "Use Network security policies to restrict cluster level access". The API is built in and the enforcement is not: a policy "without a controller that implements it will have no effect".
  - **`Ingress`**: "Properly set up Ingress objects with TLS". The API has no built-in controller. ingress-nginx is on the allowed docs list and not in this series. The Kubernetes project [announced](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) in November 2025 that maintenance would stop in March 2026.
  - **Two built-ins**: "Protect node metadata and endpoints".
    - A `NetworkPolicy` in front of the cloud's metadata API, by default "accessible by pods running on an instance" ([Securing a Cluster](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/securing-a-cluster/)).
    - The kubelet flags `--anonymous-auth=false` and `--authorization-mode=Webhook`. Without them the kubelet's endpoint allows anonymous requests. kubeadm's kubelet configuration has both settings.
  - **The host's `sha256sum --check`**, or `cosign verify-blob` against the release signature: "Verify platform binaries before deploying".
- **Cluster Hardening**
  - **RBAC**: "Use Role Based Access Controls to minimize exposure".
  - **`ServiceAccount` objects and RBAC**: "Exercise caution in using service accounts e.g. disable defaults, minimize permissions on newly created ones".
  - **Authentication, authorization and admission control**: "Restrict access to Kubernetes API" ([Controlling Access to the Kubernetes API](https://v1-37.docs.kubernetes.io/docs/concepts/security/controlling-access/)).
  - **`kubeadm upgrade`**: "Upgrade Kubernetes to avoid vulnerabilities".
- **System Hardening**
  - **The host's own tooling**: "Minimize host OS footprint (reduce attack surface)" and "Minimize external access to the network".
  - **The cloud platform**: "Using least-privilege identity and access management" ("Minimize IAM roles" in v1.29). Securing a Cluster says to "limit permissions given to instance credentials".
- **Minimize Microservice Vulnerabilities**
  - **Pod Security Admission**: "Use appropriate pod security standards". The default level is `privileged`, so a namespace without the label `pod-security.kubernetes.io/enforce` rejects nothing.
  - **`ValidatingAdmissionPolicy`**: listed for completeness, with no curriculum line of its own. Stable since v1.30, it is "a declarative, in-process alternative to validating admission webhooks" with rules in the Common Expression Language (CEL) ([documentation](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/)).
  - **Encryption at rest**: "Manage kubernetes secrets". Without `--encryption-provider-config`, "the API server stores plain-text representations of resources into etcd".
- **Supply Chain Security**
  - **Nothing built in**: "Minimize base image footprint". The security checklist says an image "should contain the bare minimum to run the program they package".
  - **`ImagePolicyWebhook`**: the "permitted registries" part of the supply chain line that the cosign entry quotes.
- **Monitoring, Logging and Runtime Security**
  - **Nothing built in, and no tool named**: "Detect threats within physical infrastructure, apps, networks, data, users and workloads" and "Investigate and identify phases of attack and bad actors within the environment". Falco's alerts and the audit log are the evidence at hand, which is my reading.
  - **`securityContext`**: "Ensure immutability of containers at runtime". Its `readOnlyRootFilesystem` mounts the container's root filesystem read-only.
  - **The audit log**: "Use Kubernetes audit logs to monitor access". It is off without `--audit-policy-file`. Falco can evaluate rules on the same events ([Kubernetes audit events](/blog/inside-falco/#kubernetes-audit-events)).

## What is not in the curriculum

Four of the sixteen tools have no line in the curriculum v1.37 and no entry on the allowed docs list. Three of them are in the book:

- **OPA Gatekeeper.** OPA was once named. The files kept as v1.19 to v1.24 read "Setup appropriate OS level security domains e.g. using PSP, OPA, security contexts", and the v1.26 file dropped the examples.
- **Hadolint.** The v1.29 static analysis line gave "docker files" as an example, and the v1.37 line does not.
- **Trivy.** "Scan images for known vulnerabilities" was a line of its own in v1.29. The v1.37 static analysis line says "user workloads and container images", and the two tools it names read manifests. Of the sixteen, only Trivy scans an image for vulnerabilities.

A production cluster still has the gaps they close. The security checklist asks that "Container images are regularly scanned during creation and in deployment", and that pod security is enforced by Pod Security Admission "or/and a webhook admission controller".

SPIFFE and SPIRE are my addition, for secretless authentication. The curriculum's line is "Manage kubernetes secrets", and SPIRE's README describes the other route: with an identity SPIRE issued, a workload can "securely authenticate to a secret store, a database, or a cloud provider service".

## Where each reader goes next

Each reader has a different place to start:

- **Platform teams.** Start with the tool that observes and blocks nothing: [Inside Falco](/blog/inside-falco/).
- **CKS candidates.** Follow the series in order, which is the order of the domains. It starts at Cluster Setup: [Inside kube-bench](/blog/inside-kube-bench/).
- **Application teams.** Check what a container gets when its pod sets no seccomp profile: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).

On 2026-12-28 I read the CKS curriculum v1.37 and its earlier versions at commit `1e0dae4` of `cncf/curriculum`, the Resources Allowed page, the candidate instructions and the FAQ. Kubernetes statements come from the v1.37 documentation and the `v1.37.4` source. Each tool's description was read at the tag in its link: Hadolint `v2.18.0`, Kubesec `v2.15.0`, KubeLinter `v0.8.3`, Trivy `v0.77.0`, bom `v0.8.0`, cosign `v3.1.7`, `policy-controller` `v0.15.1`, OPA Gatekeeper `v3.24.0`, AppArmor `v5.0.2`, gVisor `release-20261228.0`, Kata Containers `4.5.0`, Cilium `v1.20.6`, Istio `1.32.2`, Falco `0.45.2`, kube-bench `v0.17.0` and SPIRE `v1.17.0`, with SPIFFE at commit `14c9d4f`. Nothing here was run on a Kubernetes cluster for this post. The only commands run were `sha256sum`, `pdftotext`, `pdfinfo`, `diff`, `comm` and text filters on the curriculum PDFs and their text. An error in the curriculum itself goes to the `cncf/curriculum` issue tracker, as its README asks. If a status here is out of date, I'd like to hear about it in `#sig-security` on Kubernetes Slack.
