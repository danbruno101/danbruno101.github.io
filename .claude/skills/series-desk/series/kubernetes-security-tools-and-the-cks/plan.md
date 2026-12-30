# Series plan: Securing Kubernetes end to end

Frontmatter `series` value, exactly: `Securing Kubernetes end to end`

The series is about the tools that sit around Kubernetes, not the ones built into it. Built-ins
(NetworkPolicy, RBAC, ServiceAccounts, Pod Security Admission, audit logs, `securityContext`,
Secrets encryption at rest, `ImagePolicyWebhook`, `kubeadm`, host tooling) appear in the overview
only. ingress-nginx is left out.

## Posts

`pubDate` is `2026-12-28T<20 - n>:00:00Z`, so the overview is `2026-12-28T20:00:00Z`, post 3 is
`2026-12-28T17:00:00Z` and post 15 is `2026-12-28T05:00:00Z`.

Status is the tool's standing against the CKS curriculum v1.37. Use the wording in the last
section of this file.

| n | slug | title | CKS domain | status | written |
|---|------|-------|------------|--------|-------|
| 0 | `kubernetes-security-tools-and-the-cks` | What it takes to secure Kubernetes, from the Dockerfile to the running pod | all | overview | yes |
| 1 | `inside-kube-bench` | Inside kube-bench | Cluster Setup, 15% | implied ("Use CIS benchmark to review the security configuration of Kubernetes components") | this run |
| 2 | `inside-apparmor-on-kubernetes` | Inside AppArmor on Kubernetes | System Hardening, 10% | named | this run |
| 3 | `inside-seccomp-on-kubernetes` | Inside seccomp on Kubernetes | System Hardening, 10% | named | yes |
| 4 | `inside-gvisor` | Inside gVisor | Minimize Microservice Vulnerabilities, 20% | implied ("sandboxed containers"; named until v1.29) | this run |
| 5 | `inside-kata-containers` | Inside Kata Containers | Minimize Microservice Vulnerabilities, 20% | implied ("sandboxed containers"; named until v1.29) | this run |
| 6 | `inside-cilium-transparent-encryption` | Inside Cilium transparent encryption | Minimize Microservice Vulnerabilities, 20% | named, and on the allowed docs list | this run |
| 7 | `inside-istio-mutual-tls` | Inside Istio mutual TLS | Minimize Microservice Vulnerabilities, 20% | named, and on the allowed docs list | this run |
| 8 | `inside-opa-gatekeeper` | Inside OPA Gatekeeper | Minimize Microservice Vulnerabilities, 20% | in the book, not in the curriculum | this run |
| 9 | `inside-hadolint` | Inside Hadolint | Supply Chain Security, 20% | in the book, not in the curriculum | this run |
| 10 | `inside-kubesec` | Inside Kubesec | Supply Chain Security, 20% | named | this run |
| 11 | `inside-kubelinter` | Inside KubeLinter | Supply Chain Security, 20% | named | this run |
| 12 | `inside-trivy` | Inside Trivy | Supply Chain Security, 20% | in the book, not in the curriculum (the v1.29 line "Scan images for known vulnerabilities" is gone) | this run |
| 13 | `inside-bom` | Inside bom | Supply Chain Security, 20% | on the allowed docs list (the curriculum says "SBOM") | this run |
| 14 | `inside-cosign` | Inside cosign | Supply Chain Security, 20% | implied ("sign and validate artifacts") | this run |
| 15 | `inside-falco` | Inside Falco | Monitoring, Logging and Runtime Security, 20% | on the allowed docs list | yes |
| 16 | `inside-spiffe-and-spire` | Inside SPIFFE and SPIRE | none | Daniel's addition, for secretless authentication | this run |

Posts marked "yes" are published (the pilot of 2026-12-28). Posts marked "this run" are being
written now and ship together, so all seventeen exist when a reader sees any of them. A post may
link any of the seventeen as `/blog/<slug>/`. An `#anchor` is allowed only to a heading that
`orders/series.md` lists as fixed: the other drafts' headings are not settled.

## Who owns what

The owner explains it. Every other post keeps one clause and, where the owner exists, a link.

- The curriculum: its version, the six domains and their weights, the allowed docs list, what
  changed since v1.29, and the status of every tool: post 0. A deep dive carries its own status in
  one or two sentences and links post 0.
