---
title: "Inside Istio mutual TLS"
description: "How Istio gives pod-to-pod traffic mutual TLS: the sidecar and ambient data planes, how a workload gets its certificate from istiod, what PeerAuthentication and auto mutual TLS decide, AuthorizationPolicy on the peer identity, how to check a connection, and what to look at when STRICT breaks a client."
pubDate: 2026-12-28T13:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 7
---

A namespace gets a `PeerAuthentication` policy with `mode: STRICT`. Every pod with an Istio proxy keeps working. A pod without one calls the same service and gets no HTTP answer. Istio's [mutual TLS migration task](https://istio.io/v1.32/docs/tasks/security/authentication/mtls-migration/) shows what that client prints, with `curl` in a namespace named `legacy`:

```text
curl.legacy to httpbin.foo: 000
command terminated with exit code 56
```

curl's manual gives exit code 56 as "Failure in receiving network data". The server's proxy now accepts only a TLS handshake with a client certificate, and the client sent plain HTTP.

The opposite failure makes no noise. With no policy at all the mode is `PERMISSIVE`: the same call returns `200` in plaintext, and no `kubectl` output says so.

Istio is a service mesh. A proxy in each pod, or one on each node, holds an X.509 certificate for the workload's service account and does mutual TLS with the proxy on the other side. Both ends prove an identity, and the application does not change.

