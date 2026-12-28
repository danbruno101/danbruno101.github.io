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

The opposite failure makes no noise. With no policy at all the mode is `PERMISSIVE`: the same call returns `200` in plain text, and no `kubectl` output says so.

Istio is a service mesh. A proxy in each pod, or one on each node, holds an X.509 certificate for the workload's ServiceAccount and does mutual TLS with the proxy on the other side. Both ends prove an identity, and the application does not change.

Istio is named in the curriculum of the Certified Kubernetes Security Specialist (CKS) exam. Its documentation is on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list). [The overview](/blog/kubernetes-security-tools-and-the-cks/) places it among the sixteen tools of this series. Cilium, on the same curriculum line, encrypts traffic between nodes with WireGuard or IPsec, and neither gives a workload an identity. Its `ztunnel` mode does ([Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/)). This post follows one connection and one certificate, for three readers:

- **Platform teams** who choose between sidecar and ambient mode, own the certificate authority and have to reach `STRICT` without an outage.
- **CKS candidates** who have to write a `PeerAuthentication` policy at the right scope and show that traffic is encrypted, with `istio.io/latest/docs/` open.
- **Application teams** whose client gets a reset or a `503` after someone else applied a policy.

Everything below was read from Istio `1.32.2` (the `istio/istio`, `istio/api` and `istio/ztunnel` repositories) and the `release-1.32` documentation; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 lists Istio under Minimize Microservice Vulnerabilities, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Implement Pod-to-Pod encryption (Cilium, Istio)". The v1.29 line asked for mutual TLS and named no tool ([What changed since v1.29](/blog/kubernetes-security-tools-and-the-cks/#what-changed-since-v129)). [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed) lists "Istio Documentation" at `istio.io/latest/docs/`. That path says `latest`, not a release, and the [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) name no Istio release. The curriculum does not name `PeerAuthentication`, sidecar mode, ambient mode or `istioctl`.

## Two data planes, one certificate authority

A proxy does the mutual TLS, and Istio `1.32.2` has two places to put it. In both, `istiod` is the control plane. It sends configuration to the proxies and, by default, is the certificate authority (CA) that signs their certificates.

![Two rows under istiod, which signs certificates on port 15012. Sidecar mode: the Envoy in each pod speaks mutual TLS to the other and plain text to its app. Ambient mode: the node's ztunnel opens listeners on ports 15001, 15006 and 15008 inside each pod's network namespace, and HBONE runs between the two pods. A waypoint joins only for layer 7 policy.](./images/istio-mtls-two-data-planes.svg)

*Where the TLS session starts and ends in each mode.*