- Syscalls are the thread through three posts. Post 3 owns filtering them (seccomp). Post 4 owns
  intercepting them (gVisor). Post 15 owns observing them (Falco). Each names the other two in one
  clause.
- The `securityContext.seccompProfile` field, the `RuntimeDefault` profile and where it comes from,
  `Localhost` profiles and the kubelet's seccomp root, `--seccomp-default`: post 3.
- Getting a profile file onto every node (Security Profiles Operator): post 3. Post 2 keeps a clause.
- Falco's drivers, the rule language, the default ruleset, outputs and Falcosidekick: post 15.
- Reacting to an alert (killing a pod, isolating it): post 15, one section. Falco itself only detects.
- Kubernetes audit logs are a built-in: post 0 names them. Post 15 owns Falco reading them through
  the `k8saudit` plugin, in one section.
- The CIS Kubernetes Benchmark, what it is and who publishes it: post 1.
- Linux Security Modules, the AppArmor profile language, the `appArmorProfile` field: post 2.
- RuntimeClass (the API object, `runtimeClassName`, the containerd handler behind it): post 4.
  Post 5 uses it with one clause and a link.
- Sandboxing with a user-space kernel: post 4. Sandboxing with a virtual machine, and the
  comparison of the two: post 5. Post 4 names Kata Containers in one clause.
- Encrypting pod traffic between nodes with no identity per workload (WireGuard, IPsec): post 6.
  Mutual TLS with an identity per workload (sidecar and ambient mode): post 7. Each names the
  other in one clause. Cilium's own mutual authentication gets at most a short section in post 6.
- SPIFFE IDs, SVIDs, trust domains and the Workload API: post 16. Posts 6 and 7 say in one clause
  that their identities are SPIFFE IDs and link post 16.
- How the API server calls a validating or mutating admission webhook, and what `failurePolicy`
  does: post 8. Post 14 (`policy-controller`) keeps one clause and a link.
- Rego and OPA: post 8.
- Static checks of a Dockerfile: post 9. Of a Kubernetes manifest: post 10 (a score) and post 11
  (a set of checks). Post 12 says in one clause that Trivy also scans configuration.
- Vulnerability scanning of images and the vulnerability database: post 12.
- SBOM formats (SPDX, CycloneDX) and what an SBOM holds: post 13. Post 12 says in one clause that
  Trivy writes and reads SBOMs. Post 14 owns attaching an SBOM to an image as an attestation.
- Signatures, attestations, keyless signing and verifying at admission: post 14.

## Terms

- "Certified Kubernetes Security Specialist (CKS)" expanded at first use in every post, then "CKS".
- "the curriculum" is the CNCF CKS curriculum, v1.37. "the allowed docs list" is the list of
  documentation a candidate may open during the exam.
- The book is named in full once, in post 0. Deep dives say "the O'Reilly CKS study guide".
- `Node` is the API object, "node" the machine. Lower-case "pod".
- "syscall" in prose. "system call" only when quoting.
- "seccomp" lower-case, also at the start of a heading where the grammar allows it to be avoided.
  "AppArmor", "gVisor", "Falco", "eBPF", "containerd", "runc" as their projects write them.
- "container runtime" for containerd or CRI-O. "low-level runtime" for runc, `runsc` or the Kata
  shim.
- Kubernetes minors in plain text with a "v" ("v1.37"). Exact tags in code font (`v1.37.4`).
- Repository names in code font.
- The three readers are "Platform teams", "CKS candidates" and "Application teams", in that order,
  with those exact bold lead-ins.

## Shape of a deep dive

1. Frontmatter: `title`, `description` (one sentence listing what the post covers), `pubDate`,
   `series`, `seriesOrder`. No `updatedDate`, no `heroImage`.
2. Intro, no heading. The concrete failure or the concrete event first: what a person sees on a
   node or in `kubectl` when this tool acts or is missing, and why that matters to them: an event
   without a consequence is a cold start. Then the tool in two sentences. Then
   its status against the curriculum, with the link to the overview. Then "for three readers:" and
   the three bold-led bullets. Then one line: "Everything below was read from ..." with the tags.
3. `## Where the CKS puts it`: the domain and its weight, the curriculum line quoted exactly, what
   documentation is allowed, and what the curriculum does not name. Four to eight sentences.
