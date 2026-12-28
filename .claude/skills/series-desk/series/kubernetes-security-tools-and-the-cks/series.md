# Series decisions: Kubernetes security tools and the CKS

Written by the desk on 2026-12-28, and updated when the run ended. All seventeen posts have been
through the desk. The first half is what the pilot run settled for posts 0, 3
and 15, which are published. The second half, "Decisions for the fourteen posts of this run", is
written from this run's continuity findings. Writers, reviewers and editors apply both. `plan.md`
in the work directory still holds for ownership, terms and shape, and this file adds to it. Where
the two disagree, this file wins.

## Who owns what

The owner explains it. Every other post keeps one clause and a link.

- The curriculum, its version, the domains and weights, the allowed docs list and what changed
  since v1.29: post 0. A deep dive's `## Where the CKS puts it` gives its own domain, weight and
  curriculum line, links post 0 for the rest, and does not repeat that the environment runs v1.37.
- No filter by default, `seccompDefault`, privileged containers: post 3, "What a pod gets". Post 0
  keeps its intro bullet and one clause in its closing section.
- Audit logging is off without `--audit-policy-file`: post 0, "What Kubernetes ships itself".
  Post 15 keeps one clause in its intro and owns what Falco does with audit events, in "Kubernetes
  audit events". Post 0's audit log entry links that section.
- What a seccomp filter can see of a syscall (values, not memory) against what Falco can show
  (resolved file names, process lineage): post 3 owns the first, post 15 the second, and post 15
  says in one sentence why they differ.
- A privileged container gets no seccomp filter: post 3. Post 15 says it in one clause where it
  states that the Falco container is `privileged: true`, with a link.
- The Security Profiles Operator: post 3. Post 0 names it in the seccomp entry in one clause.

## Contradictions, resolved

- The sentence the three posts share is "seccomp filters them, gVisor intercepts them and Falco
  observes them". Post 0 changes "implements them in its own kernel" to "intercepts them". Each
  deep dive then turns the sentence toward its own subject and does not repeat it a second time.
- seccomp by default is turned on by the `seccompDefault` field of `KubeletConfiguration` or the
  `--seccomp-default` flag; either one does it. Post 0 says "unless the kubelet's `seccompDefault`
  setting is on" in both places and names no flag. Post 3 names the flag once.
- On a node with `seccompDefault` on, a container that sets no profile and is not privileged gets
  `RuntimeDefault`. The pod object is not changed. Post 0 drops "every pod".
- Falco raises an alert when an event matches an enabled rule. It does not record everything a
  container calls, and no post says it reports what a seccomp filter refused unless the writer of
  post 15 reads in source, at the tags, what Falco sees of a refused syscall. Post 3 rewords its
  two closing bullets to promise only what post 15 says.
- Kubernetes documentation links use `https://v1-37.docs.kubernetes.io/...` in all three posts.
- Each closing paragraph's account of what was run matches `runs/<slug>/`: post 3 ran three
  scripts, not two.

## Terms

- `seccompDefault` for the setting. `--seccomp-default` once, in post 3.
- "the overview" as link text for post 0. Never the series name as link text.
- "candidate instructions", linked to the Linux Foundation page at first use in each post.
- "allowed docs list", linked to `/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list`
  at first use in a deep dive. Its entries are written without a scheme: `kubernetes.io/docs/`,
  `falco.org/docs/`.
- "run time" for the phase. "runtime" only in "container runtime", "low-level runtime" and quoted
  names.
- "user space" as a noun, "user-space" as an adjective.
- "x86-64" for the architecture in prose. `amd64` only where it is Kubernetes' or containerd's
  name for a node.
- "run for this post", not "run in this session" or "counted in this session".
- Exact tags in code font, as the project writes them: libseccomp `v2.6.2`, runc `v1.6.1`,
  Security Profiles Operator `v1.1.3`, Falco `0.45.2`.
- "Container Runtime Interface (CRI)" expanded at first use in each post. "OCI" expanded at first
  use in post 3.
- `kube-apiserver` for the process and its flags. "the API server" in running prose after that.
- The syscall thread, the readers' names, the status wording and the rest: as in `plan.md`.

## Shape

