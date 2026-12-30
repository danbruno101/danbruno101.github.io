---
title: "What it takes to secure Kubernetes, from the Dockerfile to the running pod"
description: "Kubernetes ships the hooks for security and leaves most of them empty. This is a map of what fills them end to end: sixteen tools in five places, from the build to the running pod, what each place cannot see, and what Kubernetes covers by itself. A section at the end maps it to the CKS curriculum."
pubDate: 2026-11-02
updatedDate: 2026-12-30
series: "Kubernetes security tools and the CKS"
seriesOrder: 0
---

Install Kubernetes v1.37 with `kubeadm`, add a CNI plugin and create a Deployment from a public image. The pod runs. Nobody checked who built the image. No filter limits which syscalls its process can make. What it sends to a pod on another node may cross the network in plain text, and if the process starts doing something else tomorrow, nothing records it.

None of that is a bug. Kubernetes ships the hooks, such as an admission chain, a field for a seccomp profile and a CNI interface. A setting, a kernel feature or a separate project fills each one, and somebody has to choose it, install it and keep it working.

A workload can be checked in five places: at the build, at admission, on the node's kernel, on the network, and while it runs. Each place sees something the others cannot, so a cluster that is guarded at only one of them is open at the other four. This post is a map of those five places. It covers sixteen tools, what each one closes, what each place leaves open for the next, and what Kubernetes already does by itself.

