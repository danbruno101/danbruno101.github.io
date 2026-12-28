# Run context: Upstream Kubernetes on a cloud

Saved from the run of 2026-12-26. Copy to `<work>/context.md`, then update "This run" and the
source list for the new run.

## Posts

In reading order. `n` is the order number the workflows use.

| n | slug | level | word limit | note |
|---|------|-------|------------|------|
| 0 | `upstream-kubernetes-on-a-cloud` | overview, 200-300 | 3,550 | Depth here means a clearer map and correct pointers, not more mechanism. |
| 1 | `inside-cluster-api-and-kubeadm` | 400 | 4,400 | |
| 2 | `inside-the-cloud-controller-manager` | 400 | 4,300 | Load balancers and routes are pointers on purpose: posts 3 and 4 own them. |
| 3 | `inside-the-service-load-balancer-controller` | 400 | 4,400 | |
| 4 | `inside-pod-networking-on-a-cloud` | 400 | 4,450 | |
| 5 | `inside-the-apiserver-network-proxy` | 400 | 4,300 | |
| 6 | `inside-a-csi-driver` | 400 | 4,350 | |
| 7 | `inside-the-kubelet-credential-provider` | 400 | 4,450 | |
| 8 | `inside-cluster-autoscaler-and-karpenter` | 400 | 4,600 | |

Posts are `src/content/blog/<slug>.md`. Images are in `src/content/blog/images/`. The limits are
the lengths after the 2026-12-26 run: a later run holds them unless the owner says otherwise.

## Readers

Hardest to satisfy first.

1. Platform teams porting their own Kubernetes to one or more clouds (they install and debug).
2. Neoclouds building a managed Kubernetes offering (they write the per-cloud code).
3. Hyperscaler engineers on the GKE, AKS, EKS and OKE teams (they support and extend the upstream
   code).

Component posts are 400 level: mechanisms, real identifiers, defaults with values, failure modes.

## Evidence

A source is upstream source code at the release tag a post names in its closing paragraph, the
project's own docs at that tag, or kubernetes.io. Memory, blog posts and forum answers are not.
Nothing was run on a live cluster for these posts, and every post says so. A cloud session has a
Docker client and no daemon, so a local cluster is not possible there.

Sources are not kept between sessions. Download what a post names into `<work>/sources/`:

- Go modules: `https://proxy.golang.org/<lower-case module>/@v/<version>.zip`
- Single files: `https://raw.githubusercontent.com/<org>/<repo>/<tag>/<path>`
- Whole repos: `https://codeload.github.com/<org>/<repo>/tar.gz/refs/tags/<tag>`
- Docs: `https://kubernetes.io/docs/...`

Plain `curl -sL` works through the session proxy. No `gh`, no `git clone`.

## This run

- Mode: <audit | full | refresh | idea>
- Base git ref (the "before"): `<ref>`
- Date to stamp in `updatedDate` and in version paragraphs: <YYYY-MM-DD>
- Text the owner worded, not to be rewritten: the overview's intro, from the opening to the end
  of the three reader bullets.
- Lint errors to leave alone: the overview's one `[error]`, rule `narration`, on its opening line.
- For idea or refresh mode, the brief from the owner: <the idea, or the release to refresh against>