- Section order of a deep dive, as in `plan.md`. Headings another post links to keep these exact
  names:
  - post 0: "The curriculum as it is", "The allowed docs list", "What changed since v1.29",
    "Where each tool acts", "What Kubernetes ships itself", "What is not in the curriculum"
  - post 3: "What the kernel does with a filter", "What a pod gets", "What the Pod Security
    Standards require"
  - post 15: "From a syscall to an alert", "The rule language", "Kubernetes audit events"
- A link to a sibling may carry an anchor to one of the headings listed above, to post 0's
  "At admission", to a heading every deep dive has ("Where the CKS puts it", "In production",
  "When it does not work"), or to one of the headings fixed in the second half of this file, and
  to no other.
- `## Where the CKS puts it`: four to eight sentences.
- `## In production` is bold-led paragraphs in this order: how it is installed, the configuration
  that matters, "**What it costs.**", "**What it cannot do.**". Post 15 gathers its limits into
  the last one.
- `## When it does not work`: the two fixed sentences, one bash block of commented commands, then
  a list. Each item leads with the symptom in bold and has nested bullets for the cause and where
  to look. Post 15 changes to this form.
- Output pasted from a run stays as pasted. The sentence before it says it was run for this post
  and, where the block shows paths from the drafting machine, says what those paths are.
- `## Where each reader goes next`: "**Platform teams.**", "**CKS candidates.**", "**Application
  teams.**", each followed by a sentence in the imperative and ending on a sibling link. Post 0
  changes to this form. Where two bullets have to end on the same sibling, they link different
  sections of it.
- The intro's three reader bullets are one sentence each.
- No "coming soon", and no sentence about posts that do not exist beyond post 0's statement that
  the deep dives are being published one at a time.
- Frontmatter: no `updatedDate`. These posts have not been published.


# Decisions for the fourteen posts of this run

## Who owns what, added

- The candidate instructions' facts about the exam hosts: post 0. A deep dive keeps at most one
  sentence, only where it has a consequence for its tool, and words it as the source does: "the
  SSH hosts", never "every host". It links post 0's "The curriculum as it is".
- `RuntimeClass` mechanics (handler, `overhead`, `scheduling`, the admission plugin, the two
  refusal strings, `FailedCreatePodSandBox`): post 4, under the heading "RuntimeClass, from the
  object to the handler". Post 5 gives the Kata handler names and the `overhead` values and links
  that heading for the rest. It may keep the admission refusal string in one bullet.
- The comparison of the two sandboxes: post 5, heading "Kata and gVisor". Post 4 links it once.
- ztunnel and HBONE (what the proxy is, port 15008, the listeners): post 7, heading "Two data
  planes, one certificate authority". Post 6 says what Cilium's `ztunnel` mode does, links that
  heading at first mention, and says in one sentence how Cilium's ztunnel relates to Istio's, as
  far as the Cilium documentation and chart at `v1.20.6` say it. If they do not say, post 6 says
  that the two share the name, the port and the identity form.
- The SPIFFE ID of a ServiceAccount as a code block: post 16. Posts 6 and 7 may keep theirs.
- That the two tools the static analysis line names read manifests and not images: post 0, "What
  is not in the curriculum". Posts 9, 11 and 12 keep one clause each.
- CIS scans by Trivy: post 12 says in one clause what `trivy k8s` offers for CIS compliance at
  `v0.77.0`, if the writer reads it at the tag, and links post 1. If it is not there, post 1
  drops its sentence about Trivy.

## Contradictions, resolved

- Cilium and workload identity. "No workload gets an identity" and "traffic on one node stays in
  plain text" hold for WireGuard and IPsec only. The `ztunnel` mode (beta at `v1.20.6`) gives
  each workload a certificate and also covers two pods on one node, when both namespaces are
  enrolled. Post 6 scopes its intro and its "What it cannot do" to WireGuard and IPsec and names
  the exception. Post 7 rewords its two sentences about Cilium the same way.
- Which SBOM an attestation carries. bom writes SPDX only. Post 14 ties bom to the `spdxjson`
  predicate type and names Trivy as a producer of CycloneDX, with a link to each.
- The exam hosts: see ownership above. Post 10's "on every host" becomes "on the SSH hosts".
- The gVisor repository is `github.com/gvisor/gvisor` in every link. Post 5 changes its four.
- The number 385. Post 3 says libseccomp `v2.6.2` lists 385 syscalls for x86-64. Post 4 says the
  Sentry's amd64 table has 385 entries. Post 4 says in one clause that this is the Sentry's own
  table, and whether it is the same set of names only if the writer compares the two lists.