Few clusters need all sixteen. gVisor and Kata Containers are two answers to one question, and Cilium and Istio overlap. The Kubernetes security checklist says the same of its own items: security is not "one size fits all" ([security checklist](https://v1-37.docs.kubernetes.io/docs/concepts/security/security-checklist/)).

This is the first post in a series of seventeen. The other sixteen take one tool each, and each entry below links its post. This one is written for three readers:

- **Platform teams** who install, tune and debug these tools in production: the map shows which gap each tool closes, and which ones Kubernetes closes itself.
- **Application teams** whose workload one of these tools blocks or flags: the place where a tool acts tells you what it read and what its refusal looks like.
- **Candidates for the Certified Kubernetes Security Specialist (CKS) exam**, which covers most of this ground: [the last part](#where-the-cks-fits) maps the curriculum to the tools.

## Where each tool acts

![Sixteen tools in five columns, in the order a workload passes them, each with its status. Build time: Hadolint (book only), Kubesec (named), KubeLinter (named), Trivy (book only), bom (allowed docs), cosign (implied). Admission: OPA Gatekeeper (book only), and a note that the Sigstore policy-controller checks cosign signatures here. The node's kernel: AppArmor (named), seccomp (named), gVisor (implied), Kata Containers (implied). The network: Cilium and Istio (both named, allowed docs). Run time: Falco (allowed docs), kube-bench (implied), SPIFFE and SPIRE (my addition), and a note that Trivy Operator runs Trivy in the cluster. A legend gives each status in full.](./images/cks-tools-where-each-acts.svg)

*Where each tool acts. The colors and the small labels give its status against the CKS, explained in [Where the CKS fits](#where-the-cks-fits).*

The Kubernetes documentation also follows the life of a workload, in four phases: develop, distribute, deploy and runtime ([Cloud Native Security](https://v1-37.docs.kubernetes.io/docs/concepts/security/cloud-native-security/)). The map splits the last one into kernel, network and run time, because different tools work there.

### At build time

A Dockerfile, a manifest and an image can all be read before the cluster sees them, and a mistake found here never reaches a node. Four of the six tools here look for mistakes. The other two, bom and cosign, record what is in an image and who signed it, for a later check. A failed check in Hadolint or KubeLinter is a failure exit code in a CI job.

- **Hadolint** lints a `Dockerfile`. It applies its rules and runs ShellCheck on the shell code inside `RUN` instructions ([README](https://github.com/hadolint/hadolint/blob/v2.18.0/README.md)). [Inside Hadolint](/blog/inside-hadolint/) covers the rules, the configuration and the exit code.
- **Kubesec** scans a Kubernetes manifest and prints "a security score and a detailed analysis of your resource" ([README](https://github.com/controlplaneio/kubesec/blob/v2.15.0/README.md)). [Inside Kubesec](/blog/inside-kubesec/) covers the 30 rules, the report and what a score means.
- **KubeLinter** checks Kubernetes YAML files, Helm charts and Kustomize manifests "with a focus on production readiness and security" ([README](https://github.com/stackrox/kube-linter/blob/v0.8.3/README.md)). [Inside KubeLinter](/blog/inside-kubelinter/) covers the 63 checks, custom checks and the runs that pass without linting anything.
- **Trivy** scans container images, filesystems, Git repositories, virtual machine images and Kubernetes for known vulnerabilities (CVEs), misconfigurations, secrets and licenses ([README](https://github.com/aquasecurity/trivy/blob/v0.77.0/README.md)). It is the only tool of the sixteen that scans an image for vulnerabilities. Trivy Operator runs the scans inside a cluster. [Inside Trivy](/blog/inside-trivy/) covers one image scan, the vulnerability database, the filters and Trivy Operator.
- **bom** creates, views and transforms Software Bills of Materials in SPDX ([README](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/README.md)). [Inside bom](/blog/inside-bom/) covers the document it writes and the SBOM of a Kubernetes release.
- **cosign** signs container images and other artifacts, and stores the signature in an OCI registry ([README](https://github.com/sigstore/cosign/blob/v3.1.7/README.md)). In the cluster, the Sigstore `policy-controller` is an admission controller that validates "signatures and attestations on container images" ([README](https://github.com/sigstore/policy-controller/blob/v0.15.1/README.md)). It checks only namespaces labelled `policy.sigstore.dev/include: "true"`. [Inside cosign](/blog/inside-cosign/) covers key-pair and keyless signing, attestations, and why `policy-controller` `v0.15.1` does not find a cosign `v3.1.7` signature by default.

**What the build cannot see:** a workload that did not come through it. Anyone whose RBAC role allows creating pods can start an image no pipeline ever read. RBAC decides who that is, so it comes before any tool on this map.

### At admission

Every request to create a pod through the API passes the admission chain, and it can still be refused there. By default little is. The security checklist says that without additional admission, the right to create workloads "allows direct unrestricted access to the schedulable nodes of a cluster". The built-in plugin that could ask an outside service about an image, `ImagePolicyWebhook`, "is disabled by default" and needs a backend webhook that the cluster's owner runs ([admission controllers](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)).

One tool of the series is built for general policy here. The Sigstore `policy-controller`, listed at cosign above, is a second webhook, for signatures and attestations. A webhook's refusal has the first form below (here Gatekeeper's), and one from the built-in Pod Security Admission has the second:

```text
admission webhook "validation.gatekeeper.sh" denied the request: <message>
pods "<name>" is forbidden: violates PodSecurity "<level>:<version>": <detail>
```

- **OPA Gatekeeper** is "a validating and mutating webhook that enforces CRD-based policies executed by Open Policy Agent" ([introduction](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/website/docs/intro.md)). Its [deploy manifest](https://github.com/open-policy-agent/gatekeeper/blob/v3.24.0/deploy/gatekeeper.yaml) registers that webhook with `failurePolicy: Ignore`, so a request it does not answer is admitted. For a template written in CEL it also generates a `ValidatingAdmissionPolicy`, and the refusal then comes from the API server and names no webhook. Its audit reports resources that already violate a policy. [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/) covers the webhooks, templates and constraints, and the audit.

Start with the built-in one. Pod Security Admission needs no install, only a label on the namespace. Gatekeeper is for the rules it cannot express, such as "images from this registry only".

A refusal can be easy to miss. Pod Security Admission refuses the pod and not the Deployment that creates it, so `kubectl apply` succeeds and the message is in the events of the ReplicaSet.

**What admission cannot see:** the process, and a pod that does not come through the API. A static pod starts from a file on the node, and "The API server doesn't manage these static Pods" ([API server bypass risks](https://v1-37.docs.kubernetes.io/docs/concepts/security/api-server-bypass-risks/)). What a container does after it starts is for the kernel to allow or refuse.

### On the node's kernel

Containers started by `runc` share the kernel of their node, so a syscall from any of them reaches the same code. A pod that sets no seccomp profile runs as `Unconfined` unless the kubelet's `seccompDefault` setting is on ([seccomp tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/)).

Four tools work here. AppArmor and seccomp are features of that kernel and restrict a container that shares it. gVisor and Kata Containers put something between the two: a pod asks for them through the built-in `RuntimeClass` (`runtimeClassName`). A pod that names a `RuntimeClass` that does not exist is refused at admission. When the container runtime has no such handler, the pod gets a `FailedCreatePodSandBox` event ([RuntimeClass, from the object to the handler](/blog/inside-gvisor/#runtimeclass-from-the-object-to-the-handler)).

Two of the four act on syscalls, and so does Falco at run time: seccomp filters them, gVisor intercepts them and Falco [observes them](/blog/inside-falco/#from-a-syscall-to-an-alert).

- **AppArmor** is a Mandatory Access Control mechanism built on the kernel's Linux Security Module framework ([README](https://gitlab.com/apparmor/apparmor/-/blob/v5.0.2/README.md)). It confines a process to a profile, and a pod asks for one in `securityContext.appArmorProfile`. [Inside AppArmor on Kubernetes](/blog/inside-apparmor-on-kubernetes/) covers the profile language, loading a profile and containerd's default.
- **seccomp** is the kernel's syscall filter. A profile sets a default action and the syscalls that get a different one, and a pod asks for a profile in `securityContext.seccompProfile`. [Inside seccomp on Kubernetes](/blog/inside-seccomp-on-kubernetes/) covers the field, the `RuntimeDefault` profile, `Localhost` profiles and the Security Profiles Operator.
- **gVisor** is "an application kernel" written in Go that runs in user space and implements a Linux-like interface. Its low-level runtime is `runsc`. Its [README](https://github.com/gvisor/gvisor/blob/release-20261228.0/README.md) says it is "not a syscall filter" and "not a VM in the everyday sense of the term". [Inside gVisor](/blog/inside-gvisor/) covers the Sentry, the syscalls it implements and `RuntimeClass`.
- **Kata Containers** runs containers in "lightweight Virtual Machines (VMs) that feel and perform like containers" ([README](https://github.com/kata-containers/kata-containers/blob/4.5.0/README.md)). [Inside Kata Containers](/blog/inside-kata-containers/) covers the virtual machine, how it is sized and how it compares with gVisor.

**What the node cannot see:** what happens to a packet after it leaves. A connection the kernel allows can still cross the network in plain text.

### On the network

By default every pod can reach every other pod, and Kubernetes does not encrypt what they send. The first gap has a built-in answer, `NetworkPolicy`, as long as the CNI plugin enforces it. Cilium does. The second gap needs the application, the CNI plugin, a service mesh or the network below them. "Not all CNI plugins provide encryption in transit" ([security checklist](https://v1-37.docs.kubernetes.io/docs/concepts/security/security-checklist/)). Two tools of the series encrypt traffic between pods, and they do not encrypt the same stretch of the path.

- **Cilium** is a networking, observability and security project with an eBPF dataplane. Its transparent encryption covers traffic between Cilium-managed endpoints "using IPsec, WireGuard®, or ztunnel" ([documentation](https://docs.cilium.io/en/v1.20/security/network/encryption/)). [WireGuard](https://docs.cilium.io/en/v1.20/security/network/encryption-wireguard/) and [IPsec](https://docs.cilium.io/en/v1.20/security/network/encryption-ipsec/) encrypt between nodes: "Packets are not encrypted when they are destined to the same node from which they were sent." The [ztunnel](https://docs.cilium.io/en/v1.20/security/network/encryption-ztunnel/) mode is "transparent Layer 4 mTLS", enrolled per namespace, and beta at `v1.20.6`. [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/) covers the three modes, the keys and what stays in plain text.
- **Istio** is a service mesh. Its Envoy sidecars set up mutual TLS between workloads ([security concepts](https://istio.io/v1.32/docs/concepts/security/)). In ambient mode, ztunnel provides "secure connectivity" without sidecars ([README](https://github.com/istio/istio/blob/1.32.2/README.md)). A peer authentication policy sets the mode: `PERMISSIVE`, `STRICT`, `DISABLE`, or `UNSET` to inherit it. Mesh-wide policies with an unset mode "use the `PERMISSIVE` mode by default", in which "Workloads accept both mutual TLS and plain text traffic". Only `STRICT` refuses plain text. [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/) covers both data planes, the certificates and the policies.

**What the network cannot see:** intent. A compromised pod sends its traffic over the same encrypted path as a healthy one.

### At run time

Everything so far is set before the process does anything. This place is about what it then does, on a node that may have changed since it was set up. By default Kubernetes keeps no record of that: the audit log covers only requests to `kube-apiserver`, and without `--audit-policy-file` "no events are logged" ([auditing](https://v1-37.docs.kubernetes.io/docs/tasks/debug/debug-cluster/audit/)).

Three tools work here. Falco watches the processes, kube-bench checks the configuration of the nodes, and SPIRE gives a running workload an identity that expires, in place of a long-lived password:

- **Falco** is "a kernel monitoring and detection agent that observes events, such as syscalls, based on custom rules" ([README](https://github.com/falcosecurity/falco/blob/0.45.2/README.md)). It alerts and blocks nothing. [Inside Falco](/blog/inside-falco/) covers the drivers, the rule language, the default rules and the outputs.
- **kube-bench** runs the checks of the CIS Kubernetes Benchmark against a cluster's components ([README](https://github.com/aquasecurity/kube-bench/blob/v0.17.0/README.md)). It reads a node's processes and config files, so as a pod it needs the host's PID namespace and host directories. [Inside kube-bench](/blog/inside-kube-bench/) covers how it picks a benchmark, what a check reads and how to read the report.
- **SPIFFE and SPIRE** give a workload an identity. SPIFFE is the set of standards ([README](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/README.md)): the SPIFFE ID, the document that carries it (an SVID) and the Workload API that hands it out. SPIRE, the reference implementation, attests nodes and workloads and issues SVIDs ([README](https://github.com/spiffe/spire/blob/v1.17.0/README.md)). [Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/) covers attestation, SVIDs and how a pod gets one.

**What run time leaves open:** the response. A Falco alert and a kube-bench report change nothing in the cluster until somebody, or another tool, acts on them.

## What Kubernetes ships itself

The sixteen tools are one part of the work. The other part is in Kubernetes, on the host or with the cloud provider, and most of it comes first. Several of these are off, or allow everything, until someone sets them.

- **Who can use the API**
  - **Authentication and authorization** stand in front of every request, and admission control in front of every write ([Controlling Access to the Kubernetes API](https://v1-37.docs.kubernetes.io/docs/concepts/security/controlling-access/)).
  - **RBAC** decides what each user and each `ServiceAccount` may do. A pod that does not call the API does not need a token: `automountServiceAccountToken: false`.
  - **The audit log** records requests to the API. It is off without `--audit-policy-file`. Falco can evaluate rules on the same events ([Kubernetes audit events](/blog/inside-falco/#kubernetes-audit-events)).
- **What gets in**
  - **Pod Security Admission** enforces the Pod Security Standards per namespace. The default level is `privileged`, so a namespace without the label `pod-security.kubernetes.io/enforce` rejects nothing, unless the cluster's admission configuration sets another default.
  - **`ValidatingAdmissionPolicy`**, stable since v1.30, is "a declarative, in-process alternative to validating admission webhooks" with rules in the Common Expression Language (CEL) ([documentation](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/)).
  - **`ImagePolicyWebhook`** can restrict registries, once somebody runs its backend.
- **What a container can change**
  - **`securityContext`**: its `readOnlyRootFilesystem` mounts the container's root filesystem read-only.
  - **The base image** is not Kubernetes' to choose. The security checklist says an image "should contain the bare minimum to run the program they package".
- **Who can talk to whom**
  - **`NetworkPolicy`** restricts which pods connect. The API is built in and the enforcement is not: a policy "without a controller that implements it will have no effect".
  - **`Ingress`** with TLS covers traffic from outside. The API has no built-in controller. The Kubernetes project [announced](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) in November 2025 that maintenance of ingress-nginx would stop in March 2026.
  - **The cloud's metadata API** is by default "accessible by pods running on an instance" ([Securing a Cluster](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/securing-a-cluster/)). A `NetworkPolicy` that the CNI plugin enforces can block it.
- **Secrets**
  - **Encryption at rest**: without `--encryption-provider-config`, "the API server stores plain-text representations of resources into etcd".
- **The nodes**
  - **The kubelet flags** `--anonymous-auth=false` and `--authorization-mode=Webhook`. A kubelet started without a configuration file allows anonymous requests. kubeadm's kubelet configuration has both settings.
  - **Upgrades** bring in the fixes: `kubeadm upgrade` for the control plane, then the kubelet package on each node.
  - **Release binaries** can be checked before they are installed, with `sha256sum --check` or `cosign verify-blob`.
  - **The host and the cloud platform** answer the rest: a small operating system, few open ports, and instance credentials with few permissions.

## Where the CKS fits

The Certified Kubernetes Security Specialist (CKS) is the Kubernetes security exam, and its curriculum covers most of the map above. The series started from a book about it, "Certified Kubernetes Security Specialist (CKS) Study Guide" by Benjamin Muschko (O'Reilly, 2023). The tools go further than the exam does: three of the sixteen are in the book and not in the curriculum, and SPIFFE and SPIRE are my addition.

Each tool in the diagram carries one status, the first in this list that applies to it. Cilium and Istio are the exception and carry the first two.

- **named in the curriculum**: AppArmor, seccomp, Cilium, Istio, Kubesec and KubeLinter
- **on the allowed docs list**: Falco and bom
- **implied by the curriculum**, where a line asks for what the tool does and names none: kube-bench, gVisor, Kata Containers and cosign
- **in the book, not in the curriculum**: Hadolint, Trivy and OPA Gatekeeper
- **my addition**: SPIFFE and SPIRE

### The curriculum as it is

The curriculum is one PDF in [`cncf/curriculum`](https://github.com/cncf/curriculum), listed there as v1.37. The Linux Foundation's [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) say the same of the exam: "The CKS environment is currently running Kubernetes v1.37." Kubernetes `v1.38.0` is out, and the [FAQ](https://docs.linuxfoundation.org/tc-docs/certification/faq-cka-ckad-cks) says the environment follows a new minor "within approximately 4 to 8 weeks of the K8s release date".

The exam is two hours of performance-based tasks on a Linux command line. This series describes the curriculum and those public pages, and no exam task.

![Bar chart of the six domains of the CKS curriculum v1.37, with the tools of this series under each. Cluster Setup, 15%, five competencies: kube-bench. Cluster Hardening, 15%, four competencies: built-ins only. System Hardening, 10%, four competencies: AppArmor and seccomp. Minimize Microservice Vulnerabilities, 20%, four competencies: gVisor, Kata Containers, Cilium, Istio and OPA Gatekeeper. Supply Chain Security, 20%, four competencies: Hadolint, Kubesec, KubeLinter, Trivy, bom and cosign. Monitoring, Logging and Runtime Security, 20%, five competencies: Falco. SPIFFE and SPIRE are in no domain.](./images/cks-tools-domain-weights.svg)

*The six domains of the curriculum v1.37 by weight, with the tools of this series. The chart places Hadolint, Trivy and OPA Gatekeeper in the domain closest to what they do.*

These are its 26 lines, with what answers each one:

- **Cluster Setup, 15%**
  - "Use Network security policies to restrict cluster level access": `NetworkPolicy`
  - "Use CIS benchmark to review the security configuration of Kubernetes components (etcd, kubelet, kubedns, kubeapi)": kube-bench
  - "Properly set up Ingress objects with TLS": `Ingress` and a controller
  - "Protect node metadata and endpoints": `NetworkPolicy` and the two kubelet flags
  - "Verify platform binaries before deploying": `sha256sum --check` or `cosign verify-blob`
- **Cluster Hardening, 15%**
  - "Use Role Based Access Controls to minimize exposure": RBAC
  - "Exercise caution in using service accounts e.g. disable defaults, minimize permissions on newly created ones": `ServiceAccount` objects and RBAC
  - "Restrict access to Kubernetes API": authentication, authorization and admission control
  - "Upgrade Kubernetes to avoid vulnerabilities": `kubeadm upgrade`
- **System Hardening, 10%**
  - "Minimize host OS footprint (reduce attack surface)": the host's own tooling
  - "Using least-privilege identity and access management": the cloud platform
  - "Minimize external access to the network": the host's own tooling
  - "Appropriately use kernel hardening tools such as AppArmor, seccomp": both
- **Minimize Microservice Vulnerabilities, 20%**
  - "Use appropriate pod security standards": Pod Security Admission
  - "Manage kubernetes secrets": encryption at rest
  - "Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.)": gVisor and Kata Containers
  - "Implement Pod-to-Pod encryption (Cilium, Istio)": both
- **Supply Chain Security, 20%**
  - "Minimize base image footprint": nothing built in
  - "Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories)": bom
  - "Secure your supply chain (permitted registries, sign and validate artifacts, etc.)": cosign, and `ImagePolicyWebhook` for the registries
  - "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)": both
- **Monitoring, Logging and Runtime Security, 20%**
  - "Perform behavioral analytics to detect malicious activities": Falco
  - "Detect threats within physical infrastructure, apps, networks, data, users and workloads" and "Investigate and identify phases of attack and bad actors within the environment": no tool is named. Falco's alerts and the audit log are the evidence at hand, which is my reading.
  - "Ensure immutability of containers at runtime": `securityContext`
  - "Use Kubernetes audit logs to monitor access": the audit log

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

Twelve of the sixteen tools have no entry on the list. For five of them a page under `kubernetes.io/docs/` does the job:

- **AppArmor and seccomp**: the [AppArmor tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/apparmor/), the [seccomp tutorial](https://v1-37.docs.kubernetes.io/docs/tutorials/security/seccomp/) and the reference [Seccomp and Kubernetes](https://v1-37.docs.kubernetes.io/docs/reference/node/seccomp/).
- **gVisor and Kata Containers**: [Runtime Class](https://v1-37.docs.kubernetes.io/docs/concepts/containers/runtime-class/), for `handler` and `runtimeClassName`, and "Sandboxing containers" in [Multi-tenancy](https://v1-37.docs.kubernetes.io/docs/concepts/security/multi-tenancy/).
- **cosign**: [Verify Signed Kubernetes Artifacts](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/verify-signed-artifacts/), which verifies release binaries and images with `cosign` and names the Sigstore `policy-controller`.

### What changed since v1.29

Study material written for v1.29 or earlier describes a different curriculum. The weights of two domains swapped: Cluster Setup went from 10% to 15% and System Hardening from 15% to 10%. The competencies went from 28 to 26: fourteen of the 28 were reworded or dropped, and one line is new.

![Seven pairs of curriculum lines, v1.29 on the left and v1.37 on the right. One: Use container runtime sandboxes in multi-tenant environments (e.g. gvisor, kata containers) became Understand and implement isolation techniques (multi-tenancy, sandboxed containers, etc.), so gVisor and Kata Containers went from named to implied. Two: Implement pod to pod encryption by use of mTLS became Implement Pod-to-Pod encryption (Cilium, Istio). Three: Use static analysis of user workloads (e.g. kubernetes resources, docker files) became Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter), which names two tools and adds container images. Four: Scan images for known vulnerabilities has no line of its own in v1.37. Five: Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories) is new in v1.37. Six: Secure your supply chain: whitelist allowed image registries, sign and validate images became Secure your supply chain (permitted registries, sign and validate artifacts, etc.). Seven: Perform behavioral analytics of syscall process and file activities at the host and container level to detect malicious activities became Perform behavioral analytics to detect malicious activities.](./images/cks-tools-curriculum-v1-29-to-v1-37.svg)

*The seven changes that matter for these tools. Pairing an old line with a new one is my reading.*

The competencies have not changed since the file kept as v1.33 in the repo's `old-versions/`.

### What is not in the curriculum

Four of the sixteen tools have no line in the curriculum v1.37 and no entry on the allowed docs list. Three of them are in the book:

- **OPA Gatekeeper.** OPA was once named. The files kept as v1.19 to v1.24 read "Setup appropriate OS level security domains e.g. using PSP, OPA, security contexts", and the v1.26 file dropped the examples.
- **Hadolint.** The v1.29 static analysis line gave "docker files" as an example, and the v1.37 line does not.
- **Trivy.** "Scan images for known vulnerabilities" was a line of its own in v1.29. The v1.37 static analysis line says "user workloads and container images", and the two tools it names read manifests. Of the sixteen, only Trivy scans an image for vulnerabilities.

A production cluster still has the gaps they close. The security checklist asks that "Container images are regularly scanned during creation and in deployment", and that pod security is enforced by Pod Security Admission "or/and a webhook admission controller".

SPIFFE and SPIRE are my addition, for secretless authentication. The curriculum's line is "Manage kubernetes secrets", and SPIRE's README describes the other route: with an identity SPIRE issued, a workload can "securely authenticate to a secret store, a database, or a cloud provider service".

## Where each reader goes next

Each reader has a different place to start:

- **Platform teams.** Start with the tool that observes and blocks nothing: [Inside Falco](/blog/inside-falco/).
- **Application teams.** Check what a container gets when its pod sets no seccomp profile: [What a pod gets](/blog/inside-seccomp-on-kubernetes/#what-a-pod-gets).
- **CKS candidates.** Follow the series in order, which is the order of the domains. It starts at Cluster Setup: [Inside kube-bench](/blog/inside-kube-bench/).

On 2026-12-28 I read the CKS curriculum v1.37 and its earlier versions at commit `1e0dae4` of `cncf/curriculum`, the Resources Allowed page, the candidate instructions and the FAQ. Kubernetes statements come from the v1.37 documentation and the `v1.37.4` source. Each tool's description was read at the tag in its link: Hadolint `v2.18.0`, Kubesec `v2.15.0`, KubeLinter `v0.8.3`, Trivy `v0.77.0`, bom `v0.8.0`, cosign `v3.1.7`, `policy-controller` `v0.15.1`, OPA Gatekeeper `v3.24.0`, AppArmor `v5.0.2`, gVisor `release-20261228.0`, Kata Containers `4.5.0`, Cilium `v1.20.6`, Istio `1.32.2`, Falco `0.45.2`, kube-bench `v0.17.0` and SPIRE `v1.17.0`, with SPIFFE at commit `14c9d4f`. Nothing here was run on a Kubernetes cluster for this post. The only commands run were `sha256sum`, `pdftotext`, `pdfinfo`, `diff`, `comm` and text filters on the curriculum PDFs and their text. An error in the curriculum itself goes to the `cncf/curriculum` issue tracker, as its README asks. If a status here is out of date, I'd like to hear about it in `#sig-security` on Kubernetes Slack.
