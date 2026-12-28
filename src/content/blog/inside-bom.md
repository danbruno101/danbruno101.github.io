---
title: "Inside bom"
description: "How bom turns a directory, an image or a file into a software bill of materials: SPDX and CycloneDX, the sources and flags of bom generate, the SPDX document it writes, outline, query and validate, the SBOM of the Kubernetes release, and what to check when a document comes back thin."
pubDate: 2026-12-28T07:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 13
---

An OpenSSL advisory arrives, and the first question is which images contain `libssl3`, and at which version. For the Kubernetes release itself, the answer is one command against a published file. Run for this post on the software bill of materials (SBOM) of Kubernetes `v1.37.4`, with the banner, the header and the file list cut:

```text
$ bom document outline kubernetes-v1.37.4-release.spdx --find libssl3
...
  ├ registry.k8s.io/kube-proxy-arm64:v1.37.4@v1.37.4
  │  └ CONTAINS PACKAGE libssl3@3.0.22-1~deb12u2
  │ 
  ├ registry.k8s.io/kube-proxy-ppc64le:v1.37.4@v1.37.4
  │  └ CONTAINS PACKAGE libssl3@3.0.22-1~deb12u2
  │ 
  ├ registry.k8s.io/kube-proxy-s390x:v1.37.4@v1.37.4
  │  └ CONTAINS PACKAGE libssl3@3.0.20-1~deb12u2
  │ 
  ├ registry.k8s.io/kube-proxy-amd64:v1.37.4@v1.37.4
  │  └ CONTAINS PACKAGE libssl3@3.0.22-1~deb12u2
...
```

Four of the 24 images the document describes contain the package. All four are `kube-proxy`, and the s390x image carries an older build than the other three. Without the file, the same answer takes 24 image pulls.

`bom` was written to produce that file: its [README](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/README.md) says it "was created as part of the project to create an SBOM for the Kubernetes project". It generates an SPDX document from directories, container images, archives and files, and it draws, queries and checks existing documents.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name `bom`. It says "SBOM", and bom's CLI reference is on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list). [The overview](/blog/kubernetes-security-tools-and-the-cks/) places bom at build time, among the sixteen tools of this series. This post follows one small module into an SPDX document and reads a large one back, for three readers:

- **Platform teams** who have to produce an SBOM for every artifact they build and answer questions from it.
- **CKS candidates** who have to generate a document and read one, with the CLI reference open.
- **Application teams** who are handed the SBOM of their image and want to know why a package is in it, or missing from it.

Everything below was read from bom `v0.8.0`, `carabiner-dev/unpack` `v0.3.2` (the scanner bom links), SPDX `v2.3` and CycloneDX `1.7.2`; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 puts SBOMs under Supply Chain Security, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories)". It names no tool and no format. [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed) lists "Bom documentation" as one URL, `kubernetes-sigs.github.io/bom/cli-reference/`. That page is older than the tool. As published on 2026-12-28 it reads "Last modified July 2, 2022", gives `tag-value` as the default of `--format` and has no entry for `bom document dot`. bom `v0.8.0` writes JSON by default: its [migration guide](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/docs/content/en/Tutorials/migrating_to_pkg_bom.md) says "v0.7.1 defaulted to tag-value". The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) name no bom release, so `bom version` and `bom generate --help` are the reference for whichever binary is installed.

## What an SBOM holds, and the two formats

bom's [tutorial](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/docs/content/en/Tutorials/creating_bill_of_materials.md) defines an SBOM as "a manifest that lists everything included in a software release". In practice that is components with a name, a version, checksums, a license and an identifier, and the links between them. Two formats carry it.