4. Mechanism sections with plain-phrase headings chosen by the writer. The first of them has the
   diagram that shows where the tool sits.
5. `## In production`: what running it outside an exam takes. Install, configuration that matters,
   what it costs, what it cannot do.
6. `## When it does not work`: symptom, cause, where to look. It opens with these two sentences,
   word for word: "The symptoms below come from reading the source and the documentation at the
   versions named. None of them was reproduced on a cluster for this post." Every command in a bash
   block has a comment saying what it shows.
7. `## Where each reader goes next`: one intro sentence and three bold-led bullets, one per reader.
   Each ends on a link to a sibling post that exists.
8. Closing paragraph, no heading: the versions the names were checked against, the date
   2026-12-28, the sentence "Nothing here was run on a Kubernetes cluster for this post.", what
   was run in a container if anything, and the project's own community channel for corrections.
   The channel has to be read from the project's documentation, not remembered.

## Shape of the overview

Daniel's direction, 2026-12-30: the post is about what it takes to secure Kubernetes end to end in
the real world. The CKS is mentioned, and it is not the point. The map of where each tool acts is
the main part, and its diagram stays as it is.

1. Frontmatter as above, `seriesOrder: 0`. The title does not name the CKS.
2. Intro: what a default cluster leaves open, then the five places, then the audience: platform
   teams and application teams, each with where to start. No CKS candidates bullet. One sentence
   says that the CKS covers most of this ground.
3. Where each tool acts: the diagram first, then the five places. Each place says what is open by
   default, what the tools there do, and in a bold-led last paragraph what that place cannot see.
   A tool's entry does not state its CKS status.
4. What Kubernetes ships itself, grouped by what it protects and not by curriculum domain.
5. `## Where the CKS fits` is the last section: the status of every tool, the curriculum with its
   26 lines, and the allowed docs list. Daniel removed "What changed since v1.29", "What is not in
   the curriculum", "Where each reader goes next" and the closing sources paragraph on 2026-12-30.

## Status wording

Use one of these, exactly, where a post states a tool's status:

- "named in the curriculum"
- "on the allowed docs list"
- "implied by the curriculum" (followed by the curriculum line that implies it, quoted)
- "in the book, not in the curriculum"
- "my addition" (post 16 and the overview only; the posts are written as Daniel)

## Reading paths

Each bullet of `## Where each reader goes next` ends on one link. These are the suggested targets
(Platform teams / CKS candidates / Application teams). A writer may choose another sibling when
the post gives a better reason, but the three bullets never all point at the overview, and the
sentence before the link says why that post is next.

- 1 kube-bench: 15 Falco / 2 AppArmor / 11 KubeLinter
- 2 AppArmor: 3 seccomp / 3 seccomp / 10 Kubesec
- 4 gVisor: 5 Kata Containers / 5 Kata Containers / 3 seccomp
- 5 Kata Containers: 4 gVisor / 6 Cilium / 4 gVisor
- 6 Cilium: 16 SPIFFE and SPIRE / 7 Istio / 7 Istio
- 7 Istio: 16 SPIFFE and SPIRE / 6 Cilium / 6 Cilium
- 8 OPA Gatekeeper: 14 cosign / the overview's "What Kubernetes ships itself" / 11 KubeLinter
- 9 Hadolint: 12 Trivy / 11 KubeLinter / 12 Trivy
- 10 Kubesec: 11 KubeLinter / 11 KubeLinter / 8 OPA Gatekeeper
- 11 KubeLinter: 8 OPA Gatekeeper / 10 Kubesec / 9 Hadolint
- 12 Trivy: 13 bom / 13 bom / 9 Hadolint
- 13 bom: 14 cosign / 14 cosign / 12 Trivy
- 14 cosign: 8 OPA Gatekeeper / 13 bom / 12 Trivy
- 16 SPIFFE and SPIRE: 7 Istio / the overview's "Where the CKS fits" / 6 Cilium

## Starting word limits for the posts still to write

kube-bench 3,200. AppArmor 3,700. gVisor 3,900. Kata Containers 3,700. Cilium 4,100. Istio 4,100.
OPA Gatekeeper 4,100. Hadolint 2,700. Kubesec 2,700. KubeLinter 2,900. Trivy 3,900. bom 2,900.
cosign 3,900. SPIFFE and SPIRE 4,300.
