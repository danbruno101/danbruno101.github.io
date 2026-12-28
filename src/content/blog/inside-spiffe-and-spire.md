---
title: "Inside SPIFFE and SPIRE"
description: "How a workload gets an identity without a secret: what a pod has already, SPIFFE IDs, SVIDs, trust bundles and the Workload API, SPIRE's server and agent, node and workload attestation on Kubernetes, entries from ClusterSPIFFEID objects, the CSI driver, default lifetimes and rotation, and what to check when a workload gets no identity."
pubDate: 2026-12-28T04:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 16
---

A pod that talks to a database usually starts with a password in a Secret. Someone typed that password into a manifest or a pipeline, so it existed outside the pod first, and it stays valid until someone rotates it. Moving the password to a secret store does not end the chain: the pod then needs a credential to log in to the store.

On a node that runs a SPIRE agent, a process opens a Unix socket, presents nothing and receives a certificate that expires in about an hour. Run for this post with `spire-agent api fetch x509`, on one Linux container with no Kubernetes:

```text
Received 1 svid after 1.941924ms

SPIFFE ID:		spiffe://example.org/workload
SVID Valid After:	2026-12-28 18:51:51 +0000 UTC
SVID Valid Until:	2026-12-28 19:52:01 +0000 UTC
CA #1 Valid After:	2026-12-28 18:51:45 +0000 UTC
CA #1 Valid Until:	2026-12-29 18:51:55 +0000 UTC
```

SPIFFE is a set of standards for workload identity: a name (the SPIFFE ID), a document that proves it (the SVID) and a local API that hands the document out. SPIRE is the reference implementation: a server that signs SVIDs, and an agent on every node that works out which process is asking.

Neither is in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam. They are my addition to this series, for secretless authentication, and [the overview](/blog/kubernetes-security-tools-and-the-cks/) places them among its sixteen tools. This post follows one identity from the node to the workload, for three readers:

- **Platform teams** who run the server and the agents and have to decide who may give a workload a name.
- **CKS candidates** who want to know where the curriculum's ServiceAccount and Secret lines stop.
- **Application teams** whose pod gets `no identity issued` where it expected a certificate.

