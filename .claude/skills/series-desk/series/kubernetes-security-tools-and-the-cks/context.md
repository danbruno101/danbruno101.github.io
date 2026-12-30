# Run context: Kubernetes security tools and the CKS

Run of 2026-12-28 on the fourteen deep dives that complete the series. Every agent reads this.

## Posts

`n` is the post's number in the series. This run writes and revises the fourteen posts below.
The word limit is a ceiling by `wc -w`, not a target.

| n | slug | level | word limit | note |
|---|------|-------|------------|------|
| 1 | `inside-kube-bench` | 400 | 3,500 | |
| 2 | `inside-apparmor-on-kubernetes` | 400 | 3,950 | |
| 4 | `inside-gvisor` | 400 | 4,150 | |
| 5 | `inside-kata-containers` | 400 | 3,950 | |
| 6 | `inside-cilium-transparent-encryption` | 400 | 4,350 | |
| 7 | `inside-istio-mutual-tls` | 400 | 4,450 | |
| 8 | `inside-opa-gatekeeper` | 400 | 4,450 | |
| 9 | `inside-hadolint` | 400 | 2,950 | |
| 10 | `inside-kubesec` | 400 | 2,950 | |
| 11 | `inside-kubelinter` | 400 | 3,150 | |
| 12 | `inside-trivy` | 400 | 4,150 | |
| 13 | `inside-bom` | 400 | 3,200 | |
| 14 | `inside-cosign` | 400 | 4,150 | |
| 16 | `inside-spiffe-and-spire` | 400 | 4,600 | |

Three posts of the series are already published and are NOT part of this run. No agent edits
them. Read them as fixed references: a post of this run agrees with them, and where one of them
is wrong, report it to the desk instead of contradicting it silently.

- 0 `kubernetes-security-tools-and-the-cks` (the overview)
- 3 `inside-seccomp-on-kubernetes`
- 15 `inside-falco`

Posts are `src/content/blog/<slug>.md`. Images are in `src/content/blog/images/`.

The full plan for the seventeen posts is in `plan.md` next to this file, and the decisions the
pilot run settled are in `orders/series.md`.

## Readers

Hardest to satisfy first.

1. Platform teams and security engineers who run the tool in production (they install it, tune it
   and debug it).
2. CKS candidates (they have to finish a task with the tool in a terminal, with only the allowed
   documentation open).
3. Application teams whose workload the tool blocks or flags (they read its output and fix a
   manifest or an image).

Deep dives are 400 level: mechanisms, real identifiers, defaults with values, failure modes. The
overview is a map of what it takes to secure a cluster end to end: what each tool does, where it
acts and what that place cannot see. The CKS mapping is its last part.

## Evidence

A source is one of:

- the project's own source code at the release tag the post names;
- the project's own documentation for that release;
- kubernetes.io, the Linux kernel documentation and man pages;
- for anything about the exam: the CNCF curriculum PDF and the Linux Foundation candidate
  documentation, both on disk in `sources/cks-curriculum/`.

Two more sources the desk accepted for this run, each for one purpose only: cisecurity.org for
what the CIS Kubernetes Benchmark is and who publishes it (post 1), and www.wireguard.com for the
WireGuard protocol itself (post 6). A specification the tool implements (SPDX, CycloneDX, in-toto,
the SPIFFE standards, the OCI specifications, the Dockerfile reference) counts as the project's
own documentation for the posts that name it.

Memory, blog posts, forum answers and training-vendor pages are not sources. Most of the releases
below are newer than anything an agent remembers, so a remembered flag, default or file path is
a guess until it is read at the tag.

The O'Reilly book ("Certified Kubernetes Security Specialist (CKS) Study Guide", Benjamin Muschko,
2023) prompted the series. Nobody on the desk has the text. A post may say that the book covers a
tool where `plan.md` says so (Daniel confirmed it). A post never quotes it, paraphrases it or
says what it teaches.

The exam itself is under a confidentiality agreement. A post describes the curriculum, the
allowed documentation and the public candidate instructions. It never describes an exam task.

Was anything run: nothing was run on a Kubernetes cluster for any post of this series, and
every post says so. The container has a Docker client and no daemon. Static command-line tools
were run in the session's Linux container while drafting, with the command and raw output saved
under `runs/<slug>/`. A block of output in a post is either pasted from a file in `runs/<slug>/`
or quoted from the project's documentation or source with a link. An auditor checks a pasted
block against its file. Each writer's hand-back, with what was run, what could not be confirmed
and where the pinned release differs from what is commonly written, is `handback/<slug>.md`. Read
the one for your post.

