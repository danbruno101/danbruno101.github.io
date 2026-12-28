---
title: "Inside SPIFFE and SPIRE"
description: "How a workload gets an identity without a secret: what a pod has already, SPIFFE IDs, SVIDs, trust bundles and the Workload API, SPIRE's server and agent, node and workload attestation on Kubernetes, entries from ClusterSPIFFEID objects, the CSI driver, default lifetimes and rotation, and what to check when a workload gets no identity."
pubDate: 2026-12-28T04:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 16
---

A pod that talks to a database usually starts with a password in a Secret. Someone typed that password into a manifest or a pipeline, so it existed outside the pod first, and it stays valid until someone rotates it. Moving the password to a secret store does not end the chain: the pod then needs a credential to log in to the store.

On a node that runs a SPIRE agent, a process opens a Unix socket, presents nothing and receives a certificate that expires in about an hour. Run for this post with `spire-agent api fetch x509`, in one Linux container with no Kubernetes:

```text
Received 1 svid after 1.941924ms

SPIFFE ID:		spiffe://example.org/workload
SVID Valid After:	2026-12-28 18:51:51 +0000 UTC
SVID Valid Until:	2026-12-28 19:52:01 +0000 UTC
CA #1 Valid After:	2026-12-28 18:51:45 +0000 UTC
CA #1 Valid Until:	2026-12-29 18:51:55 +0000 UTC
```

The first pair of dates is the workload's certificate, the second the authority that signed it.

SPIFFE is a set of standards for workload identity: a name (the SPIFFE ID), a document that proves it (the SVID) and a local API that hands the document out. SPIRE is the reference implementation: a server that signs SVIDs, and an agent on every node that works out which process is asking.

Neither is in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam. They are my addition to this series, for secretless authentication, and [the overview](/blog/kubernetes-security-tools-and-the-cks/) places them among its sixteen tools. This post follows one identity from the node to the workload, for three readers:

- **Platform teams** who run the server and the agents and have to decide who may give a workload a name.
- **CKS candidates** who want to know where the curriculum's ServiceAccount and Secret lines stop.
- **Application teams** whose pod gets `no identity issued` where it expected a certificate.

