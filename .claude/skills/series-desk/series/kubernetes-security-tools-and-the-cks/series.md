# Series decisions: Kubernetes security tools and the CKS

As they stand after the pilot run of 2026-12-28 on three posts (0 overview, 3 seccomp, 15 Falco).
Copy to `<work>/orders/series.md` and amend from the new continuity findings. The plan for the
seventeen posts is `plan.md` next to this file: its ownership list, terms and shape still hold,
and this file adds to it.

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
  "At admission" or to a sibling's "In production", and to no other.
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

## Left open after the pilot

- The series header reads "Part 3 of 2" and "Part 15 of 2" while only three posts exist. It is
  right once all seventeen are in. The layout was not changed.
- Post 0 links only the deep dives that exist. Each new deep dive adds its link to its entry in
  post 0 and to "Two are out", and the reader bullets of posts 3 and 15 can then point forward
  (post 3 to gVisor, post 15 to SPIFFE and SPIRE) instead of at each other.
- CKS candidates are sent back to the overview from both deep dives.
- "the audit log" means the Kubernetes API audit log in posts 0 and 15 and the node's audit log in
  post 3, which now says "the node's audit log". Pod Security levels are written `privileged` in
  post 0 and "Baseline" and "Restricted" in post 3.
- The three posts carry the same `pubDate` day and link each other, so they ship together.
- Clarity is the dimension that falls when a revision adds facts inside a fixed limit. The pilot
  raised each limit by 150 words for the polish pass.