**Sidecar mode.** In a namespace labeled `istio-injection=enabled`, the injector adds an Envoy proxy to every new pod as the container `istio-proxy`. [Injection](https://istio.io/v1.32/docs/setup/additional-setup/sidecar-injection/) "occurs at pod creation time", so pods that already run have to be recreated, for example with `kubectl rollout restart`.

`istiod`'s `ENABLE_NATIVE_SIDECARS` defaults to `auto`. When every node's kubelet reports 1.33 or later, the injector puts `istio-proxy` under `spec.initContainers` with `restartPolicy: Always`, a native sidecar, and not under `spec.containers` ([`webhook.go`](https://github.com/istio/istio/blob/1.32.2/pkg/kube/inject/webhook.go)). There, this lists `istio-proxy` on an injected pod:

```bash
kubectl get pod <pod> -o jsonpath='{.spec.initContainers[*].name}'
```

iptables rules in the pod send outbound connections to Envoy on port 15001 and inbound ones to port 15006. An init container, `istio-init`, writes them and needs `NET_ADMIN` and `NET_RAW`. The Baseline and Restricted levels of the Pod Security Standards block both. The Istio CNI plugin does the same work without them ([application requirements](https://istio.io/v1.32/docs/ops/deployment/application-requirements/)).

The client's Envoy starts the TLS session and the server's Envoy ends it. The minimum between sidecars is TLS 1.2 ([security concepts](https://istio.io/v1.32/docs/concepts/security/)). `meshMTLS.minProtocolVersion: TLSV1_3` in `meshConfig` raises it ([`utils.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/security/authn/utils/utils.go)).

**Ambient mode.** A namespace or pod labeled `istio.io/dataplane-mode=ambient` joins the mesh without a restart and without a new container. Two components, each a DaemonSet, do the work ([traffic redirection](https://istio.io/v1.32/docs/ambient/architecture/traffic-redirection/)):

- **The `istio-cni` node agent** enters the pod's network namespace and sets the redirection rules.
- **`ztunnel`** opens its listeners inside that same network namespace: 15001 for outbound traffic, 15006 for inbound plain text and 15008 for inbound HBONE ([`ARCHITECTURE.md`](https://github.com/istio/ztunnel/blob/1.32.2/ARCHITECTURE.md)).

HBONE is Istio's name for HTTP CONNECT over HTTP/2 over mutual TLS ([HBONE](https://istio.io/v1.32/docs/ambient/architecture/hbone/)). For it, ztunnel uses only TLS 1.3 by default, with two cipher suites ([README](https://github.com/istio/ztunnel/blob/1.32.2/README.md)). Started with `TLS12_ENABLED=true`, it also offers TLS 1.2 ([`lib.rs`](https://github.com/istio/ztunnel/blob/1.32.2/src/tls/lib.rs)). Its listeners live in the pod's network namespace, so traffic is encrypted before it leaves the pod: the [data plane page](https://istio.io/v1.32/docs/ambient/architecture/data-plane/) says the tunnels "are in fact between the source and destination pods".

ztunnel works at layer 4: its README puts "Terminating user HTTP traffic" out of scope. Policy on HTTP methods or paths needs a waypoint: an Envoy deployed through a Kubernetes `Gateway` with `gatewayClassName: istio-waypoint` ([waypoints](https://istio.io/v1.32/docs/ambient/usage/waypoint/)).

The modes can share a mesh. A sidecar speaks HBONE to an ambient pod when its proxy metadata has `ISTIO_META_ENABLE_HBONE` set to `true`, which the `ambient` profile does. A pod configured for both modes runs in sidecar mode ([adding workloads](https://istio.io/v1.32/docs/ambient/usage/add-workloads/)).

## How a workload gets its certificate

The private key is made next to the workload and stays there. Only a certificate signing request (CSR) goes to `istiod`.

![Sequence between Envoy, the Istio agent, istiod and kube-apiserver. The agent makes a key and a CSR in the pod and sends the CSR with the ServiceAccount token to istiod. istiod has the API server review the token, signs a certificate whose URI SAN comes from the token, and returns it. The agent hands it to Envoy over SDS and starts again at half the lifetime.](./images/istio-mtls-certificate-sequence.svg)

*Sidecar mode, from key generation to rotation.*

- **The key (steps 1 and 7).** The Istio agent, `pilot-agent`, generates it in the `istio-proxy` container and later hands it to Envoy over the secret discovery service (SDS), a Unix socket in the pod. The default is RSA with 2048 bits (`WORKLOAD_RSA_KEY_SIZE`). `ECC_SIGNATURE_ALGORITHM=ECDSA` switches to P-256 ([`options.go`](https://github.com/istio/istio/blob/1.32.2/pilot/cmd/pilot-agent/options/options.go)).
- **The proof of identity (steps 2 to 4).** A projected ServiceAccount token. The injector mounts it at `/var/run/secrets/tokens/istio-token` with the audience `istio-ca` and `expirationSeconds: 43200`. `istiod` sends it to the API server in a `TokenReview` and takes the namespace and the ServiceAccount from the answer ([`kube_jwt.go`](https://github.com/istio/istio/blob/1.32.2/security/pkg/server/ca/authenticate/kubeauth/kube_jwt.go)).
- **The signature (step 5).** `CreateCertificate` in `istiod` takes the public key from the CSR and the name from the caller: "the SAN is the identity of the caller in authentication result" ([`server.go`](https://github.com/istio/istio/blob/1.32.2/security/pkg/server/ca/server.go)). A pod cannot ask for another ServiceAccount's name.
- **The lifetime (step 8).** The agent asks for 24 hours (`SECRET_TTL`). `istiod` refuses a request above `MAX_WORKLOAD_CERT_TTL`, 90 days by default ([`istio_ca.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/bootstrap/istio_ca.go)). The agent rotates at half the lifetime (`SECRET_GRACE_PERIOD_RATIO`, 0.5), about every 12 hours.

When `istiod` is down, renewal fails and the agent logs `failed to sign:` ([`secretcache.go`](https://github.com/istio/istio/blob/1.32.2/security/pkg/nodeagent/cache/secretcache.go)). Certificates already issued stay valid until they expire. Renewal starts at half the lifetime, so a default mesh has about 12 hours before the first ones run out.

The identity is a URI subject alternative name (SAN):

```text
spiffe://<trust domain>/ns/<namespace>/sa/<service account>
```

That is a SPIFFE ID ([Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/) has the standard).

Ambient mode changes who holds the keys. ztunnel generates an ECDSA P-256 key for each ServiceAccount with a pod on its node, asks for 24 hours and renews at half the validity. It authenticates with its own token and names the identity it wants in the request field `ImpersonatedIdentity` ([`caclient.rs`](https://github.com/istio/ztunnel/blob/1.32.2/src/identity/caclient.rs)). `istiod` checks three things before it signs ([`node_auth.go`](https://github.com/istio/istio/blob/1.32.2/security/pkg/server/ca/node_auth.go)):

- **The caller** is an account in `CA_TRUSTED_NODE_ACCOUNTS`, which the chart sets to the `ztunnel` ServiceAccount in `istiod`'s namespace.
- **The requested identity** is in the mesh's own trust domain.
- **A pod** with the requested ServiceAccount runs on the caller's node.

A compromised node can therefore get keys only for the ServiceAccounts that have a pod on it.

## What `PeerAuthentication` decides

`PeerAuthentication` is a server-side policy: it says what a workload's proxy accepts. Its `mtls.mode` has four values ([`peer_authentication.proto`](https://github.com/istio/api/blob/1.32.2/security/v1beta1/peer_authentication.proto)):

- **`STRICT`.** Only mutual TLS, with a client certificate.
- **`PERMISSIVE`.** Mutual TLS or plain text, on the same port.
- **`DISABLE`.** Plain text. In ambient mode it cannot turn HBONE off, and the [L4 policy page](https://istio.io/v1.32/docs/ambient/usage/l4-policy/) says such a policy is ignored. The `1.32.2` code handles it as `PERMISSIVE`: under a `STRICT` parent, the workload or port accepts plain text again ([`authorization.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/serviceregistry/ambient/authorization.go)).
- **`UNSET`.** The mode of the parent scope.

The scope comes from the object's namespace and its `selector`:

- **Mesh-wide.** In the root namespace (`istio-system` by default), without a selector.
- **Namespace-wide.** In any other namespace, without a selector.
- **Workload.** With a selector, in the workload's own namespace.
- **Port.** `portLevelMtls` inside a workload policy. The key is the port of the workload, not the port of the Service.

For each workload `istiod` resolves one mode in `ComposePeerAuthentication` ([`policy_applier.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/security/authn/policy_applier.go)). It starts from `PERMISSIVE`. A mesh-wide mode replaces that, a namespace-wide mode replaces the mesh-wide one, a workload mode replaces both, and a port entry replaces the workload mode for that port. Three rules catch people:

- **No policy means `PERMISSIVE`.** Encryption between two proxies is on by default (next section). Refusing plain text is not.
- **The oldest policy wins inside one scope.** A second mesh-wide or namespace-wide policy is skipped, and `istiod` logs `Namespace/mesh-level PeerAuthentication is already defined`. Two workload policies that select one pod are not merged either: the older applies, and nothing is logged above debug level.
- **A selector in the root namespace is ignored.** The comment on the `selector` field says such a policy matches workloads in every namespace. A note in the same file and the code say it is ignored.

The two data planes enforce the resolved mode differently:

- **A sidecar** gets its inbound filter chains from the mode. Envoy runs each connection through one filter chain, picked here by whether the connection opens with a TLS handshake. Under `STRICT` every chain matches the transport protocol `tls` and terminates it. `PERMISSIVE` adds chains for `raw_buffer`, which is plain text ([`filterchain_options.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/networking/core/filterchain_options.go)).
- **ztunnel** gets an authorization policy. For a workload whose mode resolves to `STRICT`, `istiod` sends a `DENY` policy named `istio_converted_static_strict` that matches every connection without a peer identity ([`policies.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/serviceregistry/ambient/policies.go)). When a workload policy makes a port exception under a `STRICT` parent, `istiod` sends one merged `DENY` policy instead, named after that object.

Mesh-wide `STRICT`, namespace-wide `STRICT`, and one port that still accepts plain text:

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
# Workload: port 9090 of the ledger pods also accepts plain text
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

`istioctl validate` checks a file without a cluster. Run for this post with the `1.32.2` binary, it accepts that file and the `AuthorizationPolicy` further down. It rejects the namespace-wide policy with the `portLevelMtls` block added: "mesh/namespace peer authentication cannot have port level mTLS".

On a cluster the API server refuses that file too, because the CRD carries a rule with the message `portLevelMtls requires selector`. `kubectl get pa -A` (`pa` is the short name) prints a `MODE` column, which stays empty for a policy that only sets `portLevelMtls`, such as `ledger-metrics`.

## What the client sends

`STRICT` and `PERMISSIVE` tell no client what to send. Auto mutual TLS does, through `enableAutoMtls` in the mesh configuration, which defaults to `true`. In sidecar mode it works per endpoint:

- The injector labels each pod `security.istio.io/tlsMode: istio`.
- `istiod` passes the value on as metadata of the endpoint, which is one pod behind a Service.
- Each Envoy cluster, which is one upstream Service port, gets two transport sockets, the wrappers Envoy puts around a connection. `tlsMode-istio` is mutual TLS with the workload certificate, for endpoints that carry the value. `tlsMode-disabled` is plain text, for the rest ([`cluster_tls.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/networking/core/cluster_tls.go)).

One Service with pods inside and outside the mesh therefore gets the right protocol for each pod. The client's Envoy also checks that the server's certificate names a ServiceAccount that runs the Service, which the documentation calls secure naming.

Two cases differ:

- **`DISABLE` reaches the client.** `istiod` leaves the `tlsMode` value off an endpoint whose resolved mode is `DISABLE` (`checkMtlsEnabled` in [`mtls_checker.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/xds/endpoints/mtls_checker.go)), and client sidecars send it plain text.
- **A headless Service gets one choice for all its pods.** If one of them has no proxy, clients send plain text to all, and those under `STRICT` refuse it ([`push_context.go`](https://github.com/istio/istio/blob/1.32.2/pilot/pkg/model/push_context.go)).

A `DestinationRule` matters only when it sets `trafficPolicy.tls`. The comment on `enable_auto_mtls` says such a rule "is always used instead":

- **`mode: DISABLE`** sends plain text, also to a `STRICT` server.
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

- **`principals`** is the identity without `spiffe://`. The field "requires mTLS enabled" ([`authorization_policy.proto`](https://github.com/istio/api/blob/1.32.2/security/v1beta1/authorization_policy.proto)). `serviceAccounts: ["checkout/checkout"]` is the shorter form. The two cannot be combined.
- **An `ALLOW` policy closes everything else.** Once a workload has one, a request that matches none is denied. A plain text connection has no principal and never matches. Port 9090 of the example above is closed too, until a second rule allows it.
- **`principals` and `ports` are layer 4 attributes**, so ztunnel can enforce this policy. An `ALLOW` rule with an HTTP attribute such as `methods` denies the traffic at ztunnel. A `DENY` policy whose rules have only HTTP attributes "is not enforced by ztunnel and does not block any traffic" ([L4 policy](https://istio.io/v1.32/docs/ambient/usage/l4-policy/)). Both need a waypoint.
- **With a waypoint, the server's ztunnel sees the waypoint's identity.** A rule on the client's principal has to be attached to the waypoint, with `targetRefs` in place of `selector` ([L7 features](https://istio.io/v1.32/docs/ambient/usage/l7-features/)).

## Checking that a connection is mutual TLS

The documentation gives different checks for the two data planes. The output blocks below are quoted from it, and the `istioctl` strings come from the `1.32.2` source.

In sidecar mode the server's Envoy adds the `X-Forwarded-Client-Cert` header to a request that arrived over mutual TLS. The [authentication policy task](https://istio.io/v1.32/docs/tasks/security/authentication/authn-policy/) reads it back from `httpbin` (wrapped here):

```text
"By=spiffe://cluster.local/ns/foo/sa/httpbin;Hash=<redacted>;Subject=\"\";
URI=spiffe://cluster.local/ns/foo/sa/curl"
```

`By` is the server's identity and `URI` the client's. Four more commands read configuration, not traffic:

- **`istioctl proxy-config listeners <pod>`** with `--port 15006` prints one line for each inbound filter chain. Its `MATCH` column carries `Trans: tls` or `Trans: raw_buffer` ([`listener.go`](https://github.com/istio/istio/blob/1.32.2/istioctl/pkg/writer/envoy/configdump/listener.go)). A `raw_buffer` line is a port that still accepts plain text. Under `STRICT` there is none.
- **`istioctl proxy-config cluster <pod>`** on the client, with `--fqdn <host> -o json`, shows `transportSocketMatches` with `tlsMode-istio` and `tlsMode-disabled`. Without them a `DestinationRule` set the mode, the Service is headless, or a mesh-wide or namespace-wide `DISABLE` applies.
- **`istioctl proxy-config secret <pod>`** lists the workload certificate (`default`) and the root (`ROOTCA`) with their `NOT AFTER` dates.
- **`istioctl x describe pod <pod>`** prints `Effective PeerAuthentication:`, `Workload mTLS mode: STRICT`, and under `Applied PeerAuthentication:` every policy that matches the pod. `istioctl` computes this from the policy objects and does not ask the proxy ([`describe.go`](https://github.com/istio/istio/blob/1.32.2/istioctl/pkg/describe/describe.go)). The [documentation page](https://istio.io/v1.32/docs/ops/diagnostic-tools/istioctl-describe/) shows an older release's output.

In ambient mode `istioctl ztunnel-config workloads` lists each workload ztunnel knows, with `HBONE` or `TCP` in the `PROTOCOL` column. The [verification page](https://istio.io/v1.32/docs/ambient/usage/verify-mtls-enabled/) warns that `HBONE` there "doesn't mean your workload will reject any plaintext traffic". For traffic it points at ztunnel's metrics: `istio_tcp_connections_opened_total` with `connection_security_policy="mutual_tls"`.

ztunnel also writes one access-log line for each connection when it ends. `src.identity` and `dst.identity` are on the line only when the connection was mutual TLS ([`metrics.rs`](https://github.com/istio/ztunnel/blob/1.32.2/src/proxy/metrics.rs)), so the line for a plain text client has `src.addr` and no `src.identity`.

`istioctl ztunnel-config certificates` lists the certificates one ztunnel holds, and `istioctl ztunnel-config policies` the policies. `istio_converted_static_strict` in that list does not mean that a workload is `STRICT`: `istiod` sends it as soon as any `PeerAuthentication` exists.

The last check in both modes is `tcpdump`. The migration task runs it in the `istio-proxy` container, which needs `values.global.proxy.privileged=true`. The ambient page runs it on the node, on the application port and on 15008.

## In production

Four decisions come before the first policy: the profile, the CA, the trust domain, and the order in which namespaces move to `STRICT`.

**Install.** `istioctl install --set profile=<name>`, or the Helm charts with the same profile names ([profiles](https://istio.io/v1.32/docs/setup/additional-setup/config-profiles/)). `default` installs `istiod` and an ingress gateway ([`default.yaml`](https://github.com/istio/istio/blob/1.32.2/manifests/profiles/default.yaml)), and the page recommends it for production. `ambient` installs `istiod`, the CNI node agent and ztunnel.

**The certificate authority.** Left alone, `istiod` generates a self-signed root certificate valid for ten years and stores it, with its key, in the Secret `istio-ca-secret`. To use another CA, create the Secret `cacerts` in `istio-system` before installing, with `ca-cert.pem`, `ca-key.pem`, `cert-chain.pem` and `root-cert.pem` ([plug in CA certificates](https://istio.io/v1.32/docs/tasks/security/cert-management/plugin-ca-cert/)). The page recommends one intermediate per cluster and a root kept offline.

**The trust domain.** `trustDomain` in the mesh configuration, `cluster.local` by default. It is the first part of every identity and of every `principals` string, so changing it later means rewriting policies. `trustDomainAliases` makes old and new names equal. A server also verifies that its peer is in the same trust domain ([security model](https://istio.io/v1.32/docs/ops/deployment/security-model/)).

**The way to `STRICT`.** Start from the default, find the plain text, then apply `STRICT` one namespace at a time and mesh-wide last. The [metrics reference](https://istio.io/v1.32/docs/reference/config/metrics/) says `connection_security_policy` is `mutual_tls` when Istio secured the connection and the report comes from the destination, and `unknown` on every source report. So filter `istio_requests_total` and `istio_tcp_connections_opened_total` on `reporter="destination"`. A series without `mutual_tls` is a client to fix first.

In ambient mode `STRICT` also cuts open connections. ztunnel checks every inbound connection again when its policies change and closes one that no longer passes ([`connection_manager.rs`](https://github.com/istio/ztunnel/blob/1.32.2/src/proxy/connection_manager.rs)). Its access log says `connection closed due to policy change`. A long-lived plain text connection, such as a database client outside the mesh, drops when the policy arrives, not at its next reconnect. What Envoy does with an open connection was not established for this post.

**What it costs.** The `1.32` [performance page](https://istio.io/v1.32/docs/ops/deployment/performance-and-scalability/) still publishes the figures measured on Istio 1.24.

![Two bar charts of proxy resource use at 1,000 HTTP requests per second with a 1 KB payload. vCPU: a sidecar about 0.20, a waypoint about 0.25, a ztunnel about 0.06. Memory: a sidecar about 60 MB, a waypoint about 60 MB, a ztunnel about 12 MB.](./images/istio-mtls-proxy-resources.svg)

*Published by the Istio project for Istio 1.24. A request crosses two sidecars, or two ztunnels.*

The Helm charts request `100m` CPU and `128Mi` for each sidecar, and `200m` and `512Mi` for each ztunnel.

**What it cannot do.** Traffic to a pod that has no proxy is neither encrypted nor refused, whatever the policies say. A sidecar enforces nothing on traffic it does not capture: UDP, port 22, and any port in the pod's `excludeInboundPorts` annotation ([traffic capture limitations](https://istio.io/v1.32/docs/ops/best-practices/security/#understand-traffic-capture-limitations)). In sidecar mode the keys sit in the application's pod: the [comparison of the modes](https://istio.io/v1.32/docs/overview/dataplane-modes/) answers "Yes" to whether a compromised application pod gives access to mesh keys. Ambient mode answers "No", and the same page lists what it lacks: multi-cluster installations, multi-network support, virtual machines and sidecar-to-waypoint interoperability. Encryption between nodes with no proxy and no identity is what Cilium's WireGuard and IPsec modes offer ([Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/)).

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Every PeerAuthentication, with its namespace and mode
kubectl get pa --all-namespaces

# Every DestinationRule: look for a tls block under trafficPolicy
kubectl get destinationrule --all-namespaces -o yaml

# Sidecar mode: the resolved mode for one pod, and the policies behind it
istioctl x describe pod <pod> -n <namespace>

# Sidecar mode: inbound filter chains (Trans: raw_buffer is plain text)
istioctl proxy-config listeners <pod> -n <namespace> --port 15006

# Sidecar mode: the calling pod's access log. Off by default:
# only the demo profile sets meshConfig.accessLogFile
kubectl logs <client-pod> -c istio-proxy -n <namespace>

# Ambient mode: the policies one ztunnel holds
istioctl ztunnel-config policies

# Ambient mode: the ztunnel on the server's node, then what it refused
kubectl get pods -n istio-system -l app=ztunnel -o wide
kubectl logs -n istio-system <ztunnel-pod> | grep "policy rejection"
```

- **A client without a proxy fails after `STRICT`.**
  - The client sees a closed connection: `000` and exit code 56 from `curl`.
  - Sidecar mode: the server's `proxy-config listeners` output has no `Trans: raw_buffer` line.
  - Ambient mode: the ztunnel on the server's node logs the connection at level `error`, and the last field names the policy. This one is built from the format strings in [`proxy.rs`](https://github.com/istio/ztunnel/blob/1.32.2/src/proxy.rs), not copied from a log, and wrapped:

    ```text
    error="connection closed due to policy rejection: explicitly denied by:
    istio-system/istio_converted_static_strict"
    ```

  - With a port exception on the workload, such as `ledger-metrics` above, it names the merged policy:

    ```text
    payments/converted_peer_authentication_ledger-metrics
    ```

  - Add the client to the mesh, or set `PERMISSIVE` on the port it needs.
- **Plain text keeps arriving and nothing fails.**
  - The mode is `PERMISSIVE`, set or inherited. The migration task says that under it "no authentication or authorization checks will be performed for plaintext traffic by default".
  - Look for `Workload mTLS mode: PERMISSIVE` in `istioctl x describe pod`, and for destination reports without `mutual_tls`.
- **`503` after a `DestinationRule` was applied.**
  - The rule sets a `tls` mode that the server refuses, such as `DISABLE` against `STRICT`. The [network problems page](https://istio.io/v1.32/docs/ops/common-problems/network-issues/) names the response flag `UF`, "Failed to connect to upstream", so it is in the calling pod's access log.
  - Look at `trafficPolicy.tls` in the rule. Remove the block, which leaves auto mutual TLS in place, or set `mode: ISTIO_MUTUAL`.
  - `istioctl analyze --use-kube=false` reports nothing for this conflict at `1.32.2` (run for this post on the policies above, a `ledger` workload and a `DestinationRule` with `mode: DISABLE`).
- **Probes fail once the pod is in the mesh.**
  - Sidecar mode: the kubelet has no Istio certificate, so the injector rewrites probes to the agent on port 15020 ([health checks](https://istio.io/v1.32/docs/ops/configuration/mesh/app-health-check/)). Look for the annotation `sidecar.istio.io/rewriteAppHTTPProbers: "false"` on the pod.
  - Ambient mode: probes arrive from the link-local address `169.254.7.127`, which Istio exempts from policy. A `NetworkPolicy` that blocks it fails the probes ([`NetworkPolicy` and ambient mode](https://istio.io/v1.32/docs/ambient/usage/networkpolicy/)).
- **A policy has no effect.**
  - It has a selector and sits in the root namespace.
  - It is the second policy without a selector in its namespace. `istiod`'s log has the `already defined` warning.
  - It is the newer of two workload policies that select the same pod.
  - Its `portLevelMtls` key is the Service port, not the workload port.
  - It sets `DISABLE` on an ambient workload. ztunnel still speaks HBONE, and the policy acts as `PERMISSIVE`.
  - Look at `Applied PeerAuthentication:` in `istioctl x describe pod`: it lists every policy that matches.
- **Ambient pods cannot reach each other.**
  - A `NetworkPolicy` allows the application port and not 15008. The traffic now arrives on 15008.
- **A plain text client cannot talk to a database under `PERMISSIVE`.**
  - The protocol is server-first, such as MySQL, and the proxy inspects the client's first bytes to tell TLS from plain text. Clients with a proxy open with TLS and are not affected.
  - Set `STRICT` or `DISABLE` on that port, or put the client in the mesh ([application requirements](https://istio.io/v1.32/docs/ops/deployment/application-requirements/)).

## Where each reader goes next

The next step depends on what the reader has to decide.

- **Platform teams.** Choose the trust domain and plug in the CA before the first workload joins, because every policy will name them. Read what a SPIFFE ID promises and how SPIRE issues one outside a mesh: [Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/).
- **CKS candidates.** Practice each scope on a `kind` cluster: label a namespace, recreate its pods, apply `STRICT`, call the service from a pod without a proxy, and read the result. Then do the same task with the other tool the curriculum line names: [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/).
- **Application teams.** Read the `PeerAuthentication` and `DestinationRule` objects for the service before changing the client. Check what the platform runs when it encrypts without a proxy: [Inside Cilium transparent encryption](/blog/inside-cilium-transparent-encryption/#in-production).

The names in this post were checked against Istio `1.32.2` in `istio/istio`, `istio/api` and `istio/ztunnel`, the `release-1.32` branch of `istio/istio.io`, the CKS curriculum v1.37 and the manual of curl `8.5.0` on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `istioctl` `1.32.2` release binary was run in a Linux container with no cluster, to validate the three example files and to analyze two sets of files offline. If Istio behaves differently from what is described, I'd like to hear about it in the project's [GitHub Discussions](https://github.com/istio/istio/discussions).