Everything below was read from SPIRE `v1.17.0`, `spiffe-csi` `v0.4.0`, `spire-controller-manager` `v0.8.1`, the SPIFFE standards at commit `14c9d4f` and Kubernetes `v1.37.4`; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 has no line for workload identity beyond what Kubernetes issues, so SPIFFE and SPIRE belong to no domain: their status is "my addition". Two lines cover what a pod has instead. Cluster Hardening (15%) says "Exercise caution in using service accounts e.g. disable defaults, minimize permissions on newly created ones", and Minimize Microservice Vulnerabilities (20%) says "Manage kubernetes secrets". Both are answered by built-ins ([What Kubernetes ships itself](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for SPIFFE or SPIRE. One page under `kubernetes.io/docs/` names SPIFFE: [Service Accounts](https://v1-37.docs.kubernetes.io/docs/concepts/security/service-accounts/) lists SPIFFE SVIDs among the alternatives to ServiceAccount tokens.

## What a pod has without SPIRE

Kubernetes already gives a pod one credential that nobody had to put there. The kubelet requests a ServiceAccount token through the `TokenRequest` API and mounts it as a projected volume ([Service Accounts](https://v1-37.docs.kubernetes.io/docs/concepts/security/service-accounts/)). The token is a JSON Web Token (JWT). Its lifetime defaults to one hour, and the kubelet replaces it once it is older than 80% of that ([projected volumes](https://v1-37.docs.kubernetes.io/docs/concepts/storage/projected-volumes/), [service account configuration](https://v1-37.docs.kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/)). It stops in three places:

- **Its subject is a ServiceAccount.** Two Deployments that share a ServiceAccount share an identity.
- **It is a bearer token.** Whoever receives it can present it again until it expires, and it cannot be the client certificate of a mutual TLS connection.
- **The verifier has to trust this cluster.** Another service validates the token through this cluster's `TokenReview` API or through OIDC discovery of its issuer.

Kubernetes v1.37 also has a certificate path: with a `podCertificate` projected volume the kubelet generates a key, creates a `PodCertificateRequest` and refreshes the certificate. The feature gate is GA in `v1.37.4` ([`kube_features.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/features/kube_features.go)), and Kubernetes ships no signer for it. The one well-known signer name, `kubernetes.io/kube-apiserver-client-pod`, "is currently unimplemented" ([`types.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/api/certificates/v1/types.go)). SPIRE `v1.17.0` signs on its own path, and its source never mentions `PodCertificateRequest`.

## SPIFFE, the standard

SPIFFE is a set of documents in [`spiffe/spiffe`](https://github.com/spiffe/spiffe/tree/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards).

**The SPIFFE ID** is a URI of the form `spiffe://trust-domain-name/path` ([SPIFFE-ID](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE-ID.md)). The trust domain name is the authority part, in lower case, and nobody registers it: "there is no centralized authority". The administrator defines the path. The standard's own example maps a Kubernetes ServiceAccount:

```text
spiffe://k8s-west.example.com/ns/staging/sa/default
```

**The SVID** (SPIFFE Verifiable Identity Document) carries one SPIFFE ID and is signed by an authority of its trust domain. Two formats are stable; a third, the WIT-SVID, is marked "Incubating".

- **X.509-SVID.** A certificate with the SPIFFE ID as a URI subject alternative name (SAN). It "MUST contain exactly one URI SAN" ([X509-SVID](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/X509-SVID.md)). The workload holds the private key, so the SVID can be either end of a mutual TLS connection.
- **JWT-SVID.** A JWT whose `sub` claim is the SPIFFE ID. The `aud` and `exp` claims are mandatory, and a validator rejects a token whose audience is not its own ([JWT-SVID](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/JWT-SVID.md)). It is a bearer token, for "asserting identity across Layer 7 boundaries".

**The trust domain** is "an identity namespace which is backed by an issuing authority with a set of cryptographic keys". **The trust bundle** is the public half of those keys, as a JWK Set ([Trust Domain and Bundle](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Trust_Domain_and_Bundle.md)). A validator picks the bundle by the trust domain in the peer's ID. With no matching bundle, "the peer is untrusted" ([Workload API](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Workload_API.md)).

**The Workload API** is a gRPC service on a local endpoint, normally a Unix domain socket, that a client finds through the environment variable `SPIFFE_ENDPOINT_SOCKET` ([Workload Endpoint](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Workload_Endpoint.md), [Workload API](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Workload_API.md)). `FetchX509SVID` is a stream: each message holds every SVID the caller is entitled to, the private keys and the bundles, and the server sends a new message when any of them changes. `FetchJWTSVID` returns a token for the requested audience.

The caller presents no credential, by rule. A workload that is starting has no secret yet, so the endpoint "MUST NOT require any direct authentication of its clients", and the implementation identifies the caller out of band. A client sends only the gRPC metadata key `workload.spiffe.io: true`, a guard against server-side request forgery. A caller with no identity gets the gRPC code `PermissionDenied`.

**Federation** is one trust domain fetching another's bundle from an HTTPS bundle endpoint ([Federation](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Federation.md)).

## SPIRE: a server, and an agent on every node

SPIRE has two binaries. `spire-server` holds the signing keys of one trust domain and a datastore of registration entries, the rules that say which workload gets which SPIFFE ID. `spire-agent` runs on every node, serves the Workload API there and caches the SVIDs of the workloads on its node. On the same socket it serves Envoy's Secret Discovery Service (SDS).

![Where SPIRE sits on a Kubernetes cluster. Outside the node: the kube-apiserver and a spire-server pod that also runs the spire-controller-manager. On each node: a spire-agent pod with the spiffe-csi-driver, the kubelet, and a workload pod with a CSI volume and no secret. Five numbered arrows, in order: the agent attests its node to the server, the server checks the token with the kube-apiserver, the controller manager writes entries, the workload calls the agent, the agent asks the kubelet for pods.](./images/spire-on-kubernetes.svg)

*Two SPIRE processes and two helper projects.*

Two attestations replace the secret. Attestation here establishes who is asking, unlike the signed statement of [Inside cosign](/blog/inside-cosign/). In node attestation the agent proves to the server which node it runs on. In workload attestation the agent works out which process is on the other end of the socket. Both are plugins, configured as `NodeAttestor` and `WorkloadAttestor` ([`spire_server.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/spire_server.md), [`spire_agent.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/spire_agent.md)). An attestor reports selectors, `type:value` facts about a node or a process.

A workload's private key is generated on its node. For each entry the agent creates a key and a certificate signing request (CSR), and sends only the CSR to the server ([`sync.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/agent/manager/sync.go)). It does so before any workload calls, for up to `x509_svid_cache_max_size` entries (1000 by default), and on demand past that. The agent therefore usually holds the SVID before the workload asks, and attestation decides who receives it.

![Sequence in three phases. At start the agent attests its node to the server and receives its own X.509-SVID and the trust bundle. For each entry it sends a CSR and receives an X.509-SVID. When a workload calls FetchX509SVID with no credential, the agent finds the pod through the kubelet and returns the SVID, key and bundle.](./images/spire-svid-sequence.svg)

*Three phases: the agent's own identity, the SVIDs of its entries, then each caller.*

## Node attestation on Kubernetes

On Kubernetes the agent's proof is a projected ServiceAccount token, and the plugin on both sides is `k8s_psat`. Nothing secret is placed on the node first: no certificate, and no join token (a one-time token generated on the server).

- **What the agent presents.** The token at `/var/run/secrets/tokens/spire-agent`, projected into the agent pod with the audience `spire-server`, and the `cluster` name from its plugin configuration ([agent plugin](https://github.com/spiffe/spire/blob/v1.17.0/doc/plugin_agent_nodeattestor_k8s_psat.md)).
- **How the server checks it.** In this order ([`psat.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/server/plugin/nodeattestor/k8spsat/psat.go)):
  - It refuses a cluster name that is not a key of `clusters` in its own configuration, with `not configured for cluster`.
  - It sends the token to the `TokenReview` API with that audience.
  - It compares the ServiceAccount with that cluster's `service_account_allow_list`.
  - It reads the pod the token is bound to, compares its UID with the token's, and reads the pod's node.
- **What the server needs.** `get` on pods and nodes, and `create` on `tokenreviews`.
- **What the agent gets.** An X.509-SVID for an ID built from the node's UID, plus selectors such as `k8s_psat:agent_ns` and `k8s_psat:agent_node_name` ([server plugin](https://github.com/spiffe/spire/blob/v1.17.0/doc/plugin_server_nodeattestor_k8s_psat.md)):

```text
spiffe://<trust domain>/spire/agent/k8s_psat/<cluster>/<node UID>
```

The agent authenticates the server before it sends that token, against the bootstrap trust bundle at `trust_bundle_path` ([`spire_agent.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/spire_agent.md)). In the `spiffe-csi` example that file comes from the ConfigMap `spire-bundle`, so whoever can write that ConfigMap decides which server a new agent trusts.

## Workload attestation: from a socket to a pod

The agent has to turn a socket connection into a pod without asking the caller anything. The `k8s` workload attestor does it in five steps ([plugin](https://github.com/spiffe/spire/blob/v1.17.0/doc/plugin_agent_workloadattestor_k8s.md), [`k8s.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/agent/plugin/workloadattestor/k8s/k8s.go)).

1. **The caller's PID.** The kernel reports it for the socket through `SO_PEERCRED` ([`uds_linux.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/common/peertracker/uds_linux.go)). The agent keeps a handle on that process and checks it after the attestors return, so a reused PID fails the call.
2. **The pod UID and the container ID.** The plugin reads them from `/proc/<pid>/cgroup`. A caller with no container ID in its cgroups is not a pod and gets no `k8s` selectors.
3. **The pod.** The plugin requests `/pods` from the kubelet on port `10250`, by default with the agent's own ServiceAccount token, and looks for the container ID in each pod's status. A container can call before the kubelet reports its ID, so the plugin retries up to 60 times, 500 ms apart (`max_poll_attempts`, `poll_retry_interval`). All callers on the node share those requests.
4. **The selectors.** The pod becomes a list of selectors. The plugin documents fifteen, among them `k8s:ns`, `k8s:sa` and `k8s:pod-uid`. With a `sigstore` block it adds ten about the image's signature, which ties an identity to a signed image ([Inside cosign](/blog/inside-cosign/)). To find cosign v3 bundles, set `registry_referrers = true` in that block (default `false`).
5. **The match.** The agent returns the SVID of every cached entry whose selectors are all in the caller's list.

The documentation states a limit of step 2: cgroup membership "is an authoritative identity signal only against unprivileged workloads". Root on the node "can change cgroup membership and can access the agent's credentials".

## Registration entries

An entry holds a SPIFFE ID, a parent ID and a list of selectors. The parent ID names the agent, or group of agents, that may issue the SVID. Until an entry matches, the Workload API refuses the caller. The run at the top of this post used a join token and the `unix` workload attestor, without Kubernetes. The first call came before the workload had an entry:

```text
rpc error: code = PermissionDenied desc = no identity issued
```

The entry was then created with `spire-server entry create` and the selector `unix:uid:0`. The agent syncs entries every 5 seconds (`sync_interval`), and the next call returned the SVID.

On Kubernetes `spire-controller-manager` creates the entries. It watches pods and `ClusterSPIFFEID` objects and keeps the server's entries in step ([README](https://github.com/spiffe/spire-controller-manager/blob/v0.8.1/README.md)). Quoted from its [documentation](https://github.com/spiffe/spire-controller-manager/blob/v0.8.1/docs/clusterspiffeid-crd.md), with the template string split over two lines:

```yaml
apiVersion: spire.spiffe.io/v1alpha1
kind: ClusterSPIFFEID
metadata:
  name: backend-workloads
spec:
  spiffeIDTemplate: "spiffe://domain.test/ns/{{ .PodMeta.Namespace }}\
    /sa/{{ .PodSpec.ServiceAccountName }}"
  namespaceSelector:
    matchLabels:
      backend: "true"
```

`podSelector` narrows the selection further, and `ttl` and `jwtTtl` cap the SVID lifetimes.

- **One entry per selected pod.** The controller writes it once the pod has a node ([`entries.go`](https://github.com/spiffe/spire-controller-manager/blob/v0.8.1/pkg/spireentry/entries.go)).
  - Its selector is `k8s:pod-uid:<uid>`, plus any rendered from `workloadSelectorTemplates`.
  - Its parent ID is the `k8s_psat` ID of the agent on the pod's node, built from the controller's own `clusterName`.
  - It takes a few seconds to reach the agent. The server reloads its entry cache every 5 seconds (`cache_reload_interval`), the agent's next sync brings the entry, and the agent then requests the SVID.
  - A container that calls the Workload API before that can get `PermissionDenied`. The standard expects it: a client "MAY retry with a backoff".
- **One cluster name in three places.** The same name has to be `cluster` in the agent's `k8s_psat` plugin, a key of `clusters` in the server's, and `clusterName` in the controller manager's configuration.
  - If the third differs, node attestation still succeeds. The controller writes every entry under a parent ID that no agent has.
  - `spire-server entry show` lists those entries, but no agent receives them, and the workloads get `no identity issued`.
  - To check, compare `SPIFFE ID` in `spire-server agent list` with `Parent ID` in `entry show`.
- **RBAC decides who names workloads.** Guard `clusterspiffeids` and `clusterstaticentries` in the API group `spire.spiffe.io`.
  - A `ClusterSPIFFEID` can give a pod any name in the trust domain. Its `admin` field marks a workload that "can access SPIRE administrative APIs".
  - A `ClusterStaticEntry` writes an entry with any `spiffeID`, `parentID` and `selectors`.
  - `pods/exec` on the server pod is the same power. The `spire-server` CLI is in the image, and the `spiffe-csi` example registers its workload through `kubectl exec`.

## Getting the socket into a pod

The agent's socket is on the node, and a pod reaches it through a volume. A `hostPath` volume would work, but the Baseline level of the [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) forbids it. The `spiffe-csi` driver runs beside the agent on every node and bind-mounts the socket directory into the pod as a read-only CSI ephemeral volume ([README](https://github.com/spiffe/spiffe-csi/blob/v0.4.0/README.md)). The Restricted level allows `csi` volumes. Quoted from the `spec` of the project's [example](https://github.com/spiffe/spiffe-csi/blob/v0.4.0/example/config/workload.yaml), without its two image lines:

```yaml
spec:
  containers:
  - name: example-workload
...
    volumeMounts:
    - name: spiffe-workload-api
      mountPath: /spiffe-workload-api
      readOnly: true
    env:
    - name: SPIFFE_ENDPOINT_SOCKET
      value: unix:///spiffe-workload-api/spire-agent.sock
  volumes:
  - name: spiffe-workload-api
    csi:
      driver: "csi.spiffe.io"
      readOnly: true
```

The volume is the agent's whole socket directory, so the file name in `SPIFFE_ENDPOINT_SOCKET` is that of the agent's `socket_path`: `spire-agent.sock` here, `api.sock` by default.

## Lifetimes and rotation

SPIRE's defaults are short, and every credential is replaced before it expires.

![Default lifetimes in SPIRE v1.17.0 and when each credential is replaced. X.509 CA and JWT signing key, ca_ttl, 24 hours: the next one is prepared at 12 hours and activated at 20 hours. Workload X.509-SVID and agent SVID, 1 hour each: replaced between 27 and 33 minutes. JWT-SVID, 5 minutes: served from the agent's cache until 2 min 15 s to 2 min 45 s.](./images/spire-default-lifetimes.svg)

*Read from the constants in the `v1.17.0` source.*

The defaults are constants in [`builder.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/server/credtemplate/builder.go): 24 hours for a CA (`ca_ttl`), 1 hour for an X.509-SVID (`default_x509_svid_ttl`) and 5 minutes for a JWT-SVID (`default_jwt_svid_ttl`). The agent's own SVID takes the X.509-SVID value unless `agent_ttl` is set. A certificate's `NotBefore` is 10 seconds before the signing time (`NotBeforeCushion`), so the SVID at the top of this post is valid for one hour and ten seconds.

The agent rotates an X.509-SVID once half its lifetime is left. A jitter of 10% of that half spreads the renewals ([`rotationutil.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/common/rotationutil/rotationutil.go)). The new SVID goes out on every open `FetchX509SVID` stream. A JWT-SVID is never pushed. The agent requests one when a workload asks, caches it per SPIFFE ID and audience, and hands the same token to later calls until half its lifetime is gone. A token from `FetchJWTSVID` can therefore have as little as 2 minutes 15 seconds left.

The server prepares the next CA when half of the current one's lifetime is left, or thirty days if that is less ([`slot.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/server/ca/manager/slot.go)). It activates that CA when one sixth is left, or seven days if that is less ([`lifetime.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/server/ca/lifetime.go)). Until then the current CA signs, and SPIRE caps an SVID at the expiry of its CA. A longer SVID TTL can therefore come out shorter than requested, and the documentation gives the rule:

```text
SVID TTL <= min(authority lifetime / 6, 7 days)
```

The server logs a warning tagged `alert_type=shortened_lifetime` when a default TTL breaks the rule at startup, or an entry's TTL does when the entry is created or updated.

## Who consumes an SVID

The documentation names three kinds of consumer.

- **A workload or its proxy.** SPIRE's [README](https://github.com/spiffe/spire/blob/v1.17.0/README.md) lists Workload API libraries for Go and Java. Envoy asks the agent over SDS for the resource `default` for the SVID and `ROOTCA` for the bundle.
- **A service mesh.** Istio issues SPIFFE IDs from `istiod`'s own CA by default, not from SPIRE ([Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/)). Cilium's mutual authentication uses SPIRE, and the Cilium `v1.20.6` documentation marks it deprecated ([Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/)).
- **A system that trusts an OIDC issuer.** SPIRE ships an [OIDC discovery provider](https://github.com/spiffe/spire/blob/v1.17.0/support/oidc-discovery-provider/README.md) that serves `/.well-known/openid-configuration` and the JWT signing keys at `/keys`. A relying party that accepts an OIDC issuer can then validate a JWT-SVID, with no stored key.

## In production

Running SPIRE means running a certificate authority, and the decisions are the ones a CA brings.

**How it is installed.** The server runs with `spire-controller-manager` in the same pod. The agent is a DaemonSet. The `spiffe-csi` driver runs in the agent's pod or in a DaemonSet of its own.

**The server and its datastore.** SQLite "is the default datastore", which fits one server. For more than one, all servers of a trust domain read and write one shared datastore, PostgreSQL or MySQL through the `sql` plugin, and each keeps its own CA ([`scaling_spire.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/scaling_spire.md)).

**When no server is reachable.** Agents serve the X.509-SVIDs they hold and renew none. With the defaults a workload's SVID then has between 27 and 60 minutes left. A JWT-SVID gives less, because the agent needs the server for each new audience and each refresh. It retries for up to 30 seconds, then:

- With an unexpired token in its cache, it logs `Unable to renew JWT; returning cached copy` and returns that token. That lasts under 5 minutes.
- For a new audience, the call fails.

The agent's `availability_target` moves rotation earlier, for X.509-SVIDs only. Its minimum is 24 hours, and the SVID lifetime has to be over 12 hours longer than the target. By the one-sixth rule, an SVID of more than 36 hours needs a `ca_ttl` above nine days.

**An upstream authority.** By default each server's CA is self-signed. An `UpstreamAuthority` plugin makes it an intermediate of an existing PKI. The plugins include `disk`, `vault` and `cert-manager`. `ca_ttl` then becomes the lifetime the server requests. If the upstream issues less, the server logs a warning that starts with `Upstream authority issued an X509 CA`, with the same `alert_type` tag.

**What it costs.** The manifests are the `spiffe-csi` example's.

- **The agent's host access.** It runs with `hostPID: true` and `hostNetwork: true`. The example gives the attestor no node name, so the attestor reaches the kubelet on `127.0.0.1`, which needs host networking.
- **The agent's kubelet permission.** `get` on `nodes/pods` is enough in `v1.37.4` (read from source, not run).
  - `/pods` is the only kubelet path the attestor requests. With the `KubeletFineGrainedAuthz` gate, which is locked on, the kubelet checks it against `nodes/pods` before `nodes/proxy`.
  - The example's ClusterRole grants `get` on `nodes/proxy` instead. The Kubernetes documentation says that permission "is not a read-only permission, and authorizes executing commands in any container running on the node" ([kubelet authorization](https://v1-37.docs.kubernetes.io/docs/reference/access-authn-authz/kubelet-authn-authz/)).
- **The CSI driver.** Its container is `privileged: true` and mounts `/var/lib/kubelet/pods` with `mountPropagation: Bidirectional`. The Baseline level forbids host namespaces, `hostPath` volumes and privileged containers, so the SPIRE namespace cannot enforce it.
- **The server.** Its memory and CPU use "tends to grow proportionally to the number of Workload Registration entries", and the controller manager writes one entry per pod.
- **The applications.** Each has to speak the Workload API or sit behind a proxy that does.

**What it cannot do.** SPIRE issues identities. Which SPIFFE ID may call which service is decided elsewhere, in what its README calls "authorization policy engines and service meshes". The TLS handshake belongs to the workload or its proxy. An SVID cannot be taken back: the standard says its assertions "will be considered valid for the lifetime of the SVID".

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# Cluster-scoped: what the controller did with one ClusterSPIFFEID (status.stats)
kubectl get clusterspiffeid <name> -o yaml

# SPIRE namespace: the agent's log on the pod's node
kubectl logs -n <spire-namespace> <spire-agent-pod> -c spire-agent

# The spire-server CLI is in the server container (same for "agent list")
kubectl exec -n <spire-namespace> <spire-server-pod> -c spire-server -- \
  /opt/spire/bin/spire-server entry show -selector k8s:pod-uid:<pod-uid>
```

- **The workload gets `PermissionDenied` with `no identity issued`** (run).
  - No entry on this agent matches the caller. The agent logs `No identity issued` with `registered=false`, and with the caller's selectors if `log_selectors` lists their prefixes.
  - At log level `DEBUG` the agent prints `PID attested to have selectors` with the full list.
  - In a pod's first seconds the entry is still on its way. After that, one of these is wrong:
    - No `ClusterSPIFFEID` selects the pod.
    - The pod's namespace matches `ignoreNamespaces` (by default `kube-system`, `kube-public` and `spire-system`).
    - The controller's `clusterName` differs from the agent's `cluster`.
  - `status.stats` on the `ClusterSPIFFEID` counts `podsSelected`, `namespacesIgnored`, `podEntryRenderFailures` and `entryFailures`. A template with a trust domain other than the controller's `trustDomain` is a render failure.
- **The workload gets `Unavailable` with `workload attestation failed`.**
  - Every workload attestor on the agent failed. The agent logs `workload attestor "k8s" failed` with the cause: see the next two symptoms.
  - Both come only after the plugin's 60 attempts, so the call hangs for about 30 seconds or longer.
  - If a second attestor such as `unix` succeeds, the log line is the same but the caller gets `no identity issued`: its list has no `k8s` selectors.
- **The agent's log says the kubelet request failed.**
  - `unexpected status code on pods response: 401`: the kubelet does not accept the token. It needs `--authentication-token-webhook` and a reachable API server.
  - `unexpected status code on pods response: 403`: the agent's ClusterRole has neither `nodes/pods` nor `nodes/proxy`.
  - `unable to perform request`: the HTTPS request failed.
    - `kubelet_ca_path` defaults to the cluster CA, and "By default the kubelet serving certificate deployed by kubeadm is self-signed" ([kubeadm certificates](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/kubeadm/kubeadm-certs/)).
    - There the check fails until the kubelets run with `serverTLSBootstrap: true` and their serving CSRs are approved.
    - The `spiffe-csi` example sets `skip_kubelet_verification = true` and trusts any kubelet that answers.
- **The agent's log says `no selectors found after max poll attempts`.** The caller's container ID was never in the kubelet's pod list.
  - The plugin searches `containerStatuses` and `initContainerStatuses` only, so a call from an ephemeral container (`kubectl debug`) ends here.
  - The documentation also names pods "that use lifecycle hooks to alter pod start behavior", such as Istio workloads with `holdApplicationUntilProxyStarts` set to true.
  - `disable_container_selectors = true` makes the plugin attest such a pod with pod-level selectors, which is enough for a `k8s:pod-uid` entry. It covers every pod on the agent, so entries that rely on `k8s:container-name` or `k8s:container-image` stop matching.
  - A gVisor sandbox needs that setting and two more ([`gvisor.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/gvisor.md), [Inside gVisor](/blog/inside-gvisor/)):
    - `--host-uds` set to `open` or `all` for `runsc`.
    - `allow_pidfd_uid_gid_mismatch = true` on the agent, which needs Linux 6.5 or later on the node.
- **The CSI volume does not mount.**
  - The driver logs `Failed to publish volume` with the reason.
  - `csi.readOnly must be set to 'true'`: the volume has no `readOnly: true`.
  - `only ephemeral volumes are supported`: the volume is not inline in the pod.
  - A pod that uses the volume cannot finish terminating while the driver is down.
- **A peer rejects the SVID as expired or not yet valid.**
  - Expired: the workload read its SVID once and never again, or no server was reachable for longer than the SVID had left.
  - Not yet valid: the verifier's clock is more than 10 seconds behind the signing server's.
- **The agent logs `Could not reattest agent`.**
  - A `k8s_psat` agent is re-attestable and repeats node attestation each time its SVID is due.
  - The server logs the reason, such as `is not an allowed service account` or `not configured for cluster`.
  - An agent that used a join token cannot re-attest. It renews its SVID while the old one is valid, and a failure logs `Could not rotate agent SVID`. Once that SVID has expired, the agent needs a new token, which gives it a new agent ID.

## Where each reader goes next

This is the last post of the series.

- **Platform teams.** Decide who may create `ClusterSPIFFEID` and `ClusterStaticEntry` objects before the first workload gets a name, and set `ca_ttl` to at least six times the longest SVID lifetime. Then compare with a mesh that issues SPIFFE IDs from its own CA: [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/).
- **CKS candidates.** Leave SPIRE out of exam preparation and practice the ServiceAccount and Secret lines the curriculum has. Check which other tools of this series have no line: [What is not in the curriculum](/blog/kubernetes-security-tools-and-the-cks/#what-is-not-in-the-curriculum).
- **Application teams.** Mount the CSI volume read-only, read `SPIFFE_ENDPOINT_SOCKET`, retry `PermissionDenied` with backoff at start, and keep the `FetchX509SVID` stream open so that rotation reaches the process. For encryption between nodes that asks nothing of the pod, read [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/).

The names in this post were checked against SPIRE `v1.17.0`, `spiffe-csi` `v0.4.0`, `spire-controller-manager` `v0.8.1`, the SPIFFE standards at commit `14c9d4f` of `spiffe/spiffe`, Kubernetes `v1.37.4` and its v1.37 documentation, Istio `1.32.2` and Cilium `v1.20.6` on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `spire-server` and `spire-agent` `1.17.0` release binaries were run as two local processes in a Linux container, with a join token, `insecure_bootstrap` and the `unix` workload attestor. They registered one workload, issued it an X.509-SVID and a JWT-SVID, and refused one call. If SPIRE behaves differently from what is described, I'd like to hear about it on the SPIFFE Slack (`slack.spiffe.io`).