Release binaries already in `bin/` (downloaded 2026-12-28 from each project's GitHub release
assets; "verified" means the project's published checksum file matched):

- `bin/kube-bench/x/kube-bench` `0.17.0` (verified), with its `cfg/` directory next to it
- `bin/gator/gator` `v3.24.0` (no checksum file found under the names tried; sha256 `64d74006...`)
- `bin/opa/opa` `1.23.3` (verified)
- `bin/hadolint/hadolint` `2.18.0` (verified by its writer against the release's `checksums.sha256`)
- `bin/kubesec/kubesec` `2.15.0` (verified by its writer against the release's `kubesec_checksums.txt`)
- `bin/kube-linter/kube-linter` `0.8.3` (no checksum file found; sha256 `1a6d8419...` for the tarball)
- `bin/trivy/x/trivy` `0.77.0` (verified)
- `bin/bom/bom` `v0.8.0` (verified)
- `bin/cosign/cosign` `v3.1.7` (verified)
- `bin/istioctl/istioctl` `1.32.2` (verified)
- `bin/spire/x/spire-1.17.0/bin/` `spire-server`, `spire-agent` `1.17.0` (verified)
- `bin/falco/` Falco `0.45.2` (GPG signature verified)

The downloads are in each tool's `dl/`. Do not `go install` a tool that is in this list. The
container has four CPUs and fourteen writers share it: do not compile large Go projects. A tool
that needs a vulnerability database or a registry may find the host blocked by the session
proxy; if so, say what was blocked in the hand-back and show no output for it.

Already on disk (read, never execute):

- `sources/cks-curriculum/` (CNCF CKS curriculum v1.37 as PDF and text, the v1.29 curriculum for
  comparison, the repo README as `cncf-curriculum-README.md`, and the Linux Foundation pages "Resources Allowed", "Important
  Instructions: CKS" and the CKA/CKAD/CKS FAQ, all fetched 2026-12-28)
- `sources/cks-curriculum-old-versions/` (every CKS curriculum PDF the CNCF repo keeps, v1.19 to v1.34)
- Source trees at the pinned tags, one directory each: `kubernetes-v1.37.4/`,
  `kubernetes-website-release-1.37/` (pages fetched one at a time, not the whole site),
  `containerd-v2.4.4/`, `runc-v1.6.1/`, `runtime-spec-v1.3.0/`, `security-profiles-operator-v1.1.3/`,
  `kube-bench-v0.17.0/`, `apparmor-v5.0.2/`, `gvisor-release-20261228.0/`, `kata-containers-4.5.0/`,
  `cilium-v1.20.6/` (its documentation is in `Documentation/`), `istio-1.32.2/`, `istio-api-1.32.2/`,
  `istio-ztunnel-1.32.2/`, `istio-io-release-1.32/` (some pages), `gatekeeper-v3.24.0/` (its
  documentation is in `website/`), `opa-v1.23.3/`, `hadolint-v2.18.0/`, `kubesec-v2.15.0/`,
  `kube-linter-v0.8.3/`, `trivy-v0.77.0/` (documentation in `docs/`), `trivy-operator-v0.37.0/`,
  `bom-v0.8.0/`, `cosign-v3.1.7/`, `policy-controller-v0.15.1/`, `spire-v1.17.0/`,
  `spiffe-csi-v0.4.0/`, `spire-controller-manager-v0.8.1/`, and the Falco trees of the pilot.
  The directories without a tag in their name (`cilium/`, `spiffe/`, ...) hold single README or
  documentation pages the overview's writer fetched.
- Fetch what is missing (a project's documentation site, a standard, a second repository) into a
  new directory of its own. Do not download again what is listed here.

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

- **Every post keeps at least one chart, its diagrams and its code snippets.** Daniel asked for all
  three. A chart may be replaced by a better one built from real counts. It is never deleted to
  save words: cut prose instead, or shorten its alt text.

- Mode: full, on fourteen new posts. The three published posts are edited only by the desk.
- Date to stamp in version paragraphs: 2026-12-28. Do NOT add `updatedDate` to any post: none of
  the fourteen has been published. This overrides the briefs.
- Text the owner worded, not to be rewritten: none
- Lint errors to leave alone: none
- A continuity reader or editor reads all seventeen posts and reports or changes only the
  fourteen of this run. What it finds wrong in posts 0, 3 or 15 it reports to the desk.

## What the runs cost

Pilot, three posts: 4.6 million subagent tokens. Full run, fourteen posts: drafting 3.19M, audit
4.21M, revise 9.02M (interrupted once by a usage limit), evaluate 2.87M, polish 2.75M, re-check
1.74M: 23.8M in all, 1.7M per post.
