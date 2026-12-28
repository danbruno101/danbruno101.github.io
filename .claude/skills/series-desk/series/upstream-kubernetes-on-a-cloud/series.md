# Series decisions: Upstream Kubernetes on a cloud

As they stand after the run of 2026-12-26. Copy to `<work>/orders/series.md` and amend from the
new continuity findings. Posts are numbered as in `context.md`.

## Who owns what

The owner explains it. Every other post keeps one clause and a link.

- `spec.providerID`, its two writers, its readers and the write-once rule: post 0, "One field
  joins the components". Post 1 owns the Machine side of the match, post 8 how each autoscaler
  matches a VM to a Node.
- The two taints every new Node carries and who adds and removes each: post 0 states the rule.
  The full version, with each cloud's CCM manifest tolerations, is post 2 "Running it". Post 4
  keeps one sentence on the CNI DaemonSet's tolerations.
- `LoadBalancer` Go interface and what the controller expects of each method: post 3. Post 2 keeps
  the interface name and the link.
- `Routes` interface, the route controller, its start condition, the `--cluster-cidr` trap and who
  allocates `spec.podCIDRs`: post 4. Post 2 keeps one line and the link.
- How flags reach the kubelet (`kubeletExtraArgs`): post 1. Post 7 keeps its snippet with the two
  credential provider flags. Post 0 keeps the `cloud-provider` one.
- What `service-lb-controller` does with the Cluster Autoscaler taint and the exclude label: post 3.
  Posts 0 and 8 say what each autoscaler writes and link post 3 for the effect.
- Detaching volumes before a machine goes away, and the zone label agreement between the CCM and
  the CSI driver: post 6.
- Where the node image comes from: post 1, one sentence.
- Where the CCM runs and how it gets a cloud identity, per cloud: post 2 "Running it".
- What each autoscaler knows about volumes: post 8.
- `FailedCreatePodSandBox` has two diagnoses: a CNI `ADD` failure (post 4) and a private sandbox
  image (post 7). Each names the other in one clause with a link.
- Choosing between Cluster Autoscaler and Karpenter: post 8, "Choosing between them".

## Facts every post agrees on

- SIG Cloud Provider owns four of the eight components. A SIG "owns", a repo "is a subproject of".
  No post says "sponsors".
- The Cluster Autoscaler taint filters the Node set and does not trigger a load balancer sync.
  The Karpenter label does both, and Karpenter sets it when it terminates a Node.
- The kubelet writes `spec.providerID` at registration when started with `--provider-id`.
  Otherwise the CCM's `cloud-node-controller` fills it, only while it is empty.
- `kube-apiserver` adds `node.kubernetes.io/not-ready` at Node creation and
  `kube-controller-manager` removes it at `Ready`. A CCM DaemonSet that does not tolerate it gets
  no pod until a CNI config makes the Node `Ready`.
- A `NodeClaim`'s instance type list is alphabetical, not ordered by price.
- The credential provider depends on nothing the CCM writes. The first image a Node pulls is the
  sandbox image, which the plugin does not cover.
- The series reads Kubernetes at `v1.38.0`.

## Terms

- CCM controllers: real name in code font at first use in a post (`service-lb-controller`,
  `node-route-controller`, `cloud-node-controller`, `cloud-node-lifecycle-controller`), then "the
  Service controller", "the route controller", "the node controller", "the node lifecycle
  controller".
- `spec.providerID` for the Node field, `status.providerID` for the `NodeClaim` field, "provider ID"
  in prose for the string. No bare `providerID`.
- `Node` is the API object, "node" the machine or the network. Lower-case "pod".
- "cloud controller manager (CCM)" expanded at first use in every post.
- "CNI plugin" for the installed thing, "CNI" for the specification.
- "The provider" is qualified at first use in each section: "the infrastructure provider", "the
  CCM provider", "the Karpenter provider".
- "VM" for the thing a builder creates. "instance" only where a cloud API or an interface method
  uses the word. "Machine" only for the Cluster API kind.
- "GCP" for the cloud, `gce` only as the registered provider name.
- "start-up taint", hyphenated.
- Repository names in code font. Kubernetes minors in plain text with a "v" ("v1.31"). Exact tags
  in code font (`v1.38.0`).
- `kube-apiserver` for the binary, except in the product name "API server network proxy".
- The third reader group is "Hyperscaler engineers" everywhere.

## Shape

- Intro: the concrete failure first, then the component, the link to the overview, the three
  reader bullets, the versions line.
- `## When it does not work` near the end: symptom, cause, where to look. Its two-sentence
  disclaimer stays as it is. Every command in a bash block has a comment saying what it shows.
- The section for the reader who writes per-cloud code is "What a cloud has to write". Post 8 has
  two. Post 5 has none: the proxy has no per-cloud code.
- `## Where each reader goes next`: one intro sentence and three bold-led bullets, each ending on a
  link to a sibling post.
- Every post ends with the same unheaded closing paragraph: the versions checked, the date,
  "Nothing here was run on a live cluster for this post.", and the owning SIG's Slack channel.
- Headings are plain phrases. A component is referred to by name, not by its number.
- Go signatures in code blocks are wrapped to stay under 90 characters.

## Left open after the last run

- The "Where each reader goes next" bullets sometimes send a reader backwards or in a loop. The
  layout's Previous and Next links give the straight path.
- The start-up taint story is still told in three posts (0, 2, 4), shorter than before.
- The overview intro's list of what a neocloud writes omits the credential plugin (post 7) and the
  pod networking code (post 4). The intro is the owner's wording.
- Three diagrams were fixed in the SVG text and have no generator script. No generator scripts
  were kept for the others either: label fixes are made in the SVG, new diagrams with
  `scripts/svg_base.py`.