## Terms, added

- "exit code", never "exit status".
- "plain text" for unencrypted traffic, two words. "plaintext" and "clear text" only inside a
  quotation or an identifier.
- Pod Security Standards levels: "Baseline" and "Restricted", capitalised, not in code font,
  called levels.
- "ServiceAccount" for the Kubernetes object, also in "ServiceAccount token".
- Placeholders inside a SPIFFE ID are written with spaces: `<trust domain>`, `<service account>`.
- "subject alternative name (SAN)", lower case, expanded at first use.
- "Trivy Operator", with no article.
- "plugin", one word.
- A project's name in plain text (bom, cosign, Trivy, Kubesec). Code font only for a command or a
  binary (`bom generate`, `cosign verify`).
- "attestation" and "bundle" each mean two things in the series. Post 14: an attestation is a
  signed statement about an artifact, and a bundle is a Sigstore bundle. Post 16: node attestation
  and workload attestation, and a trust bundle. Each post qualifies the word at first use, and
  post 16 says in one clause that its attestation is not the one of post 14.
- American spelling: "behavior", "recognize", "color", "honored", and "practice" for the verb.
- "SHA-256". "software bill of materials (SBOM)" expanded at first use in each post.
- "in a Linux container" for where a tool was run. Never "the drafting container" or "this
  session".

## Shape, added

- The second sentence of an opening. "The opposite failure makes no noise." is in posts 3 and 7.
  Posts 4, 6 and 11 say theirs another way, each different.
- Post 2's opening is too close to post 3's (a Deployment, a `Localhost` profile,
  `CreateContainerError`). Post 2 opens on something only AppArmor shows: for example the denial
  record in the kernel log, or a container that starts and then cannot write a path.
- `## When it does not work` opens in one of two ways, word for word.
  - A post for which nothing was run: "The symptoms below come from reading the source and the
    documentation at the versions named. None of them was reproduced on a cluster for this post."
  - A post whose tool was run in a container (posts 1, 8, 9, 10, 11, 12, 13, 14, 16): "The
    symptoms below come from reading the source and the documentation at the versions named.
    Those marked "run" were reproduced with the release binary in a Linux container. None was
    reproduced on a cluster." Each item that was run says "run" in its text.
- `## In production`: the first bold leads are the post's own. The last two are "**What it
  costs.**" and "**What it cannot do.**", in that order.
- The versions sentence of the intro ends "; the full list is at the end."
- The closing paragraph ends on one sentence of this form: "If <tool> behaves differently from
  what is described, I'd like to hear about it in <the project's own channel>."
- Headings other posts link to keep these exact names:
  - post 4: "RuntimeClass, from the object to the handler"
  - post 5: "Kata and gVisor"
  - post 7: "Two data planes, one certificate authority"
  - post 8: "Against the built-ins"
  - post 16: "SPIFFE, the standard"

## Reading paths, as published

The closing links of a reader group must not send two posts to each other. The CKS path runs
overview, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 13, 14, 15. It skips 9 and 12, which the curriculum does
not name, and 16, which is not in it. The other two groups have one pair each that points both
ways: 7 and 16 (platform teams), 3 and 15 (application teams).

## Links that were added

- 9 to 10: where post 9 says both tools the line names read manifests.
- 11 to 12: where post 11 says it never opens an image.
- 10 to 2: at `ApparmorAny`.
- 14 to 16: at the `spiffe` provider of keyless signing.
- 14 to 15: at "pods that already run are not checked again".
- 6 to 7: at the first mention of the `ztunnel` proxy.
- 5 to 3 and 5 to 4: at the first mention of each, in the intro.
- 12 to 1: with the CIS clause, if it is written.

## Left open after the full run

- Clarity is the lowest score in every blind evaluation of this series (7.1 after the revision, a
  point better after the polish). A next run should start with the densest sections, not with
  more facts.
- Long option names in inline code do not wrap on a phone. `check-pages.cjs` finds them at 390 px.
  Put them in a code block or shorten the sentence.
- Nothing in the series was run on a Kubernetes cluster.
