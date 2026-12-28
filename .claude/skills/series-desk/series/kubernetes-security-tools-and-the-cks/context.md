# Run context: Kubernetes security tools and the CKS

Saved from the pilot run of 2026-12-28 on three of the seventeen posts. Copy to `<work>/context.md`,
then update the post table, the pinned releases, "This run" and the source list for the new run.

## Posts

In reading order. `n` is the order number the workflows use. This run is a pilot on three of the
seventeen posts the series will have. The other fourteen are not written yet.

| n | slug | level | word limit | note |
|---|------|-------|------------|------|
| 0 | `kubernetes-security-tools-and-the-cks` | overview, 200-300 | 3,570 | Depth here means a clearer map and correct pointers, not more mechanism. Names all sixteen tools. Links only to the deep dives that exist (3 and 15). |
| 3 | `inside-seccomp-on-kubernetes` | 400 | 3,950 | |
| 15 | `inside-falco` | 400 | 4,380 | |

Posts are `src/content/blog/<slug>.md`. Images are in `src/content/blog/images/`.

The limits are the lengths after the pilot. The full plan, with the fourteen posts still to come
and a starting limit for each, is in `plan.md` next to this file.

## Readers

Hardest to satisfy first.

1. Platform teams and security engineers who run the tool in production (they install it, tune it
   and debug it).
2. CKS candidates (they have to finish a task with the tool in a terminal, with only the allowed
   documentation open).
3. Application teams whose workload the tool blocks or flags (they read its output and fix a
   manifest or an image).

Deep dives are 400 level: mechanisms, real identifiers, defaults with values, failure modes. The
overview is a map: what each tool does, where it acts, and its status against the curriculum.

## Evidence

A source is one of:

- the project's own source code at the release tag the post names;
- the project's own documentation for that release;
- kubernetes.io, the Linux kernel documentation and man pages;
- for anything about the exam: the CNCF curriculum PDF and the Linux Foundation candidate
  documentation, both on disk in `sources/cks-curriculum/`.

Memory, blog posts, forum answers and training-vendor pages are not sources. Most of the releases
below are newer than anything an agent remembers, so a remembered flag, default or file path is
a guess until it is read at the tag.

The O'Reilly book ("Certified Kubernetes Security Specialist (CKS) Study Guide", Benjamin Muschko,
2023) prompted the series. Nobody on the desk has the text. A post may say that the book covers a
tool where `plan.md` says so (Daniel confirmed it). A post never quotes it, paraphrases it or
says what it teaches.

The exam itself is under a confidentiality agreement. A post describes the curriculum, the
allowed documentation and the public candidate instructions. It never describes an exam task.

Was anything run for the pilot posts: nothing was run on a Kubernetes cluster, and every post says so.
The container has a Docker client and no daemon. What was run in the session's Linux container
while drafting, with the command and raw output saved under `runs/<slug>/`:

- Overview: `sha256sum` and `pdftotext` on the curriculum PDFs, and line diffs between versions.
- seccomp: three Python scripts that parse source text (the syscall count behind the chart, a JSON
  schema check of the example profile, the keys of `moby/profiles`' default profile). No kernel
  loaded a filter.
- Falco: the `falco` `0.45.2` release binary from `download.falco.org` (GPG signature verified),
  with `--version`, `-V` (rules validation), `--dry-run`, `--list`, `-l`, and a replay of a
  capture file from the libs test suite. No driver was opened and nothing was loaded into a kernel.

A block of output in a post is either pasted from a file in `runs/<slug>/` or quoted from the
project's documentation or source with a link. An auditor checks a pasted block against its file.
The writers' hand-backs, with what each could not confirm and where the pinned release differs
from what is commonly written, are in `handback/<slug>.md`. Read the one for your post.

Already on disk (read, never execute):

- `sources/cks-curriculum/` (CNCF CKS curriculum v1.37 as PDF and text, the v1.29 curriculum for
  comparison, the repo README as `cncf-curriculum-README.md`, and the Linux Foundation pages "Resources Allowed", "Important
  Instructions: CKS" and the CKA/CKAD/CKS FAQ, all fetched 2026-12-28)
- `sources/cks-curriculum-old-versions/` (every CKS curriculum PDF the CNCF repo keeps, v1.19 to v1.34)
- `sources/<tool>-<tag>/` (source trees and documentation the writers downloaded; each hand-back
  lists its own). `falco-libs-11.0.1/` is tag `0.26.1`, the same commit as `11.0.1+driver`.

Pinned releases, resolved on 2026-12-28 from the Go module proxy and `git ls-remote --tags`:

- Kubernetes `v1.37.4` (the exam environment runs v1.37; `v1.38.0` is the newest release)
- containerd `v2.4.4`, runc `v1.6.1`
- libseccomp `v2.6.2`, `moby/profiles` `seccomp/v0.3.0`, Security Profiles Operator `v1.1.3`
- AppArmor `v5.0.2`
- kube-bench `v0.17.0`
- gVisor `release-20261228.0`
- Kata Containers `4.5.0`
- Cilium `v1.20.6`
- Istio `1.32.2`
- OPA Gatekeeper `v3.24.0`, OPA `v1.23.3`
- Hadolint `v2.18.0`
- Kubesec `v2.15.0`
- KubeLinter `v0.8.3`
- Trivy `v0.77.0`, Trivy Operator `v0.37.0`
- bom `v0.8.0`
- cosign `v3.1.7`, Sigstore policy-controller `v0.15.1`
- Falco `0.45.2`, `falcosecurity/rules` `falco-rules-5.2.0`, `falcosecurity/libs` `11.0.1+driver`,
  Falcosidekick `2.35.1`, Helm chart `falco-9.2.2`
- SPIRE `v1.17.0`, `spiffe-csi` `v0.4.0`, `spire-controller-manager` `v0.8.1`

To fetch more: plain `curl -sL` works through the session proxy to
`raw.githubusercontent.com/<org>/<repo>/<tag>/<path>`,
`codeload.github.com/<org>/<repo>/tar.gz/refs/tags/<tag>`, `proxy.golang.org`, `kubernetes.io`,
`docs.kernel.org`, `man7.org`, `falco.org`, `docs.cilium.io`, `istio.io`, `gvisor.dev`, and the
other projects' documentation sites. `git ls-remote` works. No `gh`, no `git clone`. Put each
download in its own directory under `sources/`.

## This run

- Mode: <audit | full | refresh | idea>
- Base git ref (the "before"): `<ref>`
- Date to stamp in version paragraphs: <YYYY-MM-DD>. Do NOT add `updatedDate` to a post that has
  never been published. This overrides the brief.
- Text the owner worded, not to be rewritten: none
- Lint errors to leave alone: none
- For idea or refresh mode, the brief from the owner: <the idea, or the release to refresh against>

## What the pilot cost

Three posts, 25 agents, 4.6 million subagent tokens, about four hours of wall time with the phases
run one after another: drafting 0.72M (three writers), audit 0.81M, revise 1.39M, evaluate 0.66M,
polish 0.60M, re-check 0.41M. That is about 1.5M tokens per post.