- **SPDX** (Software Package Data Exchange) is "a standard data format for communicating the component and metadata information associated with software packages" ([scope](https://github.com/spdx/spdx-spec/blob/v2.3/chapters/scope.md)). Version 2.3 follows ISO/IEC 5962:2021, which is SPDX 2.2.1 ([conformance](https://github.com/spdx/spdx-spec/blob/v2.3/chapters/conformance.md)).
  - A document holds creation information, packages, files, snippets and relationships. The [relationship table](https://github.com/spdx/spdx-spec/blob/v2.3/chapters/relationships-between-SPDX-elements.md) of 2.3 has 45 types, counted for this post.
  - The conformance chapter lists tag-value, JSON, YAML, RDF and `.xls` as serializations.
- **CycloneDX** is an OWASP standard, published by Ecma International as ECMA-424 ([README](https://github.com/CycloneDX/specification/blob/1.7.2/README.md)).
  - A BOM is one object. Its [1.7 schema](https://github.com/CycloneDX/specification/blob/1.7.2/schema/bom-1.7.schema.json) requires `bomFormat` and `specVersion`, and has `components`, `services`, `dependencies` and `vulnerabilities` among its keys.
  - A component requires a `type` and a `name`, can nest other `components`, and has `purl`, `hashes` and `licenses`. Each `dependencies` entry is a `ref` with a `dependsOn` list.
  - The serializations are JSON, XML and Protocol Buffers.

SPDX says how two elements relate with a typed relationship between their identifiers. CycloneDX nests components and keeps dependencies in a separate list. Both identify a package across tools by a package URL (purl) such as `pkg:golang/github.com/google/uuid@v1.6.0`: SPDX as an external reference of category `PACKAGE-MANAGER`, CycloneDX as the `purl` key.

bom `v0.8.0` writes SPDX only: 2.3 as JSON or tag-value, and 3.0.1 as JSON-LD, which its help calls experimental. `bom generate` rejects any other `--format` with `unknown format provided`. The `bom document` subcommands read more than `generate` writes: their help says "SPDX documents in JSON or tag-value and CycloneDX documents are supported".

## From sources to a document

`bom generate` runs at build time, on what a build produces. It takes five kinds of source in one invocation and writes one document for all of them.

![Where bom sits, in four steps. One, the sources and their flags: a directory (-d or a bare path), an image in a registry (-i), an image tarball (--image-archive), a tar or tar.gz archive (--archive) and a single file (-f). Two, bom generate at build time. It finds a codebase at the directory root, reads the dpkg, apk and rpm databases of an image, reads the build info of Go binaries, and gives every file of a directory three checksums and a license scan. Unless --offline is set it calls the registry, proxy.golang.org and api.deps.dev. Three, the document, by --format: json (SPDX 2.3 JSON, the default), tag-value or spdx3-json (SPDX 3.0.1, experimental). Four, the readers: bom document and bom validate, cosign and Trivy. bom lists and does not judge.](./images/bom-where-it-sits.svg)

*`bom generate` between a build's outputs and the tools that read an SBOM.*

Since `v0.8.0` the scanning is done by [`unpack`](https://github.com/carabiner-dev/unpack/tree/v0.3.2), and bom assembles the result ([`generate.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/generate.go)). Each source becomes a top-level element:

- **A directory** (`-d`, or a path argument) becomes a package that contains every file of the tree.
  - `.gitignore` files are honoured unless `--no-gitignore` is set, and `--ignore` adds patterns in the same syntax.
  - A codebase at the directory's root adds its dependencies. `unpack` registers [seven decomposers](https://github.com/carabiner-dev/unpack/blob/v0.3.2/dependencies/unpacker.go): `golang`, `npm`, `python`, `rust`, `ruby`, `php` and `maven`. Codebases in subdirectories are ignored.
  - `--no-gomod` skips the dependencies. `--no-transient` keeps only those the codebase declares itself.
- **An image** (`-i`) is pulled from its registry. Operating system packages and Go binaries are read from the squashed filesystem, and each layer is recorded with its digest ([`images.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/images.go)). A multi-arch reference expands into one package per platform image.
- **An image archive** (`--image-archive`) is a tarball in the `docker save` format, scanned like an image without a registry.
- **An archive** (`--archive`) is a tar file, compressed or not, extracted and scanned like a directory.
- **A file** (`-f`) becomes a file element with three checksums. A Go binary also lists the modules it was built from.

Four more flags shape the document:

- **`--format`** selects the serialization. `-o` names the output file, and without it the document goes to standard output.
- **`--name`** is the document's name. Left out, it is `SBOM-SPDX-` and a UUID.
- **`-n`, `--namespace`** is the document's URI. SPDX requires it to be unique for each version of a document, not to resolve. Left out, bom appends a UUID to `https://spdx.org/spdxdocs/k8s-releng-bom-`.
- **`--offline`** forbids network access. Dependency data comes from local files only, and an image reference is refused.

`--license`, `--scan-images` and `--analyze-images`, which the allowed CLI reference still documents, are accepted and do nothing ([`cmd/generate.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/cmd/bom/cmd/generate.go) calls them `retiredFlags`).

## One module, one document

The input is a directory with four files: a `go.mod` for the module `example.com/hello` that requires `github.com/google/uuid`, its `go.sum`, a `main.go` and an Apache-2.0 `LICENSE`. Run for this post, in the directory above it:

```bash
bom generate --name hello \
  --namespace https://example.com/sbom/hello-1 \
  --output hello.spdx.json hello
```

`bom document outline` draws the result as a tree. Also run for this post, with the banner and the count lines cut:

```text
$ bom document outline hello.spdx.json
...
  ├ example.com/hello
...
  │  ├ CONTAINS FILE LICENSE (LICENSE)
  │  ├ CONTAINS FILE go.mod (go.mod)
  │  ├ CONTAINS FILE go.sum (go.sum)
  │  ├ CONTAINS FILE main.go (main.go)
  │  ├ DEPENDS_ON PACKAGE github.com/google/uuid@v1.6.0
  │  └ DEPENDS_ON PACKAGE stdlib@1.24
...
```

The JSON behind the tree has four top-level lists.

![From four files to an SPDX document: what bom reads on the left, what it writes to hello.spdx.json on the right. SPDXRef-DOCUMENT carries the name, the namespace and the creator Tool: bom-v0.8.0, and DESCRIBES one package. go.mod produces the package example.com/hello, with a purl, filesAnalyzed true, licenseConcluded Apache-2.0 and a packageVerificationCode. That package DEPENDS_ON github.com/google/uuid v1.6.0 and on stdlib 1.24. The licenseDeclared BSD-3-Clause and the vcs reference of uuid come from api.deps.dev and are not asked for with --offline. The package CONTAINS four files, taken from the tree minus .gitignore and --ignore matches. Each has three checksums, fileTypes, licenseInfoInFiles and licenseConcluded. The license scanner classifies LICENSE as Apache-2.0 with no download.](./images/bom-files-to-document.svg)

*Which input produced which element of `hello.spdx.json`.*

- **`documentDescribes`** names the elements the document is about. The tag-value form writes the same fact as a `DESCRIBES` relationship.
- **`packages`** has three entries. Only `example.com/hello` has `filesAnalyzed: true`, because only its files were read. `github.com/google/uuid` is known from `go.mod` alone: it has a purl, a `downloadLocation` on `proxy.golang.org` and no checksum. `stdlib` takes its version from the `go` line of `go.mod`.
- **`files`** has four entries, each with SHA1, SHA256 and SHA512.
- **`relationships`** has six: four `CONTAINS` and two `DEPENDS_ON`.

Three license fields answer different questions:

- **`licenseInfoInFiles`** is what the scanner found inside one file. `LICENSE` has `Apache-2.0`. The other three have `NONE`.
- **`licenseConcluded`** is what the document's creator concludes governs an element. bom takes it from the license file at the directory's root ([`license.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/license.go)). It applies it to the package and to every file without a license of its own.
- **`licenseDeclared`** is what a package's authors declare. For a Go dependency bom gets it from `api.deps.dev`.

The same run with `--offline` lost two things: the dependency's `licenseDeclared` and its `vcs` external reference. bom printed nothing about either.

`packageVerificationCode` is SPDX's checksum of a package: a SHA1 over the sorted SHA1 values of its files. `bom validate` checks file by file. Run for this post on a copy of the directory with one line appended to `main.go`, it reported `Hash mismatch` for that file and `OK` for the other three. With `--exit-code` it exited 1.

## The SBOM Kubernetes publishes

Kubernetes publishes an SBOM of its release, and kubernetes.io documents how to fetch and verify it ([Verify Signed Kubernetes Artifacts](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/verify-signed-artifacts/)). Adapted from that page for one release:

```bash
VERSION=v1.37.4
curl -Ls "https://sbom.k8s.io/$VERSION/release" -o "$VERSION.spdx"
echo "$(curl -Ls "https://sbom.k8s.io/$VERSION/release.sha256") $VERSION.spdx" \
  | sha256sum --check
```

The page verifies the same file with `cosign verify-blob`, which belongs to [Inside cosign](/blog/inside-cosign/). The file fetched for this post is SPDX 2.3 in tag-value, 1,289,120 bytes, and its SHA256 matched.

![Two stacked bars for the Kubernetes v1.37.4 release SBOM. The first is its 916 packages: 376 Debian packages (purl type deb), 280 image layers named by digest, 236 Go modules (purl type golang) and 24 container images (purl type oci). The second is its 4,016 relationships: 2,900 DEPENDS_ON, 868 CONTAINS, 124 DESCRIBES and 124 GENERATED_FROM. A note counts 100 files, the release binaries and tarballs.](./images/bom-kubernetes-release-sbom.svg)

*Counted for this post from the file at `sbom.k8s.io/v1.37.4/release`.*

The document describes 24 images and 100 files, the release binaries and tarballs. Each of the 124 has a `GENERATED_FROM` relationship to one package in a second document, the source SBOM at `sbom.k8s.io/v1.37.4/source`, named in an `ExternalDocumentRef`.

`bom document` reads a document of this size three ways:

- **`outline`** draws the tree. `--depth 1` stops at the described elements, and `--find NAME` draws only the branches that lead to `NAME`.
- **`query`** filters elements with `depth:N`, `name:<regex>` and `purl:<pattern>`, and prints the `--fields` asked for. `purl:pkg:oci/*` returned the 24 images. The `name` and `purl` filters stop at the first match on each branch.
- **`dot`** writes the graph in Graphviz DOT, each element once.

A vulnerability scanner can take the same file as its input: [Inside Trivy](/blog/inside-trivy/).

## In production

An SBOM is useful when it describes the artifact that shipped, so it is generated in the pipeline that builds the artifact.

**Install.** The release has one binary per platform, such as `bom-amd64-linux`, and a `checksums.txt`. The README gives `go install sigs.k8s.io/bom/cmd/bom@latest`.

**The configuration that matters.**

- **Source.** Generate from the image that was pushed, by digest, or from the image archive before the push. A document made from the source directory describes the source, not the image.
- **Format.** Pass `--format` explicitly. The default changed in `v0.8.0`.
- **Identity.** Set `--name` and a `--namespace` that is unique for each build.
- **Network.** `--offline` removes the calls to `proxy.golang.org` and `api.deps.dev`, and the data they supply. No run downloads a license list: the scanner's corpus is embedded, and `--license-list-version` only labels the document.
- **Time.** `SOURCE_DATE_EPOCH` sets the creation time. Run for this post twice with the variable set, bom wrote two byte-identical JSON files.
- **Several artifacts.** `-c` takes a YAML file with a list of `artifacts`, each with a `type` (`directory`, `image`, `docker-archive`, `archive` or `file`) and a `source`.
- **Afterwards.** Sign the document and attach it to the image as an attestation: [Inside cosign](/blog/inside-cosign/).

**What it costs.** Time and bandwidth for an image. Run for this post, a scan of `registry.k8s.io/pause:3.10` took 26.5 seconds in the drafting container. The tag is a multi-arch index, and bom pulled all seven platform images to write a 32,889-byte document.

**What it cannot do.** bom lists. It does not say whether a package is vulnerable or allowed. It lists only what its analyzers recognize. In that `pause` document, five of the seven platform images have one layer and no package. In the Kubernetes `v1.37.4` tree, the Linux [`pause`](https://github.com/kubernetes/kubernetes/tree/v1.37.4/build/pause) image is one C binary on a `scratch` base: no package database lists it and it has no Go build information. The CLI writes no CycloneDX, and it does not sign what it writes.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post. Messages marked "run" came from the `v0.8.0` binary in a container.

```bash
# Which release this binary is, and which flags it really has
bom version
bom generate --help

# The top level of a document: what it describes
bom document outline --depth 1 sbom.spdx.json

# Whether files on disk still match the document
bom validate --exit-code sbom.spdx.json --dir .
```

- **The next tool cannot parse the document.**
  - The file is JSON and the tool expected tag-value, or the reverse. `v0.7.1` wrote tag-value by default and `v0.8.0` writes JSON.
  - Look at the first line: `{` or `SPDXVersion: SPDX-2.3`.
- **`filesystem has no files to scan` (run).**
  - The directory is empty. bom exits 1 and writes no document.
- **`cannot scan image references offline` (run).**
  - `--offline` was combined with `-i`. Use `--image-archive` with a saved image.
- **The image fetch fails with the registry's status (run, as `404 Not Found` for a repository that does not exist).**
  - For a private image it is the registry's authorization error. Credentials come from the default keychain of `go-containerregistry`, "docker config et al." in `unpack`'s words. A broken credential helper degrades to anonymous access.
- **Dependencies have no license.**
  - The run was offline, or `api.deps.dev` was unreachable: the lookup skips a module on any error.
- **A Go module is described as a plain directory.**
  - `go.mod` is not at the root of the directory that was scanned, or `--no-gomod` was set.
- **An image lists layers and no packages.**
  - It has no dpkg, apk or rpm database and no Go binary.
- **The document is huge.**
  - A multi-arch reference was scanned, or a directory with build output. Name one platform image by digest, or add `--ignore` patterns.

## Where each reader goes next

The next step depends on what the document is for.

- **Platform teams.** Generate from the pushed digest in the build pipeline. Then sign the document and attach it: [Inside cosign](/blog/inside-cosign/#in-production).
- **CKS candidates.** Practise `bom generate` on a directory and an image archive with `--format` set, then `outline --find` and `query` on the Kubernetes release SBOM. The curriculum's next line is about signing: [Inside cosign](/blog/inside-cosign/).
- **Application teams.** Find the package in the image's SBOM with `bom document outline --find`. To learn whether that version has a known vulnerability, read [Inside Trivy](/blog/inside-trivy/).

The names in this post were checked against bom `v0.8.0`, `carabiner-dev/unpack` `v0.3.2`, the SPDX specification `v2.3`, the CycloneDX specification `1.7.2`, Kubernetes `v1.37.4`, the Kubernetes v1.37 documentation, the Resources Allowed page and `kubernetes-sigs.github.io/bom/cli-reference/` as published on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `bom` `v0.8.0` release binary, with its checksum verified, was run in a Linux container: it generated documents from a four-file Go module and from `registry.k8s.io/pause:3.10`, drew, queried and validated them, produced the messages marked "run" and read the Kubernetes `v1.37.4` release SBOM. A script and `grep` counted that file as text. If bom behaves differently from what is described, I'd like to hear about it in `#release-management` on Kubernetes Slack.