Everything below was read from SPIRE `v1.17.0`, `spiffe-csi` `v0.4.0`, `spire-controller-manager` `v0.8.1`, the SPIFFE standards at commit `14c9d4f` and Kubernetes `v1.37.4`; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 has no line for workload identity beyond what Kubernetes issues, so SPIFFE and SPIRE belong to no domain: their status is "my addition". Two lines cover what a pod has instead: Cluster Hardening (15%) says "Exercise caution in using service accounts e.g. disable defaults, minimize permissions on newly created ones", and Minimize Microservice Vulnerabilities (20%) says "Manage kubernetes secrets". Both are answered by built-ins ([What Kubernetes ships itself](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for SPIFFE or SPIRE. One page under `kubernetes.io/docs/` names SPIFFE. [Service Accounts](https://v1-37.docs.kubernetes.io/docs/concepts/security/service-accounts/) lists "Provide your own identities to Pods" among the alternatives to ServiceAccount tokens. Its link goes to cert-manager's CSI driver, a different project from the `spiffe-csi` driver below. [What is not in the curriculum](/blog/kubernetes-security-tools-and-the-cks/#what-is-not-in-the-curriculum) has the rest.

## What a pod has without SPIRE

Kubernetes already gives a pod one credential that nobody had to put there. The kubelet requests a ServiceAccount token through the `TokenRequest` API and mounts it as a projected volume ([Service Accounts](https://v1-37.docs.kubernetes.io/docs/concepts/security/service-accounts/)). The token is a JSON Web Token (JWT). Its lifetime defaults to one hour, and the kubelet replaces it once it is older than 80% of that ([projected volumes](https://v1-37.docs.kubernetes.io/docs/concepts/storage/projected-volumes/), [service account configuration](https://v1-37.docs.kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/)). It stops in three places:

- **Its subject is a ServiceAccount.** Two Deployments that share a ServiceAccount share an identity.
- **It is a bearer token.** Whoever receives it can present it again until it expires, and it cannot be the client certificate of a mutual TLS connection.
- **The verifier has to trust this cluster.** The Service Accounts page gives another service two ways to validate a token: the `TokenReview` API of this cluster, and OIDC discovery of this cluster's issuer. A second cluster is a second issuer.

Kubernetes v1.37 also has a certificate path. With a `podCertificate` projected volume the kubelet generates a key, creates a `PodCertificateRequest` and refreshes the certificate. The feature gate is on by default in `v1.37.4` ([`kube_features.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/features/kube_features.go)). Kubernetes ships the API and no signer for it: the one well-known signer name, `kubernetes.io/kube-apiserver-client-pod`, "is currently unimplemented" ([`types.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/staging/src/k8s.io/api/certificates/v1/types.go)). Something still has to sign, choose the name in the certificate and distribute the keys that verify it. SPIRE `v1.17.0` does all three on its own path: its source has no reference to `PodCertificateRequest`.

## SPIFFE, the standard

SPIFFE is a set of documents in [`spiffe/spiffe`](https://github.com/spiffe/spiffe/tree/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards), and five of its terms carry the rest of this post.

**The SPIFFE ID** is a URI of the form `spiffe://trust-domain-name/path` ([SPIFFE-ID](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE-ID.md)). The trust domain name is the authority part, in lower case, and nobody registers it: "there is no centralized authority". The path is the administrator's to define. The standard's own example maps a Kubernetes ServiceAccount:

```text
spiffe://k8s-west.example.com/ns/staging/sa/default
```

**The SVID** (SPIFFE Verifiable Identity Document) carries one SPIFFE ID and is signed by an authority of its trust domain. Two formats are stable. A third, the WIT-SVID, is marked "Incubating" at this commit and is not covered here.

- **X.509-SVID.** A certificate with the SPIFFE ID as a URI in the Subject Alternative Name. It "MUST contain exactly one URI SAN", and a validator rejects a certificate with more ([X509-SVID](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/X509-SVID.md)). The workload holds the private key, so the SVID can be either end of a mutual TLS connection.
- **JWT-SVID.** A JWT whose `sub` claim is the SPIFFE ID. The `aud` and `exp` claims are mandatory, and a validator rejects a token whose audience is not its own ([JWT-SVID](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/JWT-SVID.md)). It is a bearer token, meant for "asserting identity across Layer 7 boundaries", such as a proxy that ends the TLS connection.

**The trust domain** is "an identity namespace which is backed by an issuing authority with a set of cryptographic keys". **The trust bundle** is the public half of those keys, a JWK Set with one entry per CA certificate (`use` is `x509-svid`) and one per JWT signing key (`jwt-svid`) ([Trust Domain and Bundle](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Trust_Domain_and_Bundle.md)). A validator picks the bundle by the trust domain in the peer's ID. With no matching bundle, "the peer is untrusted".

**The Workload API** is a gRPC service on a local endpoint, normally a Unix domain socket, that a client finds through the environment variable `SPIFFE_ENDPOINT_SOCKET` ([Workload Endpoint](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Workload_Endpoint.md), [Workload API](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Workload_API.md)). `FetchX509SVID` is a stream: each message holds every SVID the caller is entitled to, the private keys and the bundles, and the server sends a new message when any of them changes. `FetchJWTSVID` returns a token for one audience.

The caller presents no credential, by rule. A workload that is starting has no secret yet, so the endpoint "MUST NOT require any direct authentication of its clients". The implementation identifies the caller out of band, and its method "MUST NOT require the workload to actively participate". The only thing a client has to send is the gRPC metadata key `workload.spiffe.io` with the value `true`, a guard against server-side request forgery. A caller with no identity gets the gRPC code `PermissionDenied`.

**Federation** is one trust domain fetching another's bundle from a bundle endpoint, an HTTPS URL authenticated by Web PKI (`https_web`) or by an SVID (`https_spiffe`) ([Federation](https://github.com/spiffe/spiffe/blob/14c9d4ff5094a8a6bd1613136bba3d4e46a799f7/standards/SPIFFE_Federation.md)). Bundles of different trust domains "MUST NOT be merged into a single, larger bundle": a merged bundle would let one domain forge the other's identities.

## SPIRE: a server, and an agent on every node

SPIRE has two binaries. `spire-server` holds the signing keys of one trust domain and a datastore of registration entries, the rules that say which workload gets which SPIFFE ID. `spire-agent` runs on every node, serves the Workload API there and caches the SVIDs of the workloads on its node.

![Where SPIRE sits on a Kubernetes cluster. Outside the node: a spire-server pod, which holds the CA keys, the entries and the datastore and also runs the spire-controller-manager, and the kube-apiserver. On each node: a spire-agent pod from a DaemonSet, which serves the Workload API and SDS on a Unix socket in a hostPath directory and also runs the spiffe-csi-driver, the kubelet on port 10250, and a workload pod with a CSI volume and no secret. Five numbered arrows follow. 1: the agent attests its node to the server with a projected ServiceAccount token, then syncs entries and sends signing requests. 2: the server checks the token with TokenReview and reads the pod and the node. 3: the controller manager watches pods and ClusterSPIFFEID objects and writes entries. 4: the workload calls the Workload API and presents no credential. 5: the agent asks the kubelet for the pods on the node.](./images/spire-on-kubernetes.svg)

*SPIRE on Kubernetes: two SPIRE processes and two helper projects.*

Two attestations replace the secret. In node attestation the agent proves to the server which node it runs on. In workload attestation the agent works out which process is on the other end of the socket. Both are plugins, configured as `NodeAttestor` and `WorkloadAttestor` ([`spire_server.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/spire_server.md), [`spire_agent.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/spire_agent.md)).

A workload's private key is generated on its node. The agent creates a key and a certificate signing request (CSR) for each entry and sends only the CSR to the server ([`sync.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/agent/manager/sync.go)).

## Node attestation on Kubernetes

On Kubernetes the agent's proof is a projected ServiceAccount token, and the plugin on both sides is `k8s_psat`. No join token and no certificate is placed on the node first.

- **What the agent presents.** The token at `/var/run/secrets/tokens/spire-agent`, projected into the agent pod with the audience `spire-server`, and the name of its cluster ([agent plugin](https://github.com/spiffe/spire/blob/v1.17.0/doc/plugin_agent_nodeattestor_k8s_psat.md)).
- **How the server checks it.** It sends the token to the `TokenReview` API with that audience and compares the ServiceAccount with `service_account_allow_list`. It then reads the pod the token is bound to, compares its UID with the token's, and reads the pod's node ([`psat.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/server/plugin/nodeattestor/k8spsat/psat.go)). The server needs `get` on pods and nodes and `create` on `tokenreviews`.
- **What the agent gets.** An X.509-SVID for an ID built from the node's UID, plus selectors such as `k8s_psat:agent_ns` and `k8s_psat:agent_node_name` ([server plugin](https://github.com/spiffe/spire/blob/v1.17.0/doc/plugin_server_nodeattestor_k8s_psat.md)):

```text
spiffe://<trust_domain>/spire/agent/k8s_psat/<cluster>/<node UID>
```

The chain of trust therefore starts at the cluster's own token issuer: the API server vouches for the agent pod, and SPIRE turns that into an identity that other systems can verify.

## Workload attestation: from a socket to a pod

The agent has to turn a connection on a Unix socket into a pod without asking the caller anything. The `k8s` workload attestor does it in five steps ([plugin](https://github.com/spiffe/spire/blob/v1.17.0/doc/plugin_agent_workloadattestor_k8s.md), [`k8s.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/agent/plugin/workloadattestor/k8s/k8s.go)).

![Sequence between a workload, the spire-agent, the kubelet, the spire-server and the kube-apiserver, in three phases. When the agent starts: the agent sends AttestAgent with a projected ServiceAccount token. The server calls TokenReview, reads the pod and the node, and returns the agent's X.509-SVID and the trust bundle. For each entry of this node: the agent syncs entries every 5 seconds and sends a CSR per entry. The server returns an X.509-SVID with a default lifetime of 1 hour. When a workload calls: the workload sends FetchX509SVID with no credential. The agent takes the PID from the socket and the pod UID and container ID from the caller's cgroup. It sends GET /pods to the kubelet and matches selectors such as k8s:pod-uid, k8s:ns and k8s:sa against its cached entries. It returns the SVID, the key and the bundle. The next SVID arrives on the same stream at about half the lifetime.](./images/spire-svid-sequence.svg)

*The agent already holds the SVID when the workload asks: attestation decides who receives it.*

1. **The caller's PID.** The kernel reports it for the socket through `SO_PEERCRED` ([`uds_linux.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/common/peertracker/uds_linux.go)). The agent keeps watching that process, so a PID that is reused by another process is detected.
2. **The pod UID and the container ID.** The plugin reads them from `/proc/<pid>/cgroup`. A caller with no container ID in its cgroups is not a pod and gets no `k8s` selectors.
3. **The pod.** The plugin requests `/pods` from the kubelet on port `10250`, by default with the agent's own ServiceAccount token, and looks for the container ID in each pod's status. It retries up to 60 times, 500 ms apart (`max_poll_attempts`, `poll_retry_interval`).
4. **The selectors.** The pod becomes a list of `type:value` pairs. The plugin documents fifteen, among them `k8s:ns`, `k8s:sa`, `k8s:pod-uid`, `k8s:pod-label`, `k8s:container-name` and `k8s:container-image`. With a `sigstore` block it adds ten about the image's signature, which ties an identity to a signed image ([Inside cosign](/blog/inside-cosign/)).
5. **The match.** The agent returns the SVID of every cached entry whose selectors are all in the caller's list.

The plugin's documentation states the limit of step 2: cgroup membership "is an authoritative identity signal only against unprivileged workloads". Root on the node can move a process into another pod's cgroup.

## Registration entries

An entry holds a SPIFFE ID, a parent ID and a list of selectors. The parent ID names the agent, or group of agents, that may issue the SVID. Until an entry matches, the Workload API refuses the caller. In the run for this post, the first call to `spire-agent api fetch x509` came before any entry existed:

```text
rpc error: code = PermissionDenied desc = no identity issued
```

The agent logged the refusal with `registered=false`. The line is wrapped here with `fold`:

```text
time="2026-12-28T18:51:58Z" level=error msg="No identity issued" method=FetchX509SVID pi
d=22630 registered=false service=WorkloadAPI subsystem_name=endpoints
```

The entry was then created with `spire-server entry create`, with the flags `-parentID`, `-spiffeID` and `-selector unix:uid:0`. That selector comes from the `unix` workload attestor, since the run had no kubelet to ask. The parent ID is an alias that the join token gave the agent:

```text
Entry ID                : 6cfd5150-8106-4b13-92dc-650124f8b131
SPIFFE ID               : spiffe://example.org/workload
Parent ID               : spiffe://example.org/host
Revision                : 0
X509-SVID TTL           : default
JWT-SVID TTL            : default
WIT-SVID TTL            : default
Selector                : unix:uid:0
```

The agent syncs entries from the server every 5 seconds (`sync_interval`), and the next call returned the SVID shown at the top of this post.

On Kubernetes nobody types that command per pod. `spire-controller-manager` watches pods and `ClusterSPIFFEID` objects and keeps the server's entries in step with them ([README](https://github.com/spiffe/spire-controller-manager/blob/v0.8.1/README.md)). Quoted from its [documentation](https://github.com/spiffe/spire-controller-manager/blob/v0.8.1/docs/clusterspiffeid-crd.md), with the template string split over two lines:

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

Three things about it matter in practice:

- **One entry per pod.** For each selected pod the controller writes an entry with the single selector `k8s:pod-uid:<uid>`. Its parent is the `k8s_psat` ID of the agent on the pod's node ([`entries.go`](https://github.com/spiffe/spire-controller-manager/blob/v0.8.1/pkg/spireentry/entries.go)).
- **Fields.** `spiffeIDTemplate` is required. `podSelector` and `namespaceSelector` narrow the pods, `ttl` and `jwtTtl` bound the lifetimes, and `federatesWith` adds foreign bundles.
- **Namespaces left out.** The controller ignores `kube-system`, `kube-public` and `spire-system` by default (`ignoreNamespaces`).

Whoever can create a `ClusterSPIFFEID` can give a pod any name in the trust domain. RBAC on that resource decides who names workloads.

## Getting the socket into a pod

The agent's socket is on the node, and a pod reaches it through a volume. A `hostPath` volume would work, and the Baseline level of the [Pod Security Standards](https://v1-37.docs.kubernetes.io/docs/concepts/security/pod-security-standards/) forbids it. `spiffe-csi` exists to avoid it. The driver runs beside the agent on every node and bind-mounts the socket directory into the pod as a read-only CSI ephemeral volume ([README](https://github.com/spiffe/spiffe-csi/blob/v0.4.0/README.md)). The Restricted level allows `csi` volumes. Quoted from the `spec` of the project's [example](https://github.com/spiffe/spiffe-csi/blob/v0.4.0/example/config/workload.yaml), with the two image lines cut:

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

The example pod carries no Secret and no annotation. The driver refuses a volume without `readOnly: true`, and its `CSIDriver` object declares `Ephemeral` as the only volume lifecycle mode.

## Lifetimes and rotation

SPIRE's defaults are short, and every credential is replaced before it expires.

![Default lifetimes in SPIRE v1.17.0 and when each credential is replaced. X.509 CA and JWT signing key, ca_ttl, 24 hours: the next one is prepared at 12 hours and activated at 20 hours. Workload X.509-SVID, default_x509_svid_ttl, 1 hour: rotated between 27 and 33 minutes. Agent SVID, agent_ttl, which defaults to the X.509-SVID value, 1 hour: rotated between 27 and 33 minutes. JWT-SVID, default_jwt_svid_ttl, 5 minutes: the agent's cached copy is replaced between 2 minutes 15 seconds and 2 minutes 45 seconds.](./images/spire-default-lifetimes.svg)

*Read for this post from the constants in the `v1.17.0` source. The bars are not to one scale.*

The defaults are constants in [`builder.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/server/credtemplate/builder.go): 24 hours for the CA, 1 hour for an X.509-SVID, 5 minutes for a JWT-SVID. The agent's own SVID takes the X.509-SVID value unless `agent_ttl` is set. Every certificate's `NotBefore` is 10 seconds before the signing time (`NotBeforeCushion`), which is why the SVID at the top of this post is valid for one hour and ten seconds. The JWT-SVID fetched in the same run had `exp` 300 seconds after `iat`.

The agent rotates an X.509-SVID once half of its lifetime is left. A jitter of 10% of that half spreads the renewals ([`rotationutil.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/common/rotationutil/rotationutil.go)). The new SVID goes out on every open `FetchX509SVID` stream. The agent caches a JWT-SVID and reuses it under the same half-life rule.

The server prepares the next CA when half of the current one's lifetime is left. It activates it when one sixth is left, or seven days if that is less ([`lifetime.go`](https://github.com/spiffe/spire/blob/v1.17.0/pkg/server/ca/lifetime.go)). An SVID never outlives the CA that signed it, so the documentation gives a rule for `ca_ttl`:

```text
SVID TTL <= min(authority lifetime / 6, 7 days)
```

## Who consumes an SVID

The documentation at the pinned tags names four kinds of consumer.

- **A workload with a SPIFFE library.** SPIRE's [README](https://github.com/spiffe/spire/blob/v1.17.0/README.md) lists maintained Workload API libraries for Go and Java.
- **Envoy.** The agent implements Envoy's Secret Discovery Service (SDS) on the same socket as the Workload API. Envoy asks for the resource `default` for the SVID and `ROOTCA` for the bundle.
- **A service mesh.** Istio's workload identities are SPIFFE IDs with the path `/ns/<namespace>/sa/<service account>`, signed by default by `istiod`'s own CA, not by SPIRE ([Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/)). Cilium's mutual authentication uses SPIRE, and the Cilium `v1.20.6` documentation marks it deprecated, to "be removed in Cilium v1.21" ([Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/)).
- **A system that trusts an OIDC issuer.** SPIRE ships an [OIDC discovery provider](https://github.com/spiffe/spire/blob/v1.17.0/support/oidc-discovery-provider/README.md) that serves `/.well-known/openid-configuration` and the JWT signing keys at `/keys`. A relying party that accepts an OIDC issuer can then validate a JWT-SVID. That is the route to what the README calls "a secret store, a database, or a cloud provider service", with no stored key.

## In production

Running SPIRE outside a test means running a certificate authority, and the decisions are the ones a CA brings.

**How it is installed.** The server runs with `spire-controller-manager` in the same pod, and the two talk over a Unix socket in a shared volume. The agent is a DaemonSet. The `spiffe-csi` README has the driver "generally deployed as a container" in that DaemonSet, and the example at this tag gives it a DaemonSet of its own.

**The server and its datastore.** SQLite "is the default datastore", which fits one server. For more than one, [`scaling_spire.md`](https://github.com/spiffe/spire/blob/v1.17.0/doc/scaling_spire.md) says to "configure all servers in same trust domain to read and write to the same shared datastore", PostgreSQL or MySQL through the `sql` plugin, and each server then keeps its own CA. While no server is reachable, agents serve the SVIDs they hold and renew none. With the defaults a workload's SVID has between 27 and 60 minutes left at that moment. The agent's `availability_target` moves rotation earlier for that reason. It has to be at least 24 hours, and the SVID lifetime 12 hours more.

**An upstream authority.** By default each server's CA is self-signed. An `UpstreamAuthority` plugin makes it an intermediate of an existing PKI. The plugins include `disk`, `vault`, `cert-manager`, `aws_pca` and `gcp_cas`. `ca_ttl` then becomes the lifetime the server requests, and the server logs a warning tagged `alert_type=shortened_lifetime` when a requested lifetime exceeds what its rotation schedule guarantees.

**Who can reach the socket.** Any process that can open the socket can call the Workload API, by design. What it receives depends on attestation. The places to guard are the node, because root there defeats attestation, and the entries, because an entry gives a name.

**What it costs.** The agent in the `spiffe-csi` example runs with `hostPID: true` and `hostNetwork: true`. Its ClusterRole grants `get` on `nodes/proxy`, a resource that SPIRE's documentation says "maps to some privileged operations, such as executing commands in containers and reading pod logs". The CSI driver needs `hostPath` volumes to talk to the kubelet, so its own namespace cannot enforce the Baseline level. A server's memory and CPU use "tends to grow proportionally to the number of Workload Registration entries", and the controller manager writes one entry per pod. Every application has to speak the Workload API or sit behind a proxy that does.

**What it cannot do.** SPIRE issues identities. Its README lists "authorization policy engines and service meshes" among related systems: which SPIFFE ID may call which service is decided elsewhere, and the TLS handshake belongs to the workload or its proxy. An SVID cannot be taken back. The standard says its assertions "will be considered valid for the lifetime of the SVID".

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# The agent's log on the pod's node: attestation results and refusals
kubectl logs -n <spire-namespace> <spire-agent-pod> -c spire-agent

# What the controller did with one ClusterSPIFFEID: see status.stats
kubectl get clusterspiffeid <name> -o yaml

# On the server: the entries for one pod, and the attested agents
spire-server entry show -selector k8s:pod-uid:<pod-uid>
spire-server agent list
```

- **The workload gets `PermissionDenied` with `no identity issued`.**
  - No entry on this agent matches the caller. The agent logs `No identity issued` with `registered=false`.
  - Causes on Kubernetes: no `ClusterSPIFFEID` selects the pod, its namespace is in `ignoreNamespaces`, the entry has not reached the agent yet, or the entry's parent ID is not this agent's ID.
  - At log level `DEBUG` the agent prints `PID attested to have selectors` with the list it compared. `status.stats` on the `ClusterSPIFFEID` has `podsSelected` and `entryFailures`.
- **The workload gets `Unavailable` with `workload attestation failed`.**
  - The agent logs `Workload attestation failed` and `workload attestor "k8s" failed`, with the cause.
  - `unexpected status code on pods response` is the kubelet refusing the agent. Token authentication needs the kubelet's `--authentication-token-webhook` and a reachable API server.
  - `unable to perform request` is the HTTPS request failing, which includes a kubelet certificate that `kubelet_ca_path` does not verify.
  - `no selectors found after max poll attempts` comes after 60 attempts, about 30 seconds: the container ID was not in the kubelet's pod list. A gVisor sandbox needs `disable_container_selectors` ([Inside gVisor](/blog/inside-gvisor/)).
- **The CSI volume does not mount.**
  - The driver logs `Failed to publish volume` with the reason. One reason is a volume without `readOnly: true`.
  - A pod that uses the volume cannot finish terminating while the driver is down.
- **A peer rejects the SVID as expired or not yet valid.**
  - Expired: the workload read its SVID once and never again, or no server was reachable for longer than the SVID had left.
  - Not yet valid: the verifier's clock is more than 10 seconds behind the clock of the server that signed.
- **An agent has to attest again.**
  - A `k8s_psat` agent is re-attestable and repeats node attestation each time its SVID is due. A failure logs `Could not reattest agent`.
  - The server's log has the reason, such as `is not an allowed service account` or `not configured for cluster`.
  - An agent attested with a join token cannot re-attest: `spire-server agent list` showed `Can re-attest` as `false` in the run for this post. A join token is "one-time-use", so once that agent's SVID has expired it needs a new token, which gives it a new agent ID.

## Where each reader goes next

The next step depends on which side of the socket a reader works on.

- **Platform teams.** Decide who may create `ClusterSPIFFEID` objects before the first workload gets a name, and set `ca_ttl` to at least six times the longest SVID lifetime. Then compare with a mesh that issues SPIFFE IDs from its own CA: [Inside Istio mutual TLS](/blog/inside-istio-mutual-tls/).
- **CKS candidates.** Leave SPIRE out of exam preparation and practise the ServiceAccount and Secret lines the curriculum has. Check which other tools of this series have no line: [What is not in the curriculum](/blog/kubernetes-security-tools-and-the-cks/#what-is-not-in-the-curriculum).
- **Application teams.** Mount the CSI volume read-only, read `SPIFFE_ENDPOINT_SOCKET`, and keep the `FetchX509SVID` stream open so that rotation reaches the process. For encryption between nodes that asks nothing of the pod, read [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/).

The names in this post were checked against SPIRE `v1.17.0`, `spiffe-csi` `v0.4.0`, `spire-controller-manager` `v0.8.1`, the SPIFFE standards at commit `14c9d4f` of `spiffe/spiffe`, Kubernetes `v1.37.4` and its v1.37 documentation, Istio `1.32.2` and Cilium `v1.20.6` on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `spire-server` and `spire-agent` `1.17.0` release binaries were run as two local processes in a Linux container, with a join token and the `unix` workload attestor. They registered one workload, issued its X.509-SVID and a JWT-SVID, and refused one call. If SPIRE behaves differently from what is described, I'd like to hear about it on the SPIFFE Slack (`slack.spiffe.io`).
