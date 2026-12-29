---
title: "Inside cosign"
description: "How cosign v3 signs an image digest and stores the result as an OCI referrer, key-pair and keyless signing, attestations, verifying Kubernetes release artifacts, and what the Sigstore policy-controller checks at admission."
pubDate: 2026-12-21
updatedDate: 2026-12-28
series: "Kubernetes security tools and the CKS"
seriesOrder: 14
---

A Deployment names `registry.example.com/app:1.4.2`. Anyone with push access to that repository can move the tag, and a node that pulls the image gets whatever the tag points at that day. A digest fixes the content and still says nothing about who built it. The Sigstore `policy-controller` states the first half in a code comment: "Require digests, otherwise the validation is meaningless since the tag can move" ([`validator.go`](https://github.com/sigstore/policy-controller/blob/v0.15.1/pkg/webhook/validator.go)).

cosign covers the second half. It signs the digest of an image or a file, with a key or with a short-lived certificate bound to an identity. For an image it stores the result in the registry, next to the image. cosign is a command-line program; the check at admission is a separate project, `policy-controller`.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name cosign. [The overview](/blog/kubernetes-security-tools-and-the-cks/) lists it as implied by the curriculum's line on signing and validating artifacts. This post follows a signature from the signer to the registry to the admission webhook, for three readers:

- **Platform teams** who decide what an admission policy trusts and what happens to an image that no policy matches.
- **CKS candidates** who need to verify a binary or an image with cosign and read a `ClusterImagePolicy`.
- **Application teams** whose pipeline signs the image, and whose pods are rejected when the signature is not where the cluster looks.

Everything below was read from cosign `v3.1.7`, `policy-controller` `v0.15.1`, the Kubernetes v1.37 documentation and the Sigstore documentation, and the `v3.1.7` binary was run for this post; the full list is at the end.

## Where the CKS puts it

The [curriculum](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) puts signing in Supply Chain Security, which is 20% of the exam, in the line "Secure your supply chain (permitted registries, sign and validate artifacts, etc.)". Cluster Setup has a second line, "Verify platform binaries before deploying". Neither names cosign. The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no Sigstore entry. It does cover the kubernetes.io task [Verify Signed Kubernetes Artifacts](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/verify-signed-artifacts/), which uses cosign and names `policy-controller`. `cosign` is not among the tools the [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) list as pre-installed on the SSH hosts ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) names them). The task asks for "`cosign` v2.5.0 or later", and v3 changed the defaults. The release on a host therefore decides which commands below behave as shown.

## Signing a file with a key, offline

`cosign sign-blob` signs a file and writes the result to a local file. `cosign generate-key-pair` takes the password from `COSIGN_PASSWORD` and writes `cosign.key` (encrypted) and `cosign.pub`.

At `v3.1.7` a key alone does not make signing offline. With the network available, `sign-blob --key cosign.key` did two things first:

- It fetched a signing config from `tuf-repo-cdn.sigstore.dev`. That host serves Sigstore's repository for The Update Framework (TUF). The repository distributes the service URLs and the trusted root: the certificates and keys a verifier relies on.
- It asked for consent, because the config names Rekor, the public transparency log. The entry is "stored in public transparency logs and cannot be removed later". With no answer, cosign ended with `user declined the prompt` and wrote no signature.

