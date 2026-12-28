---
title: "Inside cosign"
description: "How cosign v3 signs an image digest and stores the result as an OCI referrer, key-pair and keyless signing, attestations, verifying Kubernetes release artifacts, and what the Sigstore policy-controller checks at admission."
pubDate: 2026-12-28T06:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 14
---

A Deployment names `registry.example.com/app:1.4.2`. Anyone with push access to that repository can move the tag, and a node that pulls the image gets whatever the tag points at that day. A digest fixes the content and still says nothing about who built it. The Sigstore `policy-controller` states the first half in a code comment: "Require digests, otherwise the validation is meaningless since the tag can move" ([`validator.go`](https://github.com/sigstore/policy-controller/blob/v0.15.1/pkg/webhook/validator.go)).

cosign covers the second half. It signs the digest of an image or a file, with a key or with a short-lived certificate bound to an identity. For an image it stores the result in the registry, next to the image. cosign is a command-line program; the check at admission is a separate project, `policy-controller`.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name cosign. [The overview](/blog/kubernetes-security-tools-and-the-cks/) lists it as implied by the curriculum line "Secure your supply chain (permitted registries, sign and validate artifacts, etc.)". This post follows one signature from the signer to the registry to the admission webhook, for three readers:

- **Platform teams** who decide what an admission policy trusts and what happens to an image that no policy matches.
- **CKS candidates** who need to verify a binary or an image with `cosign` and read a `ClusterImagePolicy`.
- **Application teams** whose pipeline signs the image, and whose pods are rejected when the signature is not where the cluster looks.

Everything below was read from cosign `v3.1.7`, `policy-controller` `v0.15.1`, the Kubernetes v1.37 documentation and the Sigstore documentation, and the `v3.1.7` binary was run for this post; the full list is at the end.

## Where the CKS puts it

The [curriculum](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) puts signing in Supply Chain Security, which is 20% of the exam, in the line "Secure your supply chain (permitted registries, sign and validate artifacts, etc.)". Cluster Setup has a second line, "Verify platform binaries before deploying". Neither names cosign, Sigstore or `policy-controller`. The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no Sigstore entry. What it does cover is the kubernetes.io task [Verify Signed Kubernetes Artifacts](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/verify-signed-artifacts/), which uses `cosign` and names `policy-controller`. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) list `kubectl`, `yq`, `curl`, `wget` and `man` as pre-installed, and `cosign` is not in that list. The kubernetes.io task asks for "`cosign` v2.5.0 or later". v3 changed the defaults, so the release on a host decides which commands below behave as shown.

## What cosign signs, and where the signature goes

`cosign sign` takes an image reference and signs its digest. A tag is accepted with a warning: "The ability to refer to images by tag will be removed in a future release". The [command's documentation](https://github.com/sigstore/cosign/blob/v3.1.7/doc/cosign_sign.md) says to sign "by its digest (@sha256:...) rather than by tag (:latest) so that you actually sign what you think you're signing".

![Where cosign sits. cosign sign, in a CI job or on a workstation, pushes a bundle to the OCI registry that holds the image; the bundle's subject is the image's digest. cosign verify pulls the digest and the bundle. Above both are the Sigstore services: Fulcio (certificate for an identity), Rekor (transparency log), a timestamp authority and a TUF repository with the trusted root and the service URLs. In the cluster, kube-apiserver sends pods and workloads from labelled namespaces to policy-controller, which reads ClusterImagePolicy objects, resolves tags and reads signatures from the registry. cosign does not run in the cluster.](./images/cosign-where-it-sits.svg)

*cosign runs where images are built and checked. In the cluster, `policy-controller` does the checking.*

What gets stored changed in v3. [v3.0.0](https://github.com/sigstore/cosign/blob/v3.1.7/CHANGELOG.md) made the Sigstore bundle format the default ("Default to using the new protobuf format") and stores an image signature "as an OCI Image 1.1 referring artifact". The commands below were run for this post against a stub OCI registry written for it, on the loopback interface with no other network. `$R` is `localhost:5000/v2/app` and `$IMG` is the image by digest. `$B` is the one layer of the manifest that signing added. The next section explains `signing-config.json`. In every output block of this post, long lines are folded at 88 columns and `...` marks a cut.

```text
$ cosign sign --key cosign.key --signing-config signing-config.json \
  --allow-http-registry $IMG
Signing artifact...
Pushing signature to: localhost:5000/app

$ curl -s $R/tags/list; echo
{"name": "app", "tags": ["v1"]}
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
```

Signing adds no tag. The registry's referrers API returns one new manifest whose `subject` is the image's digest. Its layer is a Sigstore bundle: a DSSE envelope with the signature, a hint for the public key, and the payload above, an in-toto statement with an empty predicate. A v3 signature is an attestation that claims nothing beyond the digest, and `cosign verify` with the wrong key fails with `no matching attestations`.

The older layout is still reachable through three deprecated flags. In the same run, `--new-bundle-format=false`, `--use-signing-config=false` and `--tlog-upload=false` together wrote the tag `sha256-<digest>.sig`, with the signature in the layer annotation `dev.cosignproject.cosign/signature`. `policy-controller` reads that tag by default. A registry without the referrers API gets the bundle under a third name: against the stub started without that API, cosign wrote an image index at the tag `sha256-<digest>`, and `cosign verify` found the bundle through it.

## Signing a file with a key, offline

`sign-blob` and `verify-blob` do the same for a file and write the bundle to a local file. A key pair comes from `cosign generate-key-pair`, which takes the password from `COSIGN_PASSWORD` and writes `cosign.key` (encrypted) and `cosign.pub`.

At `v3.1.7` a key alone does not make signing offline. Run for this post with the network available, `sign-blob --key cosign.key` without `--signing-config` fetched a signing config over TUF from `tuf-repo-cdn.sigstore.dev`. It then asked for consent, because the entry is "stored in public transparency logs and cannot be removed later". With no answer it ended with `user declined the prompt` and wrote no bundle. A signature stays off the public log when the signing config names no service, and `cosign signing-config create` with no service flag writes one. Run for this post in a network namespace with no interface up:

```text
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

The bundle carries no key. `hint` is the SHA-256 of the public key in DER form and `digest` is the SHA-256 of the file; both were recomputed with `openssl` in the same run. Verification stays offline only with `--rekor-threshold=0`, which replaces the deprecated `--insecure-ignore-tlog`. Without it, the same command tried to fetch the trusted root over TUF and failed in the namespace. With the network it failed with `not enough verified log entries` and the count `0 < 1`: the default expects one log entry and this bundle has none. A copy of the file with one added line failed with `invalid signature` and exit status 1.

## Keyless signing

With no `--key`, cosign signs with a key pair that exists for one signature.

![Keyless signing in seven steps between cosign, an identity provider, Fulcio, Rekor and the registry. cosign creates a key pair in memory and gets an identity token. It sends the token, the public key and a proof of possession to Fulcio, which returns a ten-minute certificate with the identity in the subject alternative name and the issuer in an extension. cosign signs and discards the private key. The signature, certificate and digest go to Rekor, and a log entry comes back. cosign pushes a bundle with all three to the registry. A verifier later checks the certificate against the trusted root, its identity and issuer against two flags, the log entry and the signature.](./images/cosign-keyless-sequence.svg)

*Keyless signing replaces a stored key with an identity and a log entry.*

The Sigstore documentation gives the steps ([overview](https://docs.sigstore.dev/about/overview/), [signing](https://docs.sigstore.dev/cosign/signing/overview/), [security model](https://docs.sigstore.dev/about/security/)). cosign creates the key pair in memory, gets an OpenID Connect identity token and sends the token, the public key and a proof of possession to Fulcio. Fulcio checks the token and "signs X.509 certificates valid for 10 minutes" ([Fulcio](https://docs.sigstore.dev/certificate_authority/overview/)). cosign signs, the signature and certificate are recorded in the Rekor transparency log, and "the private key is discarded after a single signing". A verifier relies on the identity in the certificate and on the log entry, which shows the signature was made while the certificate was valid.

The token comes from an interactive OpenID Connect flow, from `SIGSTORE_ID_TOKEN`, or from a provider named with `--oidc-provider`, such as `github-actions` or `spiffe`.

Keyless signing was not run for this post, because it writes an identity to the public log. The certificate below ships next to `kubectl` v1.37.4; `openssl x509 -noout -text` printed it in a run for this post.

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

The subject is empty. The identity is the subject alternative name, and the token's issuer is in a Fulcio extension. `--certificate-identity` and `--certificate-oidc-issuer`, or their `-regexp` forms, are compared with those two values. Fulcio describes itself as "built to make short-lived certificates available to anyone", so a valid certificate alone proves little, and `v3.1.7` refuses to verify without an expected identity:

```text
...
Error: --certificate-identity or --certificate-identity-regexp is required for verificat
ion in keyless mode
```

## Verifying what Kubernetes ships

Kubernetes signs its release binaries and images keyless. The kubernetes.io task documents this command for a binary:

```bash
cosign verify-blob "$BINARY" \
  --signature "$BINARY".sig \
  --certificate "$BINARY".cert \
  --certificate-identity krel-staging@k8s-releng-prod.iam.gserviceaccount.com \
  --certificate-oidc-issuer https://accounts.google.com
```

Run for this post on `kubectl` v1.37.4 for `linux/amd64`, downloaded from `dl.k8s.io` with its `.sig` and `.cert` files, it printed:

```text
Flag --signature has been deprecated, please use --bundle to provide a signature
Flag --certificate has been deprecated, please use --bundle with --trusted-root to provi
de the public certificate
Verified OK
```

Both flags still work at `v3.1.7`, and both are deprecated. With a different `--certificate-identity` the command exits 1, and the error names the subject and issuer found in the certificate.

For an image the same page documents `cosign verify` with a second release identity:

```bash
cosign verify registry.k8s.io/kube-apiserver-amd64:v1.37.4 \
  --certificate-identity krel-trust@k8s-releng-prod.iam.gserviceaccount.com \
  --certificate-oidc-issuer https://accounts.google.com
```

Run for this post on 2026-12-28, that command passed for `v1.37.0` and failed for `v1.37.4`:

```text
Error: no matching attestations: failed to verify certificate identity: no matching Cert
ificateIdentity found, last error: expected SAN value "krel-trust@k8s-releng-prod.iam.gs
erviceaccount.com", got "promoter-summaries@k8s-releng-prod.iam.gserviceaccount.com"
...
```

`cosign tree` on the two tags shows the difference. `v1.37.0` has only the `sha256-<digest>.sig` tag. `v1.37.4` has that tag and two referrers, a SLSA provenance and a verification summary, each signed by another release identity. At `v3.1.7`, `cosign verify` looks for bundles among the referrers first and reads the `.sig` tag only when it finds none ([`verify.go`](https://github.com/sigstore/cosign/blob/v3.1.7/cmd/cosign/cli/verify/verify.go)). It checked the two attestations against the signing identity and stopped. With the deprecated `--new-bundle-format=false` added, the documented command passed for `v1.37.4`. The page's `cosign verify-attestation` command for the provenance, run as printed there, ended with `true`.

## Attestations

An attestation is a signed statement about an artifact. `cosign attest` and `attest-blob` take a predicate file and a `--type`, put both in an in-toto statement whose `subject` is the digest, and sign the statement in the same bundle format. Run for this post with a two-field JSON file as the predicate and the default type, `custom`:

```text
$ jq -r .dsseEnvelope.payload release-notes.att.sigstore.json | base64 -d | jq .
{
  "_type": "https://in-toto.io/Statement/v0.1",
  "subject": [
    {
      "name": "release-notes.txt",
      "digest": {
        "sha256": "a8b9a9c26097101de904bc4b9442a94a4298ccf2502427d7a957683f7265f21b"
      }
    }
  ],
  "predicateType": "https://cosign.sigstore.dev/attestation/v1",
  "predicate": {
    "Data": "{\"approved\": true, \"reviewer\": \"release-team\"}\n",
    "Timestamp": "2026-12-28T19:07:23Z"
  }
}
```

`--type` accepts ten names or a URI ([`predicate.go`](https://github.com/sigstore/cosign/blob/v3.1.7/cmd/cosign/cli/options/predicate.go)). The same run signed one statement per name and printed the `predicateType` of each:

```text
custom            https://cosign.sigstore.dev/attestation/v1
slsaprovenance    https://slsa.dev/provenance/v0.2
slsaprovenance02  https://slsa.dev/provenance/v0.2
slsaprovenance1   https://slsa.dev/provenance/v1
link              https://in-toto.io/Link/v1
spdx              https://spdx.dev/Document
spdxjson          https://spdx.dev/Document
cyclonedx         https://cyclonedx.org/bom
vuln              https://cosign.sigstore.dev/attestation/vuln/v1
openvex           https://openvex.dev/ns
```

`verify-attestation` and `verify-blob-attestation` check the signature as `verify` does, then filter by `--type`. The image from the first section had a signature and one `custom` attestation by then, and `--type slsaprovenance1` failed with `none of the attestations matched` and the two types found. A passing check proves who signed the statement; `--policy` takes CUE or Rego files to judge its content. An SBOM is one of these predicate types: `spdxjson` or `cyclonedx`, with the document that [Inside bom](/blog/inside-bom/) produces.

## What `policy-controller` checks at admission

cosign verifies when someone runs it. To verify before a pod is created, the kubernetes.io task points to the Sigstore `policy-controller`, an admission webhook that links the cosign library, `v3.0.5` at `v0.15.1` ([`go.mod`](https://github.com/sigstore/policy-controller/blob/v0.15.1/go.mod)). How `kube-apiserver` calls a webhook is in [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/), and the built-in `ImagePolicyWebhook` plug-in is in [What Kubernetes ships itself](/blog/kubernetes-security-tools-and-the-cks/#what-kubernetes-ships-itself).

![What policy-controller decides for one pod, in six steps. One: without the namespace label policy.sigstore.dev/include set to true, the webhook is not called and the pod is admitted unchecked. Two: the mutating webhook resolves each tag to a digest. Three: the validating webhook denies an image that is not a digest, with must be an image digest. Four: if no ClusterImagePolicy glob matches the image, no-match-policy applies: deny by default, or warn, or allow. Five: in each matching policy one authority has to pass, or the result is failed policy, a warning when the policy's mode is warn. Six: every matching policy passed and the pod is admitted.](./images/cosign-admission-decision.svg)

*One pod at `policy-controller` `v0.15.1`. The outcomes on the right are denials unless the box says otherwise.*

The release has a mutating and a validating webhook, both named `policy.sigstore.dev`. Both select namespaces labelled `policy.sigstore.dev/include: "true"` ([`500-webhook-configuration.yaml`](https://github.com/sigstore/policy-controller/blob/v0.15.1/config/500-webhook-configuration.yaml)), so an unlabelled namespace is not checked. In a labelled one they see `Pod`, `ReplicaSet`, `Deployment`, `StatefulSet`, `DaemonSet`, `Job` and `CronJob` objects.

The mutating webhook resolves each tag to a digest and writes the image back as `name:tag@sha256:...`. The [README](https://github.com/sigstore/policy-controller/blob/v0.15.1/README.md) gives the reason: it "resolves the image tags to ensure the image being ran is not different from when it was admitted". The validating webhook rejects an image that is still a tag with `must be an image digest`.

What it requires of an image comes from `ClusterImagePolicy` objects. The one below was checked for this post against the `v1beta1` schema of the CRD in the release, for structure only.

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

`images[].glob` selects images: `*` stops at a `/` and `**` does not. An authority is a `key`, a `keyless` identity or a `static` pass or fail, and `attestations` adds predicate types that have to be present, each with an optional CUE or Rego `policy` ([API reference](https://github.com/sigstore/policy-controller/blob/v0.15.1/docs/api-types/index.md)). Authorities in one policy are alternatives. When several policies match an image, every one of them has to pass. `mode: warn` turns a policy's denial into a warning.

Two defaults decide most rejections. The first is `no-match-policy` in the ConfigMap `config-policy-controller`: it defaults to `deny` ([`store.go`](https://github.com/sigstore/policy-controller/blob/v0.15.1/pkg/config/store.go)), so labelling a namespace before policies cover all of its images, sidecars included, blocks the ones left out.

The second is `signatureFormat`, which defaults to `legacy`. An authority without `attestations` then reads the `sha256-<digest>.sig` tag, and an image signed with cosign `v3.1.7` defaults has no such tag. `signatureFormat: bundle` does not close the gap for a plain signature. The Sigstore documentation says "Currently only attestations, not plain signatures, are supported in the bundle format" ([policy-controller](https://docs.sigstore.dev/policy-controller/overview/)). Two error strings agree, the first in the library at `v3.0.5` ([`verify.go`](https://github.com/sigstore/cosign/blob/v3.0.5/pkg/cosign/verify.go)) and the second in `validator.go`:

```text
bundle support for image signatures is not yet implemented
when using the new bundle format, the authority must be keyless
```

The policy above asks for the combination those three sources allow: a keyless attestation in bundle format. This reading comes from the two source trees, not from a cluster.

## Deprecated flags at `v3.1.7`

The v3 defaults left a large share of the command line deprecated.

![Current and deprecated flags on eight cosign commands at v3.1.7, as stacked bars. sign: 34 current and 17 deprecated. verify: 32 and 18. attest: 34 and 13. verify-attestation: 33 and 15. sign-blob: 21 and 14. verify-blob: 19 and 16. attest-blob: 24 and 14. verify-blob-attestation: 22 and 16. All eight: 219 current and 123 deprecated.](./images/cosign-flags.svg)

*More than a third of the flags on the signing and verifying commands are deprecated.*

Counted for this post from the `v3.1.7` binary, the eight signing and verifying commands carry 219 current flags and 123 deprecated ones. Deprecated flags still work and print a notice. They include `--new-bundle-format`, `--use-signing-config`, `--tlog-upload`, `--rekor-url`, `--fulcio-url`, `--insecure-ignore-tlog` and `--offline`, along with the `--signature` and `--certificate` flags of `verify-blob`.

The `CHANGELOG.md` in the `v3.1.7` tree ends at `v3.0.5`, so for the 3.1 releases the help text is the record.

## In production

**How it is installed.** cosign is one binary from the GitHub release assets, or the image `ghcr.io/sigstore/cosign/cosign` in a pipeline ([README](https://github.com/sigstore/cosign/blob/v3.1.7/README.md)). `policy-controller` is installed with the Helm chart `sigstore/policy-controller` into the namespace `cosign-system` ([installation](https://docs.sigstore.dev/policy-controller/installation/)). On 2026-12-28 the newest chart tag in `sigstore/helm-charts` was `policy-controller-0.10.8`, with `appVersion: 0.13.1`. The chart's default image is therefore two minor releases behind `v0.15.1`. The support table in the `v0.15.1` README ends at Kubernetes 1.29.

**Where the key is.** `--key` takes a file, `env://`, `k8s://<namespace>/<secret>`, a `pkcs11:` URI, or a KMS reference: `awskms://`, `gcpkms://`, `azurekms://` or `hashivault://` ([`keys.go`](https://github.com/sigstore/cosign/blob/v3.1.7/pkg/signature/keys.go)). Keyless signing removes the key and makes the CI job depend on its identity provider, Fulcio and Rekor. In a `ClusterImagePolicy`, `key` takes a `secretRef`, inline `data` or `kms`.

**What the registry has to do.** A bundle is a manifest of its own, found through the OCI 1.1 referrers API or through the fallback tag shown earlier. A tool that copies only the image leaves the bundle behind. For a registry that does not accept OCI media types, the README names `COSIGN_DOCKER_MEDIA_TYPES=1`.

**What it costs.** With default settings every signature is a request to the TUF repository and an entry in the public Rekor, and a keyless one adds the identity provider and Fulcio. At admission, both webhooks have `failurePolicy: Fail` and `timeoutSeconds: 25`. A pod in a labelled namespace waits for the registry lookups, and is refused while the webhook is down. The Deployment requests `40m` of CPU and `40Mi` of memory, with limits ten times higher ([`webhook.yaml`](https://github.com/sigstore/policy-controller/blob/v0.15.1/config/webhook.yaml)).

**What it cannot do.** A signature says who signed a digest. It says nothing about what is inside. An image with a critical vulnerability verifies like any other; [Inside Trivy](/blog/inside-trivy/) covers that check. `policy-controller` acts on create and update in labelled namespaces, so pods that already run are not checked again. At `v0.15.1` it does not verify a plain signature stored in the v3 layout. A verification with `--rekor-threshold=0` trusts the key alone and gives up the log.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# What is attached to an image, and in which layout
cosign tree <image>

# Identity and issuer in the certificate of a keyless signature on a file
base64 -d <file>.cert | openssl x509 -noout -text

# policy-controller, with the names from the release's config/ directory
kubectl logs -n cosign-system deployment/webhook
kubectl get clusterimagepolicy
kubectl get configmap -n cosign-system config-policy-controller -o yaml

# Namespaces the webhooks check
kubectl get namespaces -l policy.sigstore.dev/include=true
```

- **`cosign verify` ends with `no signatures found`.**
  - Nothing is attached in either layout. The run for this post exited 10, the code [`cosign_exit_codes.md`](https://github.com/sigstore/cosign/blob/v3.1.7/doc/cosign_exit_codes.md) gives for "no signature".
- **`cosign verify` ends with `no matching attestations`.**
  - In the bundle layout this is the wrong-key and wrong-identity error. The run for this post exited 1, not the 12 that page gives for "no matching signature"; its codes "may be subject to change".
  - The image has referrers that are not its signature, as `kube-apiserver` v1.37.4 does. `--new-bundle-format=false` reads the `.sig` tag.
- **`none of the expected identities matched` what was in the certificate.**
  - The line continues with the subjects and the issuer in the certificate. Compare them with the two flags.
- **`not enough verified log entries`, with the count `0 < 1`.**
  - The bundle has no Rekor entry, because it was signed with a signing config that names no log. Verify with the key and `--rekor-threshold=0`.
- **Signing in CI ends with `user declined the prompt`.**
  - The public Rekor is in use and the job has no terminal. `--yes` skips the prompt and publishes the entry. A signing config without a log keeps it private.
- **A pod is rejected with `no matching policies`.**
  - No `ClusterImagePolicy` glob matches the image and `no-match-policy` is `deny`. Docker Hub images match as `index.docker.io/...`.
- **A pod is rejected with `failed policy: <name>`.**
  - The details carry the image and the authority's error. `no signatures found` under a signature authority points at the layout: the image was signed in the bundle format and the authority reads the `.sig` tag.
  - `must be an image digest` means the mutating webhook could not resolve the tag. It logs that failure at debug level only.
- **Every pod in a labelled namespace is refused.**
  - The webhook is unreachable and `failurePolicy` is `Fail`. Check the Deployment in `cosign-system`.

## Where each reader goes next

The next step depends on which side of the signature the reader is on.

- **Platform teams.** Write the policies and set `no-match-policy` before labelling a namespace, then read how the API server treats a webhook that does not answer: [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).
- **CKS candidates.** Practise `cosign verify-blob` and `cosign verify` on a release with the kubernetes.io task open, and learn to read the identity in the error. Then produce the SBOM that an attestation can carry: [Inside bom](/blog/inside-bom/).
- **Application teams.** Sign by digest in the pipeline and find out which layout the cluster's policy reads. Then scan what was signed: [Inside Trivy](/blog/inside-trivy/).

The names in this post were checked against cosign `v3.1.7` and `v3.0.5`, `policy-controller` `v0.15.1`, the Kubernetes v1.37 documentation, the CKS curriculum v1.37 and docs.sigstore.dev on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `cosign` `v3.1.7` release binary was run in a Linux container: offline with a generated key pair against local files and a stub registry, and with the network to verify `kubectl` and two `kube-apiserver` images of Kubernetes v1.37. Nothing was written to the public transparency log. Corrections are welcome in the Sigstore Slack workspace, which the cosign README links.
