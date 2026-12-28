# Series plan: Kubernetes security tools and the CKS

Frontmatter `series` value, exactly: `Kubernetes security tools and the CKS`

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
| 0 | `kubernetes-security-tools-and-the-cks` | Sixteen security tools around Kubernetes, and where the CKS exam puts them | all | overview | yes |
| 1 | `inside-kube-bench` | Inside kube-bench | Cluster Setup, 15% | implied ("Use CIS benchmark to review the security configuration of Kubernetes components") | no |
| 2 | `inside-apparmor-on-kubernetes` | Inside AppArmor on Kubernetes | System Hardening, 10% | named | no |
| 3 | `inside-seccomp-on-kubernetes` | Inside seccomp on Kubernetes | System Hardening, 10% | named | yes |
| 4 | `inside-gvisor` | Inside gVisor | Minimize Microservice Vulnerabilities, 20% | implied ("sandboxed containers"; named until v1.29) | no |
| 5 | `inside-kata-containers` | Inside Kata Containers | Minimize Microservice Vulnerabilities, 20% | implied ("sandboxed containers"; named until v1.29) | no |
| 6 | `inside-cilium-transparent-encryption` | Inside Cilium transparent encryption | Minimize Microservice Vulnerabilities, 20% | named, and on the allowed docs list | no |
| 7 | `inside-istio-mutual-tls` | Inside Istio mutual TLS | Minimize Microservice Vulnerabilities, 20% | named, and on the allowed docs list | no |
| 8 | `inside-opa-gatekeeper` | Inside OPA Gatekeeper | Minimize Microservice Vulnerabilities, 20% | in the book, not in the curriculum | no |
| 9 | `inside-hadolint` | Inside Hadolint | Supply Chain Security, 20% | in the book, not in the curriculum | no |
| 10 | `inside-kubesec` | Inside Kubesec | Supply Chain Security, 20% | named | no |
| 11 | `inside-kubelinter` | Inside KubeLinter | Supply Chain Security, 20% | named | no |
| 12 | `inside-trivy` | Inside Trivy | Supply Chain Security, 20% | in the book, not in the curriculum (the v1.29 line "Scan images for known vulnerabilities" is gone) | no |
| 13 | `inside-bom` | Inside bom | Supply Chain Security, 20% | on the allowed docs list (the curriculum says "SBOM") | no |
| 14 | `inside-cosign` | Inside cosign | Supply Chain Security, 20% | implied ("sign and validate artifacts") | no |
| 15 | `inside-falco` | Inside Falco | Monitoring, Logging and Runtime Security, 20% | on the allowed docs list | yes |
| 16 | `inside-spiffe-and-spire` | Inside SPIFFE and SPIRE | none | Daniel's addition, for secretless authentication | no |

Only posts marked "yes" exist (the pilot of 2026-12-28). A post links to a sibling only if the sibling exists. A tool whose
post does not exist yet is named in plain text, with no link and no "coming soon".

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
- RuntimeClass: post 4. Admission webhooks: post 8. SBOM formats: post 13. Signatures and
  attestations: post 14. SPIFFE IDs, SVIDs and the Workload API: post 16.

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
   node or in `kubectl` when this tool acts or is missing. Then the tool in two sentences. Then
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

1. Frontmatter as above, `seriesOrder: 0`.
2. Intro: the gap between what Kubernetes ships and what a hardened cluster runs, shown with
   something concrete. The curriculum names few tools; say which. The three reader bullets. The
   sentence that this is the first post of a series of seventeen, and that the deep dives are
   being published one at a time.
3. The curriculum as it is: version, six domains with weights (a chart), the allowed docs list,
   what changed since v1.29.
4. Where each tool acts: at build time, at admission, on the node's kernel, on the network, at
   run time. One diagram that places all sixteen. One short entry per tool: what it does, its
   status. The entry for a tool whose post exists ends on the link.
5. What Kubernetes ships itself: the built-ins, one line each, so a reader knows what the series
   leaves out and why.
6. What is in the book and not in the curriculum, and Daniel's one addition, each said plainly.
7. `## Where each reader goes next` and the closing paragraph, as in a deep dive.

## Status wording

Use one of these, exactly, where a post states a tool's status:

- "named in the curriculum"
- "on the allowed docs list"
- "implied by the curriculum" (followed by the curriculum line that implies it, quoted)
- "in the book, not in the curriculum"
- "my addition" (post 16 and the overview only; the posts are written as Daniel)

## Starting word limits for the posts still to write

kube-bench 3,200. AppArmor 3,700. gVisor 3,900. Kata Containers 3,700. Cilium 4,100. Istio 4,100.
OPA Gatekeeper 4,100. Hadolint 2,700. Kubesec 2,700. KubeLinter 2,900. Trivy 3,900. bom 2,900.
cosign 3,900. SPIFFE and SPIRE 4,300.