A signing config with no Rekor URL uploads nothing ([`common.go`](https://github.com/sigstore/cosign/blob/v3.1.7/cmd/cosign/cli/signcommon/common.go)). `cosign signing-config create` with no service flag writes one. The commands below ran in a network namespace with no interface up. In every output block of this post, long lines are folded at 88 columns and `...` marks a cut.

```text
$ cosign signing-config create --out signing-config.json

$ cat signing-config.json; echo
{"mediaType":"application/vnd.dev.sigstore.signingconfig.v0.2+json","rekorTlogConfig":{}
,"tsaConfig":{}}
...
$ cosign sign-blob --key cosign.key --signing-config signing-config.json \
  --bundle release-notes.sigstore.json release-notes.txt
Using payload from: release-notes.txt
Signing artifact...
Wrote bundle to file release-notes.sigstore.json

$ jq . release-notes.sigstore.json
{
  "mediaType": "application/vnd.dev.sigstore.bundle.v0.3+json",
  "verificationMaterial": {
    "publicKey": {
      "hint": "qEkT17GTRODxA35jOTPoaKWinMXmCFSeBQ9ypMcCX9M="
    }
  },
  "messageSignature": {
    "messageDigest": {
      "algorithm": "SHA2_256",
      "digest": "qLmpwmCXEB3pBLxLlEKpSkKYzPJQJCfXqVdoP3Jl8hs="
    },
    "signature": "MEUCIQDjuYydtq4p9QPCSC6lqtq/ijxdVINv5SfHxhbKyQZnFQIgQIZvSOCjl7Ih9i6pqI
kaaNVGImhGkaK5OVIaq3MglxU="
  }
}
...
$ cosign verify-blob --key cosign.pub --bundle release-notes.sigstore.json \
  --rekor-threshold=0 release-notes.txt
WARNING: Skipping tlog verification is an insecure practice that lacks transparency and 
auditability verification for the blob.
Verified OK
```

The result is a Sigstore bundle: one JSON file with the signature and what a verifier needs besides the file and the key. `hint` is the SHA-256 of the public key in DER form. `digest` is the SHA-256 of the file. A copy of the file with one added line failed with `invalid signature` and exit code 1.

With a key, `--rekor-threshold=0` makes cosign skip the trusted root, so verification fetches nothing. It replaces the deprecated `--insecure-ignore-tlog`. Without it, and with the network available, the same command ended with `not enough verified log entries` and the count `0 < 1`. The default expects one log entry and this bundle has none. A bundle with a log entry or a certificate verifies offline with `--trusted-root <file>`.

## Signing an image, and where the signature goes

`cosign sign` takes an image reference, signs its digest and stores the same kind of bundle in the registry. A tag is accepted with a warning: "The ability to refer to images by tag will be removed in a future release".

![Where cosign sits. cosign sign pushes a bundle to the OCI registry that holds the image. cosign verify pulls the bundle. Above them are the Sigstore services: Fulcio, Rekor, a timestamp authority and a TUF repository. Signing gets a log entry there, and a certificate when keyless; verifying gets the trusted root. In the cluster, kube-apiserver sends pods and workloads from labeled namespaces to policy-controller, which applies ClusterImagePolicy objects, fetches the TUF root at start, resolves tags and reads the .sig tag by default.](./images/cosign-where-it-sits.svg)

*cosign runs where images are built and checked. In the cluster, `policy-controller` does the checking.*

[v3.0.0](https://github.com/sigstore/cosign/blob/v3.1.7/CHANGELOG.md) made the bundle the default and stores an image signature "as an OCI Image 1.1 referring artifact". A referrer is a manifest whose `subject` field names another manifest's digest, and a registry lists them at `/v2/<name>/referrers/<digest>` ([OCI specification](https://github.com/opencontainers/distribution-spec/blob/v1.1.0/spec.md)).

The commands below ran against a stub OCI registry written for this post, on the loopback interface with no other network. `$IMG` is the image by its digest, and `$D` is that digest. `$R` is `localhost:5000/v2/app`. `$B` is the one layer of the manifest that the referrers call lists.

```text
$ cosign sign --key cosign.key --signing-config signing-config.json \
  --allow-http-registry $IMG
Signing artifact...
Pushing signature to: localhost:5000/app

$ curl -s $R/tags/list; echo
{"name": "app", "tags": ["v1"]}

$ curl -s $R/referrers/$D | jq -c ".manifests[] | {digest, artifactType}"
{"digest":"sha256:f82dfa7591370c0fb5a343329e351062ddf8412764a2461f7fe2890f0f44d6e4","art
ifactType":"application/vnd.dev.sigstore.bundle.v0.3+json"}
...
$ curl -s $R/blobs/$B | jq -r .dsseEnvelope.payload | base64 -d | jq .
{
  "_type": "https://in-toto.io/Statement/v1",
  "subject": [
    {
      "digest": {
        "sha256": "5e52742c8ec6d5137108d18815552740864243812d1c6feeed7e9b2ba971c744"
      },
      "annotations": {}
    }
  ],
  "predicateType": "https://sigstore.dev/cosign/sign/v1",
  "predicate": {}
}
...
$ cosign verify --key cosign.pub --rekor-threshold=0 --allow-http-registry $IMG
...
  - The signatures were verified against the specified public key
```

Signing adds no tag. The new manifest's layer is a bundle with the hint for the public key and a Dead Simple Signing Envelope (DSSE). The envelope holds the signature and the payload above, an in-toto statement with an empty predicate.

An attestation is a signed statement about an artifact. A v3 signature is therefore an attestation that claims nothing beyond the digest. That is why `cosign verify` with another key failed with `no matching attestations`.

A signature can be in two other places:

- **The legacy tag.** Two deprecated flags select it together, `--new-bundle-format=false` and `--use-signing-config=false`; cosign refuses the first alone. Against the stub, they wrote the tag `sha256-<digest>.sig` and no referrer. `policy-controller` reads this tag by default.
- **The fallback tag.** Against the stub started without the referrers API, cosign wrote an image index at the tag `sha256-<digest>`. `cosign verify` found the bundle through it.

## Keyless signing

With no `--key`, cosign signs with a key pair that exists for one signature.

![Keyless signing in seven steps. cosign creates a key pair in memory, gets an identity token, and sends the token, the public key and a proof of possession to Fulcio. Fulcio returns a ten-minute certificate with the identity and its issuer. cosign signs and discards the private key. The signature, certificate and digest go to Rekor, and a log entry comes back. cosign pushes a bundle with the signature, certificate and log entry to the registry. A verifier later checks all three, and the identity and issuer.](./images/cosign-keyless-sequence.svg)

*Keyless signing replaces a stored key with an identity and a log entry.*

The steps are from the Sigstore documentation ([overview](https://docs.sigstore.dev/cosign/signing/overview/), [security model](https://docs.sigstore.dev/about/security/)). Fulcio "signs X.509 certificates valid for 10 minutes" ([Fulcio](https://docs.sigstore.dev/certificate_authority/overview/)). A later verifier therefore relies on the Rekor entry, which shows the signature was made while the certificate was valid.

The token comes from an interactive OpenID Connect flow, from `SIGSTORE_ID_TOKEN`, or from a provider named with `--oidc-provider`, such as `github-actions`. The `spiffe` provider asks the SPIFFE Workload API for a token, a JWT-SVID ([Inside SPIFFE and SPIRE](/blog/inside-spiffe-and-spire/)).

Keyless signing was not run for this post, because it writes an identity to the public log. The certificate below ships next to `kubectl` v1.37.4. `base64 -d` and `openssl x509 -noout -text` printed it.

```text
...
        Issuer: O = sigstore.dev, CN = sigstore-intermediate
        Validity
            Not Before: Dec  9 00:29:52 2026 GMT
            Not After : Dec  9 00:39:52 2026 GMT
        Subject: 
...
            X509v3 Subject Alternative Name: critical
                email:krel-staging@k8s-releng-prod.iam.gserviceaccount.com
            1.3.6.1.4.1.57264.1.1: 
                https://accounts.google.com
...
```

The subject is empty. The identity is the subject alternative name (SAN), and its issuer is in a Fulcio extension. `--certificate-identity` and `--certificate-oidc-issuer`, or their `-regexp` forms, are compared with those two values. Fulcio describes itself as "built to make short-lived certificates available to anyone", so a valid certificate alone proves little. Without an expected identity, `v3.1.7` refuses keyless verification:

```text
...
Error: --certificate-identity or --certificate-identity-regexp is required for verificat
ion in keyless mode
...
```

## Attestations

`cosign attest` and `attest-blob` sign a statement that does claim something. They take a predicate file and a `--type`, and put both in an in-toto statement about the digest. The signed statement is stored in the same bundle format.

`--type` accepts ten names or a URI ([`predicate.go`](https://github.com/sigstore/cosign/blob/v3.1.7/cmd/cosign/cli/options/predicate.go)). One `attest-blob` run per name gave the `predicateType` each one writes. These six share one or are easy to confuse; the other four are `link`, `cyclonedx`, `vuln` and `openvex`:

```text
custom            https://cosign.sigstore.dev/attestation/v1
slsaprovenance    https://slsa.dev/provenance/v0.2
slsaprovenance02  https://slsa.dev/provenance/v0.2
slsaprovenance1   https://slsa.dev/provenance/v1
...
spdx              https://spdx.dev/Document
spdxjson          https://spdx.dev/Document
...
```

The default is `custom`, which wraps the file as a string in the predicate's `Data` field. A software bill of materials (SBOM) takes the type of its format: `spdxjson` for the SPDX document that [Inside bom](/blog/inside-bom/) produces, `cyclonedx` for the CycloneDX document that [Inside Trivy](/blog/inside-trivy/) can write.

`verify-attestation` and `verify-blob-attestation` check the signature as `verify` does, then filter by `--type`. With no match, `verify-attestation` fails with `none of the attestations matched` and lists the types it found. A passing check proves who signed the statement. `--policy` takes CUE or Rego files to judge its content.

## Verifying what Kubernetes ships

Kubernetes signs its release binaries and images keyless. The kubernetes.io task documents this command for a binary:

```bash
cosign verify-blob "$BINARY" \
  --signature "$BINARY".sig \
  --certificate "$BINARY".cert \
  --certificate-identity krel-staging@k8s-releng-prod.iam.gserviceaccount.com \
  --certificate-oidc-issuer https://accounts.google.com
```

On `kubectl` v1.37.4 for `linux/amd64`, downloaded from `dl.k8s.io` with its `.sig` and `.cert` files, it printed:

```text
Flag --signature has been deprecated, please use --bundle to provide a signature
Flag --certificate has been deprecated, please use --bundle with --trusted-root to provi
de the public certificate
Verified OK
```

For an image the page documents `cosign verify` with a second release identity:

```bash
cosign verify registry.k8s.io/kube-apiserver-amd64:v1.37.4 \
  --certificate-identity krel-trust@k8s-releng-prod.iam.gserviceaccount.com \
  --certificate-oidc-issuer https://accounts.google.com
```

Run on 2026-12-28, that command passed for `v1.37.0` and failed for `v1.37.4`:

```text
Error: no matching attestations: failed to verify certificate identity: no matching Cert
ificateIdentity found, last error: expected SAN value "krel-trust@k8s-releng-prod.iam.gs
erviceaccount.com", got "promoter-summaries@k8s-releng-prod.iam.gserviceaccount.com"
...
```

The page explains the new referrers. Releases "published since v1.38.0-beta.0, including the patch releases of older minor versions" come with a signed build provenance, which the images carry as a referrer. It follows Supply-chain Levels for Software Artifacts (SLSA). `cosign tree` shows the difference:

- **`v1.37.0`** has only the `sha256-<digest>.sig` tag.
- **`v1.37.4`** has that tag and two referrers: the provenance, signed by `krel-staging`, and a verification summary, signed by `promoter-summaries`.

At `v3.1.7`, `cosign verify` reads the `.sig` tag only when no referrer is a bundle ([`verify.go`](https://github.com/sigstore/cosign/blob/v3.1.7/cmd/cosign/cli/verify/verify.go)). Neither bundle is signed by `krel-trust`, so nothing matched, and the legacy signature was never read. The same happens to any image with another signer's bundle next to a legacy signature.

Two commands passed for `v1.37.4`:

- The documented command with the deprecated `--new-bundle-format=false` added.
- The page's `cosign verify-attestation` for the provenance, with `--type slsaprovenance1` and the `krel-staging` identity.

## What `policy-controller` checks at admission

cosign verifies when someone runs it. To verify before a pod is created, the kubernetes.io task points to `policy-controller`, an admission webhook. Release `v0.15.1` links the cosign library at `v3.0.5` ([`go.mod`](https://github.com/sigstore/policy-controller/blob/v0.15.1/go.mod)). How `kube-apiserver` calls a webhook is in [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/), and the built-in `ImagePolicyWebhook` plugin is in [What Kubernetes ships itself](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself).

![What policy-controller decides for one pod. One: without the namespace label policy.sigstore.dev/include set to true, the pod is admitted unchecked. Two: the mutating webhook resolves each tag to a digest. Three: the validating webhook denies an image without one. Four: if no ClusterImagePolicy glob matches, no-match-policy applies: deny by default, or warn, or allow. Five: in each matching policy one authority has to pass, or the result is failed policy, a warning in mode warn. Six: the pod is admitted.](./images/cosign-admission-decision.svg)

*One pod at `policy-controller` `v0.15.1`. The outcomes on the right are denials unless the box says otherwise.*

For workloads the release has a mutating and a validating webhook, both named `policy.sigstore.dev`. Both select namespaces labeled `policy.sigstore.dev/include: "true"` ([`500-webhook-configuration.yaml`](https://github.com/sigstore/policy-controller/blob/v0.15.1/config/500-webhook-configuration.yaml)), so an unlabeled namespace is not checked. In a labeled one they see `Pod`, `ReplicaSet`, `Deployment`, `StatefulSet`, `DaemonSet`, `Job` and `CronJob` objects.

The mutating webhook resolves each tag to a digest and writes the image back fully qualified: `nginx` becomes `index.docker.io/library/nginx:latest` followed by `@sha256:` and the digest. The validating webhook rejects an image that is still a tag with `must be an image digest`.

What it requires of an image comes from `ClusterImagePolicy` objects. The one below was checked against the release's `v1beta1` schema only.

```yaml
apiVersion: policy.sigstore.dev/v1beta1
kind: ClusterImagePolicy
metadata:
  name: app-has-release-provenance
spec:
  images:
    - glob: "registry.example.com/app/**"
  authorities:
    - name: release-workflow
      keyless:
        url: https://fulcio.sigstore.dev
        identities:
          - issuer: https://token.actions.githubusercontent.com
            subjectRegExp: "^https://github.com/example/app/.github/workflows/.*$"
      ctlog:
        url: https://rekor.sigstore.dev
      signatureFormat: bundle
      attestations:
        - name: provenance
          predicateType: https://slsa.dev/provenance/v1
```

`images[].glob` becomes a regular expression anchored at both ends, in which `*` stops at a `/` and `**` does not ([`glob.go`](https://github.com/sigstore/policy-controller/blob/v0.15.1/pkg/apis/glob/glob.go)).

- **What it is compared with.** The registry, the repository and the digest, without the tag: `registry.example.com/app/web@sha256:...`.
- **How it has to end.** In a wildcard, or with the digest. A glob on a tag never matches.
- **What the one above matches.** Repositories below `registry.example.com/app/`, and not `registry.example.com/app` itself.
- **Docker Hub images.** The string for `nginx` begins `index.docker.io/library/nginx`. A bare `nginx*` does not match it, although the Sigstore documentation says a missing host is filled in.

An authority is exactly one of `key`, `keyless` or `static`. Authorities in one policy are alternatives. When several policies match an image, every one has to pass. `mode: warn` turns a policy's denial into a warning.

An authority with `attestations` verifies attestations of those predicate types in place of the image signature ([`validator.go`](https://github.com/sigstore/policy-controller/blob/v0.15.1/pkg/webhook/validator.go)). Requiring both therefore takes two policies.

Two defaults decide most rejections. The first is `no-match-policy`, which defaults to `deny` ([`store.go`](https://github.com/sigstore/policy-controller/blob/v0.15.1/pkg/config/store.go)). Labeling a namespace before policies cover all of its images, sidecars included, blocks the ones left out.

The setting belongs at the top level of `data` in the ConfigMap `config-policy-controller` (`webhook.configData` in the chart), with `deny`, `warn` or `allow`. As shipped, the ConfigMap's only key is `_example`. That text block contains `no-match-policy: warn`, and the webhook reads nothing inside it.

The second is `signatureFormat`, which defaults to `legacy`. An authority then reads only the legacy tags, and an image signed with cosign `v3.1.7` defaults has none. `signatureFormat: bundle` does not close the gap. The Sigstore documentation says "Currently only attestations, not plain signatures, are supported in the bundle format" ([policy-controller](https://docs.sigstore.dev/policy-controller/overview/)). For what cosign `v3.1.7` can write, that gives:

- **A signature at the legacy tag** is read by a `key` or `keyless` authority that sets neither `signatureFormat` nor `attestations`.
- **A keyless attestation in a bundle** is read by an authority like the one above.
- **A plain signature in a bundle** is not read. A keyless authority with `signatureFormat: bundle` and no `attestations` fails with the first string below. It comes from the library at `v3.0.5` ([`verify.go`](https://github.com/sigstore/cosign/blob/v3.0.5/pkg/cosign/verify.go)).
- **A bundle signed with a key** is not read. A `key` authority with `signatureFormat: bundle` fails with the second string, from `validator.go`.

```text
bundle support for image signatures is not yet implemented
when using the new bundle format, the authority must be keyless
```

Both strings arrive in the details of a `failed policy: <name>` denial.

A pipeline that signs with a key therefore needs the legacy tag. The policy gets an authority with `key` alone, which takes a `secretRef` to a Secret in `cosign-system`, inline `data` or `kms`. The signature comes from the flags of the legacy run above:

```bash
cosign sign --key cosign.key --new-bundle-format=false \
  --use-signing-config=false --tlog-upload=false <image>@<digest>
```

A `key` authority with no `ctlog` does not look for a log entry. Without `--tlog-upload=false`, cosign asks for consent to publish one.

## Deprecated flags at `v3.1.7`

The v3 defaults left a large share of the command line deprecated.

![Flags on eight cosign commands at v3.1.7, current and deprecated. sign: 34 and 17. verify: 32 and 18. attest: 34 and 13. verify-attestation: 33 and 15. sign-blob: 21 and 14. verify-blob: 19 and 16. attest-blob: 24 and 14. verify-blob-attestation: 22 and 16. Summed: 219 current and 123 deprecated.](./images/cosign-flags.svg)

*More than a third of the flags on the signing and verifying commands are deprecated.*

The deprecated ones include `--new-bundle-format`, `--use-signing-config`, `--tlog-upload`, `--rekor-url`, `--fulcio-url`, `--insecure-ignore-tlog` and `--offline`. Those used in this post still worked and printed a notice. `--output-signature` and `--output-certificate` are different: with the new bundle format, cosign warns that they "will be ignored" ([`common.go`](https://github.com/sigstore/cosign/blob/v3.1.7/cmd/cosign/cli/signcommon/common.go)).

For the counts, each flag name registered in the source was tried on each command of the `v3.1.7` binary.

## In production

`policy-controller` can be installed from the YAML the project builds from `config/` or from a Helm chart, and the two do not set the same values.

**How it is installed.** cosign is one binary from the GitHub release assets, or the image `ghcr.io/sigstore/cosign/cosign` ([README](https://github.com/sigstore/cosign/blob/v3.1.7/README.md)). The documentation installs `policy-controller` with the chart `sigstore/policy-controller` in the namespace `cosign-system` ([installation](https://docs.sigstore.dev/policy-controller/installation/)). The newest chart on 2026-12-28 was `policy-controller-0.10.8`. Its `appVersion` is `0.13.1`, two minor releases behind `v0.15.1`. The support table in the `v0.15.1` README ends at Kubernetes 1.29.

**Where the key is.** `--key` takes a file, `env://`, `k8s://<namespace>/<secret>`, `gitlab://`, a `pkcs11:` URI, or a KMS reference such as `awskms://`, `gcpkms://`, `azurekms://` or `hashivault://` ([`cosign sign`](https://github.com/sigstore/cosign/blob/v3.1.7/doc/cosign_sign.md), [`keys.go`](https://github.com/sigstore/cosign/blob/v3.1.7/pkg/signature/keys.go)). Keyless signing removes the key and makes the CI job depend on its identity provider, Fulcio and Rekor.

**What the registry has to do.** A bundle is a manifest of its own. A tool that copies only the image leaves it behind. `cosign copy` is deprecated at `v3.1.7`, and its notice names `oras copy -r`, which "will copy images and referring artifacts".

**What it costs.** With default settings every signature is a request to the TUF repository and an entry in the public Rekor. At admission a workload in a labeled namespace waits for the registry lookups. In the YAML and in the chart, `failurePolicy` is `Fail` and there is one replica. Creates and updates in those namespaces are refused while that pod does not answer.

The pod needs the network to start. It fetches TUF metadata from `--tuf-mirror`, by default the public Sigstore one. It panics when it cannot, unless `--disable-tuf` is set ([`main.go`](https://github.com/sigstore/policy-controller/blob/v0.15.1/cmd/webhook/main.go)). The YAML sets `timeoutSeconds: 25`; the chart sets none, which leaves the API server's default of 10. The chart requests `100m` of CPU and `128Mi` of memory, with limits of `200m` and `512Mi`.

**What it cannot do.** A signature says who signed a digest. It says nothing about what is inside, which is the subject of [Inside Trivy](/blog/inside-trivy/). `policy-controller` acts on create and update, so pods that already run are not checked again. What a running container does is left to [Inside Falco](/blog/inside-falco/). A verification with `--rekor-threshold=0` trusts the key alone and gives up the log.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# What is attached to an image, and in which layout
cosign tree <image>

# Opt a namespace in, and list the namespaces the webhooks check
kubectl label namespace <namespace> policy.sigstore.dev/include=true
kubectl get namespaces -l policy.sigstore.dev/include=true

# The webhook's log, Helm install
kubectl logs -n cosign-system deployment/policy-controller-webhook

# The webhook's log, release YAML
kubectl logs -n cosign-system deployment/webhook

# Settings, policies in use, one policy's conditions
kubectl get configmap -n cosign-system config-policy-controller -o yaml
kubectl get configmap -n cosign-system config-image-policies -o yaml
kubectl get clusterimagepolicy <name> -o yaml
```

- **`cosign verify` ends with `no signatures found`.**
  - Nothing is attached in any layout. The exit code was 10 (run), the one [`cosign_exit_codes.md`](https://github.com/sigstore/cosign/blob/v3.1.7/doc/cosign_exit_codes.md) gives for "no signature".
- **`cosign verify` ends with `no matching attestations`.**
  - With a bundle this is the wrong-key and wrong-identity error.
  - The exit code was 1 (run), not the 12 that page gives for "no matching signature". Only the legacy path of `verify.go` sets those codes, so a script that branches on 12 breaks with v3 defaults.
  - The image has referrers that are not its signature, as `kube-apiserver` v1.37.4 does (run). `cosign tree` lists them. `--new-bundle-format=false` reads the `.sig` tag.
- **`cosign verify-blob` ends with `none of the expected identities matched`** (run).
  - The line ends with the subject and issuer in the certificate. Compare them with `--certificate-identity` and `--certificate-oidc-issuer`.
- **Verification ends with `not enough verified log entries`, and `0 < 1`** (run).
  - The bundle has no Rekor entry. If it was signed with a signing config that names no log, verify with the key and `--rekor-threshold=0`.
- **Signing in CI ends with `user declined the prompt`** (run).
  - The signing config names the public Rekor, and nothing answered the consent prompt. `--yes` publishes the entry. A signing config without a log does not.
- **A workload is rejected with `must be an image digest`.**
  - The mutating webhook could not resolve the tag, which it logs at debug level only. Check the tag, and the webhook pod's access to the registry.
- **A workload is rejected with `no matching policies`.**
  - No glob matches the image. Compare each glob with the registry, the repository and `@sha256:`.
  - The policy is missing from the ConfigMap `config-image-policies`, which is what the webhook reads. The controller drops a policy whose Secret or KMS key it cannot read, and sets its condition `KeysInlined` to false.
- **A workload is rejected with `failed policy: <name>`.**
  - The details carry the image and the authority's error. `no signatures found` points at the layout: the image was signed with v3 defaults and the authority reads the `.sig` tag.
- **Every create in a labeled namespace ends with `failed calling webhook`.**
  - No webhook pod answers. Check the Deployment, and its log for `Failed to initialize TUF client`.

## Where each reader goes next

The next step depends on the reader's side of the signature.

- **Platform teams.** Write the policies and set `no-match-policy` before labeling a namespace. Admission does not check pods that already run, so read what watches them: [Inside Falco](/blog/inside-falco/#in-production).
- **CKS candidates.** Practice `cosign verify-blob` and `cosign verify` on a release with the kubernetes.io task open. Then read how Falco rules are written: [Inside Falco](/blog/inside-falco/#the-rule-language).
- **Application teams.** Sign by digest in the pipeline and ask which layout the cluster's policy reads. Then see what watches running pods: [Inside Falco](/blog/inside-falco/#from-a-syscall-to-an-alert).

The names in this post were checked against cosign `v3.1.7` and `v3.0.5`, `policy-controller` `v0.15.1`, the chart `policy-controller-0.10.8`, the OCI distribution specification v1.1.0, the Kubernetes v1.37 documentation, the CKS curriculum v1.37 and docs.sigstore.dev on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `v3.1.7` release binary was run in a Linux container: offline with a generated key pair against local files and a stub registry, and with the network to verify `kubectl` and two `kube-apiserver` images. Nothing was written to the public transparency log. If cosign behaves differently from what is described, I'd like to hear about it in the [Sigstore Slack](https://sigstore.slack.com) workspace.