Istio is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam. Its documentation is on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list). [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. Cilium, on the same curriculum line, encrypts traffic between nodes with no identity per workload ([Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/)). This post follows one connection and one certificate, for three readers:

- **Platform teams** who choose between sidecar and ambient mode, own the certificate authority and have to reach `STRICT` without an outage.
- **CKS candidates** who have to write a `PeerAuthentication` policy at the right scope and show that traffic is encrypted, with `istio.io/latest/docs/` open.
- **Application teams** whose client gets a reset or a `503` after someone else applied a policy.

Everything below was read from Istio `1.32.2` (the `istio/istio`, `istio/api` and `istio/ztunnel` repositories) and the `release-1.32` documentation; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 lists Istio under Minimize Microservice Vulnerabilities, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Implement Pod-to-Pod encryption (Cilium, Istio)". The v1.29 line asked for mutual TLS and named no tool ([What changed since v1.29](/blog/kubernetes-security-tools-and-the-cks/#what-changed-since-v129)). [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed) lists "Istio Documentation" at `istio.io/latest/docs/`. That path says `latest`, not a release, and the [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) name no Istio release. The curriculum does not name `PeerAuthentication`, sidecar mode, ambient mode or `istioctl`.

## Two data planes, one certificate authority

A proxy does the mutual TLS, and Istio `1.32.2` has two places to put it. In both, `istiod` is the control plane. It sends configuration to the proxies and, by default, is the certificate authority (CA) that signs their certificates.

![Where Istio terminates mutual TLS in its two data plane modes. istiod signs workload certificates on port 15012 for both. Sidecar mode: in the client pod the app container sends plaintext to the Envoy sidecar, the container istio-proxy. The two Envoy sidecars speak mutual TLS, TLS 1.2 or later, and the server's Envoy hands plaintext to its app container. Ambient mode: each pod holds only the app. The connection is redirected inside the pod's network namespace to the ztunnel of its node, a DaemonSet pod. The two ztunnels speak HBONE, which is mutual TLS 1.3 on port 15008. A waypoint, an Envoy, sits between them only when layer 7 policy is needed. Then there are two HBONE tunnels, and the server's ztunnel sees the waypoint's identity.](./images/istio-mtls-two-data-planes.svg)

*Where the TLS session starts and ends in each mode.*

**Sidecar mode.** In a namespace labelled `istio-injection=enabled`, every new pod gets an Envoy proxy as the container `istio-proxy`. iptables rules in the pod send outbound connections to Envoy on port 15001 and inbound ones to port 15006. The client's Envoy starts the TLS session and the server's Envoy ends it. Envoy's minimum between sidecars is TLS 1.2 ([security concepts](https://istio.io/v1.32/docs/concepts/security/)).

An init container, `istio-init`, writes those rules and needs `NET_ADMIN` and `NET_RAW`. The Pod Security levels `baseline` and `restricted` block both. The Istio CNI plugin does the same work without them ([application requirements](https://istio.io/v1.32/docs/ops/deployment/application-requirements/)).

**Ambient mode.** A namespace or pod labelled `istio.io/dataplane-mode=ambient` joins the mesh without a restart and without a new container. Two components, each a DaemonSet, do the work ([traffic redirection](https://istio.io/v1.32/docs/ambient/architecture/traffic-redirection/)):

- **The `istio-cni` node agent** enters the pod's network namespace and sets the redirection rules.
- **`ztunnel`** opens its listeners inside that same network namespace: 15001 for outbound traffic, 15006 for inbound plaintext and 15008 for inbound HBONE ([`ARCHITECTURE.md`](https://github.com/istio/ztunnel/blob/1.32.2/ARCHITECTURE.md)).

HBONE is Istio's name for HTTP CONNECT over HTTP/2 over mutual TLS ([HBONE](https://istio.io/v1.32/docs/ambient/architecture/hbone/)). For it, ztunnel uses only TLS 1.3, with two cipher suites ([README](https://github.com/istio/ztunnel/blob/1.32.2/README.md)). Its listeners live in the pod's network namespace, so traffic is encrypted before it leaves the pod: the [data plane page](https://istio.io/v1.32/docs/ambient/architecture/data-plane/) says the tunnels "are in fact between the source and destination pods".

ztunnel works at layer 4. Its README puts "Terminating user HTTP traffic" out of scope. Policy on HTTP methods or paths needs a waypoint: an Envoy deployed through a Kubernetes `Gateway` with `gatewayClassName: istio-waypoint` ([waypoints](https://istio.io/v1.32/docs/ambient/usage/waypoint/)).

The modes can share a mesh. A sidecar speaks HBONE to an ambient pod when its proxy metadata has `ISTIO_META_ENABLE_HBONE` set to `true`, which the `ambient` profile does. A pod configured for both modes runs in sidecar mode ([adding workloads](https://istio.io/v1.32/docs/ambient/usage/add-workloads/)).

## How a workload gets its certificate

The private key is made next to the workload and stays there. Only a certificate signing request (CSR) goes to `istiod`.

![Sequence diagram with four lanes: Envoy, the Istio agent (pilot-agent, in the same container), istiod and kube-apiserver. 1: the agent makes an RSA 2048 key and a CSR in the pod. 2: it sends the CSR, a requested lifetime of 24 hours and the pod's service account token to istiod. 3: istiod sends the token to the API server in a TokenReview with the audience istio-ca. 4: the API server answers with the namespace and the service account. 5: istiod signs a certificate whose URI SAN comes from the token, not from the CSR. 6: it returns the certificate chain and the root. 7: the agent hands key and certificate to Envoy over SDS. 8: at about half the lifetime the agent starts again with a new key. A note covers ambient mode: ztunnel makes an ECDSA P-256 key for each service account on its node, and istiod signs only when a pod with that service account runs on that node.](./images/istio-mtls-certificate-sequence.svg)

*Sidecar mode, from key generation to rotation.*

- **The key (step 1).** The Istio agent, `pilot-agent`, generates it in the `istio-proxy` container. The default is RSA with 2048 bits (`WORKLOAD_RSA_KEY_SIZE`). `ECC_SIGNATURE_ALGORITHM=ECDSA` switches to P-256 ([`options.go`](https://github.com/istio/istio/blob/1.32.2/pilot/cmd/pilot-agent/options/options.go)).
- **The proof of identity (steps 2 to 4).** A projected service account token. The injector mounts it at `/var/run/secrets/tokens/istio-token` with the audience `istio-ca` and `expirationSeconds: 43200`. `istiod` sends it to the API server in a `TokenReview` and takes the namespace and the service account from the answer ([`kube_jwt.go`](https://github.com/istio/istio/blob/1.32.2/security/pkg/server/ca/authenticate/kubeauth/kube_jwt.go)).
- **The signature (step 5).** `CreateCertificate` in `istiod` takes the public key from the CSR and the name from the caller: "the SAN is the identity of the caller in authentication result" ([`server.go`](https://github.com/istio/istio/blob/1.32.2/security/pkg/server/ca/server.go)). A pod cannot ask for another service account's name.
- **The lifetime (step 8).** The agent asks for 24 hours (`SECRET_TTL`). `istiod` refuses a request above `MAX_WORKLOAD_CERT_TTL`, 90 days by default ([`istio_ca.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/bootstrap/istio_ca.go)). The agent rotates at half the lifetime (`SECRET_GRACE_PERIOD_RATIO`, 0.5), about every 12 hours.

The identity is a URI subject alternative name (SAN):

```text
spiffe://<trust domain>/ns/<namespace>/sa/<service account>
```

That is a SPIFFE ID ([Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/) has the standard). The trust domain defaults to `cluster.local`.

Ambient mode changes who holds the keys. ztunnel generates an ECDSA P-256 key for each service account with a pod on its node. It authenticates with its own token and names the identity it wants in the request field `ImpersonatedIdentity` ([`caclient.rs`](https://github.com/istio/ztunnel/blob/1.32.2/src/identity/caclient.rs)). `istiod` checks two things before it signs ([`node_auth.go`](https://github.com/istio/istio/blob/1.32.2/security/pkg/server/ca/node_auth.go)):

- **The caller.** It has to be an account in `CA_TRUSTED_NODE_ACCOUNTS`. The chart sets that to the `ztunnel` service account in `istiod`'s namespace.
- **The node.** A pod with the requested service account has to run on the caller's node.

ztunnel also asks for 24 hours and renews at half the validity. A compromised node therefore holds the keys of the workloads scheduled on it, and no others.

## What `PeerAuthentication` decides

`PeerAuthentication` is a server-side policy: it says what a workload's proxy accepts. Its `mtls.mode` has four values ([`peer_authentication.proto`](https://github.com/istio/api/blob/1.32.2/security/v1beta1/peer_authentication.proto)):

- **`STRICT`.** Only mutual TLS, with a client certificate.
- **`PERMISSIVE`.** Mutual TLS or plaintext, on the same port.
- **`DISABLE`.** Plaintext. Ambient mode ignores such a policy, because HBONE is always mutual TLS.
- **`UNSET`.** The mode of the parent scope.

The scope comes from the object's namespace and its `selector`:

- **Mesh-wide.** In the root namespace (`istio-system` by default), without a selector.
- **Namespace-wide.** In any other namespace, without a selector.
- **Workload.** With a selector, in the workload's own namespace.
- **Port.** `portLevelMtls` inside a workload policy. The key is the port of the workload, not the port of the Service.

For each workload `istiod` resolves one mode in `ComposePeerAuthentication` ([`policy_applier.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/security/authn/policy_applier.go)). It starts from `PERMISSIVE`. A mesh-wide mode replaces that, a namespace-wide mode replaces the mesh-wide one, a workload mode replaces both, and a port entry replaces the workload mode for that port. Three rules catch people:

- **No policy means `PERMISSIVE`.** Encryption between two proxies is on by default (next section). Refusing plaintext is not.
- **The oldest policy wins inside one scope.** A second mesh-wide or namespace-wide policy is skipped, and `istiod` logs `Namespace/mesh-level PeerAuthentication is already defined`.
- **A selector in the root namespace is ignored.** The comment on the `selector` field says such a policy matches workloads in every namespace. The note above it in the same file says it is ignored, and the code agrees with the note.

Mesh-wide `STRICT`, namespace-wide `STRICT`, and one port that still accepts plaintext:

```yaml
# Mesh-wide: the root namespace, no selector
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: istio-system
spec:
  mtls:
    mode: STRICT
---
# Namespace-wide: any other namespace, no selector
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: payments
spec:
  mtls:
    mode: STRICT
---
# Workload: port 9090 of the ledger pods also accepts plaintext
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: ledger-metrics
  namespace: payments
spec:
  selector:
    matchLabels:
      app: ledger
  portLevelMtls:
    9090:
      mode: PERMISSIVE
```

`istioctl validate` checks a file without a cluster. Run for this post with the `1.32.2` binary on that file and on the `AuthorizationPolicy` further down:

```text
$ istioctl validate -f peer-authentication.yaml -f authorization-policy.yaml
"peer-authentication.yaml" is valid
"authorization-policy.yaml" is valid
```

The same command on the namespace-wide policy with the `portLevelMtls` block added, wrapped with `fold`:

```text
Error: 1 error occurred:
	* PeerAuthentication/payments/default: mesh/namespace peer authentication 
cannot have port level mTLS
```

`istioctl analyze --use-kube=false` on that broken file reported no issue, so `validate` is the offline check for this resource.

The two data planes enforce the mode differently:

- **A sidecar** gets its inbound filter chains from the mode. Under `STRICT` every chain matches the transport protocol `tls` and terminates it. `PERMISSIVE` adds chains for `raw_buffer`, which is plaintext ([`filterchain_options.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/networking/core/filterchain_options.go)).
- **ztunnel** gets an authorization policy. For a workload whose mode resolves to `STRICT`, `istiod` sends a `DENY` policy named `istio_converted_static_strict` that matches every connection without a peer identity ([`policies.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/serviceregistry/ambient/policies.go)).

## What the client sends

`PeerAuthentication` tells no client what to send. Auto mutual TLS does, through `enableAutoMtls` in the mesh configuration, which defaults to `true`. In sidecar mode it works per endpoint:

- The injector labels each pod `security.istio.io/tlsMode: istio`.
- `istiod` passes the value on as endpoint metadata.
- Each client cluster gets two transport sockets: `tlsMode-istio`, mutual TLS with the workload certificate, for endpoints that carry the value, and `tlsMode-disabled`, plaintext, for the rest ([`cluster_tls.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/networking/core/cluster_tls.go)).

One Service with pods inside and outside the mesh therefore gets the right protocol for each pod. The client's Envoy also checks that the server's certificate names a service account that runs the Service, which the documentation calls secure naming.

A `DestinationRule` matters only when it sets `trafficPolicy.tls`. The comment on `enable_auto_mtls` says such a rule "is always used instead":

- **`mode: DISABLE`** sends plaintext, also to a `STRICT` server.
- **`mode: ISTIO_MUTUAL`** sends mutual TLS to every endpoint, also to pods without a proxy.
- **No `tls` block** (a rule for subsets or load balancing) leaves auto mutual TLS in place.

## `AuthorizationPolicy` on the peer identity

Mutual TLS proves who calls. It does not decide who may: any workload with a certificate from the mesh CA passes `STRICT`. `AuthorizationPolicy` uses the identity:

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: ledger-from-checkout
  namespace: payments
spec:
  selector:
    matchLabels:
      app: ledger
  action: ALLOW
  rules:
  - from:
    - source:
        principals:
        - cluster.local/ns/checkout/sa/checkout
    to:
    - operation:
        ports: ["8080"]
```

- **`principals`** is the identity without `spiffe://`. The field "requires mTLS enabled" ([`authorization_policy.proto`](https://github.com/istio/api/blob/1.32.2/security/v1beta1/authorization_policy.proto)). `serviceAccounts: ["checkout/checkout"]` is the shorter form, and the two cannot be combined.
- **An `ALLOW` policy closes everything else.** Once a workload has one, a request that matches none is denied. A plaintext connection has no principal and never matches. Port 9090 of the example above is closed too, until a second rule allows it.
- **Both attributes are layer 4**, so ztunnel can enforce this policy. An `ALLOW` rule with an HTTP attribute such as `methods` denies the traffic at ztunnel and needs a waypoint ([L4 policy](https://istio.io/v1.32/docs/ambient/usage/l4-policy/)).
- **With a waypoint, the server's ztunnel sees the waypoint's identity.** A rule on the client's principal has to be attached to the waypoint.

## Checking that a connection is mutual TLS

The documentation gives different checks for the two data planes, and every output below is quoted from it.

In sidecar mode the server's Envoy adds the `X-Forwarded-Client-Cert` header to a request that arrived over mutual TLS. The [authentication policy task](https://istio.io/v1.32/docs/tasks/security/authentication/authn-policy/) reads it back from `httpbin` (wrapped here):

```text
"By=spiffe://cluster.local/ns/foo/sa/httpbin;Hash=<redacted>;Subject=\"\";
URI=spiffe://cluster.local/ns/foo/sa/curl"
```

`By` is the server's identity and `URI` the client's. Two more commands read configuration, not traffic:

- **`istioctl proxy-config secret <pod>`** lists the workload certificate (`default`) and the root (`ROOTCA`) with their serial numbers and `NOT AFTER` dates.
- **`istioctl x describe pod <pod>`** prints the resolved mode. In the `1.32.2` source the lines are `Effective PeerAuthentication:` and `Workload mTLS mode: STRICT`. The [documentation page](https://istio.io/v1.32/docs/ops/diagnostic-tools/istioctl-describe/) still shows `Pilot reports that pod enforces mTLS and clients speak mTLS`, a string that is not in the `1.32.2` Go source.

In ambient mode `istioctl ztunnel-config workloads` lists each workload ztunnel knows, with `HBONE` or `TCP` in the `PROTOCOL` column. The [verification page](https://istio.io/v1.32/docs/ambient/usage/verify-mtls-enabled/) warns that `HBONE` there "doesn't mean your workload will reject any plaintext traffic". For traffic it points at ztunnel's metrics. The first lines of its example:

```text
istio_tcp_connections_opened_total{
  app="ztunnel",
  connection_security_policy="mutual_tls",
  destination_principal="spiffe://cluster.local/ns/default/sa/bookinfo-details",
...
```

ztunnel's access log carries the same facts for each connection, as `src.identity` and `dst.identity`, and `istioctl ztunnel-config certificates` lists the certificates one ztunnel holds. The last check in both modes is `tcpdump`. The migration task runs it in the `istio-proxy` container, which needs an install with `values.global.proxy.privileged=true`. The ambient page runs it on the node, on the application port and on 15008.

## In production

Four decisions come before the first policy: the profile, the CA, the trust domain, and the order in which namespaces move to `STRICT`.

**Install.** `istioctl install --set profile=<name>`, or the Helm charts with the same profile names ([profiles](https://istio.io/v1.32/docs/setup/additional-setup/config-profiles/)). `default` installs `istiod` and an ingress gateway ([`default.yaml`](https://github.com/istio/istio/blob/1.32.2/manifests/profiles/default.yaml)), and the page recommends it for production. `ambient` installs `istiod`, the CNI node agent and ztunnel. `demo` is what the quick start installs. It turns on heavy tracing and access logging, so the page rules it out for performance tests.

**The certificate authority.** Left alone, `istiod` generates a self-signed root certificate valid for ten years and stores it, with its key, in the Secret `istio-ca-secret`. That key signs every workload certificate. To use an own CA, create the Secret `cacerts` in `istio-system` before installing, with `ca-cert.pem`, `ca-key.pem`, `cert-chain.pem` and `root-cert.pem` ([plug in CA certificates](https://istio.io/v1.32/docs/tasks/security/cert-management/plugin-ca-cert/)). The page recommends one intermediate per cluster and a root kept offline.

**The trust domain.** `trustDomain` in the mesh configuration, `cluster.local` by default. It is the first part of every identity and of every `principals` string, so changing it later means rewriting policies. `trustDomainAliases` makes old and new names equal. A server also verifies that its peer is in the same trust domain ([security model](https://istio.io/v1.32/docs/ops/deployment/security-model/)).

**The way to `STRICT`.** Start from the default, find the plaintext, then apply `STRICT` one namespace at a time and mesh-wide last. The [metrics reference](https://istio.io/v1.32/docs/reference/config/metrics/) says `connection_security_policy` is `mutual_tls` when Istio secured the connection and the report comes from the destination. A destination report without that value is a connection Istio did not secure, and a client to fix first.

**What it costs.** The [performance page](https://istio.io/v1.32/docs/ops/deployment/performance-and-scalability/) of the `1.32` documentation, read on 2026-12-28, still publishes the figures measured on Istio 1.24.

![Two bar charts of proxy resource use at 1,000 HTTP requests per second with a 1 KB payload, as published on the Istio 1.32 performance page for Istio 1.24. vCPU: a sidecar about 0.20, a waypoint about 0.25, a ztunnel about 0.06. Memory: a sidecar about 60 MB, a waypoint about 60 MB, a ztunnel about 12 MB. Sidecar and waypoint ran with two worker threads. Not measured for this post.](./images/istio-mtls-proxy-resources.svg)

*Published by the Istio project for Istio 1.24. A request crosses two sidecars, or two ztunnels.*

The charts request `100m` CPU and `128Mi` of memory for each sidecar, and `200m` and `512Mi` for each ztunnel.

**What it cannot do.** `STRICT` protects a workload that has a proxy. A pod outside the mesh is not encrypted and not refused. In sidecar mode the keys sit in the application's pod: the [comparison of the modes](https://istio.io/v1.32/docs/overview/dataplane-modes/) answers "Yes" to whether a compromised application pod gives access to mesh keys. Ambient mode answers "No", and the same page lists what it lacks: multi-cluster installations, multi-network support, virtual machines and sidecar-to-waypoint interoperability. Encryption with no proxy and no identity is what Cilium offers ([Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/)).

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Every PeerAuthentication, with its namespace and mode
kubectl get peerauthentication --all-namespaces

# Every DestinationRule: look for a tls block under trafficPolicy
kubectl get destinationrule --all-namespaces -o yaml

# Sidecar mode: the mode istioctl resolves for one pod
istioctl x describe pod <pod> -n <namespace>

# Sidecar mode: the certificate Envoy holds, and when it expires
istioctl proxy-config secret <pod> -n <namespace>

# Sidecar mode: the server's access log, with Envoy's response flags
kubectl logs <pod> -c istio-proxy -n <namespace>

# Ambient mode: HBONE or TCP for each workload this ztunnel knows
istioctl ztunnel-config workloads

# Ambient mode: refused connections, in the ztunnel on the server's node
kubectl logs -n istio-system <ztunnel-pod> | grep "policy rejection"
```

- **A client without a proxy fails after `STRICT`.**
  - The client sees a closed connection: `000` and exit code 56 from `curl` in the documentation's example.
  - In ambient mode the server's ztunnel logs `connection closed due to policy rejection`, then `explicitly denied by:` and the policy's namespace and name, here `istio_converted_static_strict`.
  - Add the client to the mesh, or set a workload policy with `PERMISSIVE` on the port it needs.
- **Plaintext keeps arriving and nothing fails.**
  - The mode is `PERMISSIVE`, set or inherited. The migration task says that under it "no authentication or authorization checks will be performed for plaintext traffic by default".
- **`503` after a `DestinationRule` was applied.**
  - The rule sets a `tls` mode that the server refuses. The [network problems page](https://istio.io/v1.32/docs/ops/common-problems/network-issues/) names the response flag `UF` for this conflict.
  - That page also says a rule without TLS settings "defaults to `DISABLE`". At `1.32.2` this holds only with auto mutual TLS off.
  - No analyzer finds the conflict. Run for this post on the `STRICT` policies above, a `ledger` Service and Deployment, and a `DestinationRule` for it with `mode: DISABLE`:

    ```text
    $ istioctl analyze --use-kube=false --color=false conflict/

    ✔ No validation issues found when analyzing:
      - conflict/destination-rule-disable.yaml
      - conflict/ledger-workload.yaml
      - conflict/peer-authentication.yaml
    ```

  - None of the 69 messages in [`messages.yaml`](https://github.com/istio/istio/blob/1.32.2/pkg/config/analysis/msg/messages.yaml) mentions mutual TLS or `PeerAuthentication`. `IST0128` and `IST0129` warn about a `DestinationRule` that sets a TLS mode without `caCertificates`.
- **Probes fail once the pod is in the mesh.**
  - Sidecar mode: the kubelet has no Istio certificate. The injector rewrites HTTP, TCP and gRPC probes to the agent on port 15020 by default ([health checks](https://istio.io/v1.32/docs/ops/configuration/mesh/app-health-check/)). Look for the annotation `sidecar.istio.io/rewriteAppHTTPProbers: "false"` on the pod.
  - Ambient mode: probes arrive from the link-local address `169.254.7.127`, which Istio exempts from policy. A `NetworkPolicy` that blocks it fails the probes ([`NetworkPolicy` and ambient mode](https://istio.io/v1.32/docs/ambient/usage/networkpolicy/)).
- **A policy has no effect.**
  - It has a selector and sits in the root namespace.
  - It is the second policy without a selector in its namespace.
  - Its `portLevelMtls` key is the Service port, not the workload port.
  - It sets `DISABLE` on an ambient workload.
- **Ambient pods cannot reach each other.**
  - A `NetworkPolicy` allows the application port and not 15008. The traffic now arrives on 15008.
- **A database connection hangs under `PERMISSIVE`.**
  - The protocol is server-first, such as MySQL, and the proxy waits for the client's first bytes to tell TLS from plaintext. `STRICT` or `DISABLE` on that port ends the wait ([application requirements](https://istio.io/v1.32/docs/ops/deployment/application-requirements/)).

## Where each reader goes next

The next step depends on what the reader has to decide.

- **Platform teams.** Choose the trust domain and plug in the CA before the first workload joins, because every policy will name them. Read what a SPIFFE ID promises and how SPIRE issues one outside a mesh: [Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/).
- **CKS candidates.** Practise each scope on a `kind` cluster: apply `STRICT`, call the service from a pod without a proxy, and read the result. Then do the same task with the other tool the curriculum line names: [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/).
- **Application teams.** Read the `PeerAuthentication` and `DestinationRule` objects for the service before changing the client. Check what the platform runs when it encrypts without a proxy: [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/#in-production).

The names in this post were checked against Istio `1.32.2` in `istio/istio`, `istio/api` and `istio/ztunnel`, the `release-1.32` branch of `istio/istio.io`, the CKS curriculum v1.37 and the manual of curl `8.5.0` on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `istioctl` `1.32.2` release binary was run in a Linux container with no cluster, to validate the three example files and to analyze two sets of files offline. If Istio behaves differently from what is described, I'd like to hear about it in the project's [GitHub Discussions](https://github.com/istio/istio/discussions).
