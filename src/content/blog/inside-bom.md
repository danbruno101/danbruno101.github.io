---
title: "Inside bom"
description: "How bom turns a directory, an image or a file into a software bill of materials: SPDX and CycloneDX, the sources and flags of bom generate, the SPDX document it writes, outline, query and validate, the SBOM of the Kubernetes release, and what to check when a document comes back thin."
pubDate: 2026-12-17
updatedDate: 2026-12-28
series: "Kubernetes security tools and the CKS"
seriesOrder: 13
---

An OpenSSL advisory arrives, and the first question is which images contain `libssl3`, and at which version. For the Kubernetes release itself, the answer is one command against a published file. The command below was run for this post on the software bill of materials (SBOM) of Kubernetes `v1.37.4`, fetched as shown in [The SBOM Kubernetes publishes](#the-sbom-kubernetes-publishes). The banner, the header and the file list are cut.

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

Four of the 24 images the document describes contain the package. All four are `kube-proxy`, and the s390x image carries an older version, `3.0.20` against `3.0.22`. Without the file, the answer takes 24 image pulls.

bom generates such a document and reads it back. It "was created as part of the project to create an SBOM for the Kubernetes project" ([README](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/README.md)).

The Certified Kubernetes Security Specialist (CKS) curriculum does not name bom. It says "SBOM", and bom's CLI reference is on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list). [The overview](/blog/kubernetes-security-tools-and-the-cks/) places bom at build time. This post follows one small module into an SPDX document and reads a large one back, for three readers:

- **Platform teams** who have to produce an SBOM for every artifact they build and answer questions from it.
- **CKS candidates** who have to generate a document and read one, with the CLI reference open.
- **Application teams** who are handed the SBOM of their image and want to know why a package is in it, or missing from it.

Everything below was read from bom `v0.8.0`, `carabiner-dev/unpack` `v0.3.2` (the scanner bom links), SPDX `v2.3` and CycloneDX `1.7.2`; the full list is at the end.

## Where the CKS puts it

The curriculum v1.37 puts SBOMs under Supply Chain Security, which is 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). The line reads "Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories)" and names no tool and no format. [Resources Allowed](https://docs.linuxfoundation.org/tc-docs/certification/certification-resources-allowed), the page behind the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list), lists "Bom documentation" as one URL, `kubernetes-sigs.github.io/bom/cli-reference/`.

That page is older than the tool, so the installed binary's `bom generate --help` is the reference. As published on 2026-12-28 it reads "Last modified July 2, 2022" and gives `tag-value` as the default of `--format`. bom `v0.8.0` writes JSON by default: its [migration guide](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/docs/content/en/Tutorials/migrating_to_pkg_bom.md) says "v0.7.1 defaulted to tag-value". The page has no `bom document dot`, no `outline --find` and no `validate --dir`. The tools that the [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) list as pre-installed do not include bom. Where it is installed, `bom version` prints its release.

## What an SBOM holds, and the two formats

bom's [tutorial](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/docs/content/en/Tutorials/creating_bill_of_materials.md) defines an SBOM as "a manifest that lists everything included in a software release". It holds components, each with a name, a version, checksums and a license, and the links between them. Two formats carry it.

- **SPDX** (Software Package Data Exchange) 2.2.1 is ISO/IEC 5962:2021, and 2.3 follows it ([conformance](https://github.com/spdx/spdx-spec/blob/v2.3/chapters/conformance.md)). A document holds packages, files and relationships. A [relationship](https://github.com/spdx/spdx-spec/blob/v2.3/chapters/relationships-between-SPDX-elements.md) is a typed link between two identifiers, such as `CONTAINS` or `DEPENDS_ON`.
- **CycloneDX** is an OWASP standard, published by Ecma International as ECMA-424 ([README](https://github.com/CycloneDX/specification/blob/1.7.2/README.md)). A BOM is [one object](https://github.com/CycloneDX/specification/blob/1.7.2/schema/bom-1.7.schema.json) in JSON, XML or Protocol Buffers, with nested components and a separate list of dependencies.

Both identify a package across tools by a package URL (purl) such as `pkg:golang/github.com/google/uuid@v1.6.0`: SPDX as an external reference of category `PACKAGE-MANAGER`, CycloneDX as the `purl` key.

bom `v0.8.0` writes SPDX only: 2.3 as JSON or tag-value, and 3.0.1 as JSON-LD, which its help calls experimental. The `bom document` subcommands also read CycloneDX.

## From sources to a document

At build time, `bom generate` takes five kinds of source and writes one document for all of them.

![Where bom sits, in four steps. Five kinds of source feed bom generate at build time: directory (-d), registry image (-i), image tarball (--image-archive), tar archive (--archive) and file (-f). bom generate calls the network unless --offline is set. It writes one SPDX document as json (the default), tag-value or spdx3-json. bom document, bom validate, cosign and Trivy read it.](./images/bom-where-it-sits.svg)

*`bom generate` between a build's outputs and the tools that read an SBOM.*

Since `v0.8.0` the scanning is done by [`unpack`](https://github.com/carabiner-dev/unpack/tree/v0.3.2), and bom assembles the result ([`generate.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/generate.go)). Each source becomes a top-level element:

- **A directory** (`-d`, or a path argument) becomes a package that contains the files of the tree, minus the ignored ones.
- **An image** (`-i`) is pulled from its registry and read as the next section describes. A multi-arch reference expands into one package per platform image.
- **An image archive** (`--image-archive`) is a tarball in the `docker save` format, read like an image without a registry.
- **An archive** (`--archive`) is a file named `.tar`, `.tar.gz` or `.tgz`, extracted and scanned like a directory ([`archives.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/archives.go)).
- **A file** (`-f`) becomes a file element with three checksums. A Go binary also lists its modules.

In a directory, bom also looks for a codebase and adds its dependencies. `unpack` registers [seven decomposers](https://github.com/carabiner-dev/unpack/blob/v0.3.2/dependencies/unpacker.go): `golang`, `npm`, `python`, `rust`, `ruby`, `php` and `maven`. A `go.mod`, a `pom.xml`, a `requirements.txt` or a lock file marks a codebase, and only one at the directory's root counts. Two cases leave dependencies out:

- A `package.json` with no lock file beside it adds a file and no dependency.
- npm `devDependencies`, Composer `require-dev` and Cargo `dev-dependencies` are skipped, and bom has no flag that includes them.

`--no-gomod` skips all dependencies. `--no-transient` keeps only those the codebase's own manifest lists. For a Go module at `go 1.17` or later it removes nothing, because `go.mod` lists the `// indirect` requirements too.

The ignore rules come from [`filesystem.go`](https://github.com/carabiner-dev/unpack/blob/v0.3.2/filesystem/filesystem.go):

- The `.gitignore` at the root of the scanned directory is honored, unless `--no-gitignore` is set.
- A nested `.gitignore` is not read.
- `.git/` is skipped only when the root `.gitignore` is read.
- `--ignore` adds patterns in the same syntax.

Three flags shape the document:

- **`--format`** selects the serialization. Without `-o` the document goes to standard output.
- **`--name`** defaults to `SBOM-SPDX-` and a new UUID.
- **`--namespace`** (`-n`) is the document's URI. SPDX requires it to be unique for each version of a document, not to resolve. The default is `https://spdx.org/spdxdocs/k8s-releng-bom-` and a new UUID.

The allowed CLI reference still documents `--license`, `--scan-images` and `--analyze-images`. bom hides them from `--help`, and they only print a warning ([`cmd/generate.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/cmd/bom/cmd/generate.go) calls them `retiredFlags`).

## What bom reads in an image

An image's SBOM misses a package when none of bom's six readers looks where it lives. `unpack` first applies the layers in order, whiteouts included. The result is the filesystem a container started from the image would see, and the readers walk it ([`system/unpacker.go`](https://github.com/carabiner-dev/unpack/blob/v0.3.2/system/unpacker.go), [`gobinaries.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/gobinaries.go)):

- **dpkg** reads `var/lib/dpkg/status`, or the `var/lib/dpkg/status.d` directory of distroless images.
- **apk** reads `lib/apk/db/installed` or `usr/lib/apk/db/installed`.
- **rpm** reads `rpmdb.sqlite`, `Packages.db` or `Packages`, under `var/lib/rpm/` or `usr/lib/sysimage/rpm/`.
- **Python** reads every `*.dist-info` directory.
- **Composer** reads every `installed.json` in a directory named `composer`.
- **Go** tries every regular file for build information. A Go binary becomes a package that `DEPENDS_ON` each module it was built from and on `stdlib` at the toolchain's version.

Nothing else is read: a `node_modules` tree, a jar or a C binary leaves no package of its own.

Each layer is recorded as a package with nothing below it ([`image/unpacker.go`](https://github.com/carabiner-dev/unpack/blob/v0.3.2/image/unpacker.go)). Packages hang off the image, so the document cannot say which build step added one.

## One module, one document

The input is a directory with four files: a `go.mod` for the module `example.com/hello` that requires `github.com/google/uuid`, its `go.sum`, a `main.go` and an Apache-2.0 `LICENSE`. The command runs in the directory above it:

```bash
bom generate --name hello \
  --namespace https://example.com/sbom/hello-1 \
  --output hello.spdx.json hello
```

`bom document outline` draws the result as a tree, here with the banner and the count lines cut:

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

The JSON behind the tree has four top-level lists: `documentDescribes`, `packages`, `files` and `relationships`.

![From four files to an SPDX document. go.mod produces the package example.com/hello, which DEPENDS_ON github.com/google/uuid v1.6.0 and stdlib 1.24. api.deps.dev supplies the licenseDeclared and vcs reference of uuid. The package CONTAINS the four files. SPDXRef-DOCUMENT DESCRIBES the package.](./images/bom-files-to-document.svg)

*Which input produced which element of `hello.spdx.json`.*

`packages` has three entries. Only `example.com/hello` has `filesAnalyzed: true`, because only its files were read. The dependency is known from `go.mod` alone. Its entry has a purl, an empty `checksums` list and these lines:

```json
"name": "github.com/google/uuid",
"versionInfo": "v1.6.0",
"filesAnalyzed": false,
"licenseDeclared": "BSD-3-Clause",
"downloadLocation": "https://proxy.golang.org/github.com/google/uuid/@v/v1.6.0.zip",
```

The dependencies come from files, not from a build. `unpack` reads the `require` lines of `go.mod`, `// indirect` ones included, and the modules in `go.sum`. When the `go` line says 1.17 or later, bom drops the modules that only `go.sum` lists ([`directories.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/directories.go)).

`stdlib@1.24` comes from the `go` line too. It is the language version the module declares, not the toolchain that compiles it. The toolchain's version appears only when bom reads a built binary. For a question about the Go standard library, use the SBOM of the binary or the image.

Three license fields answer different questions:

- **`licenseInfoInFiles`** is what the scanner found inside one file: `Apache-2.0` in `LICENSE`, `NONE` in the other three.
- **`licenseConcluded`** is what the document's creator concludes governs an element. bom takes it from the license file at the directory's root ([`license.go`](https://github.com/kubernetes-sigs/bom/blob/v0.8.0/internal/generate/license.go)). It applies to the package and to every file without a license of its own.
- **`licenseDeclared`** is what a package's authors declare. For a Go dependency bom gets it from `api.deps.dev`. The same run with `--offline` lost that license and the dependency's `vcs` external reference. bom printed nothing about either.

`bom validate` recomputes the SHA-1, SHA-256 and SHA-512 checksums of each file on disk and compares them with the `files` entries. Three runs show its limits:

- **A changed file.** With one line appended to `main.go`, it reported `Hash mismatch` and exited 0. Only `--exit-code` made it exit 1.
- **An added file.** `--dir` walks every regular file and reads no `.gitignore`. A file the document does not list is a `FAIL` row, `file path not found in document`. That includes files that `bom generate` ignored, and the SBOM itself when it is stored there.
- **A deleted file.** The walk starts from the disk. With `go.sum` removed, `--exit-code` still exited 0.

## The SBOM Kubernetes publishes

The Kubernetes documentation shows how to fetch and verify the SBOM of a release ([Verify Signed Kubernetes Artifacts](https://v1-37.docs.kubernetes.io/docs/tasks/administer-cluster/verify-signed-artifacts/)). Adapted from that page for one release:

```bash
VERSION=v1.37.4
FILE="kubernetes-$VERSION-release.spdx"
curl -Ls "https://sbom.k8s.io/$VERSION/release" -o "$FILE"
echo "$(curl -Ls "https://sbom.k8s.io/$VERSION/release.sha256") $FILE" \
  | sha256sum --check
```

The page also verifies the file with `cosign verify-blob`: [Inside cosign](/blog/inside-cosign/). The copy fetched here is SPDX 2.3 in tag-value, 1,289,120 bytes, and its SHA-256 matched.

![Two stacked bars for the Kubernetes v1.37.4 release SBOM. Its 916 packages: 376 Debian packages, 280 image layers, 236 Go modules and 24 container images. Its 4,016 relationships: 2,900 DEPENDS_ON, 868 CONTAINS, 124 DESCRIBES and 124 GENERATED_FROM.](./images/bom-kubernetes-release-sbom.svg)

*Counted for this post from the file at `sbom.k8s.io/v1.37.4/release`.*

The document describes 24 images (six components for four architectures) and 100 files (the release binaries and tarballs). Each of the 124 is `GENERATED_FROM` a package of the source SBOM at `sbom.k8s.io/v1.37.4/source`.

`bom document` reads a document of this size three ways:

- **Which image holds it: `outline`.** `--depth 1` stops at the described elements. `--find NAME` draws only the branches that lead to `NAME`.
  - The name is compared exactly. `--find libssl` and `--find openssl` both drew `DESCRIBES 0 Packages` and exited 0.
- **Whether it is there, and at which version: `query`.** It filters with `depth:N`, `name:<regex>` and `purl:<pattern>`, and prints the `--fields` asked for.
  - The regular expression is not anchored: `name:libssl` returned the four `libssl3` packages.
  - `purl:pkg:oci/*` returned the 24 images.
  - Matches come without their parents. The `name` and `purl` filters stop at the first match on each branch.
- **What the whole graph looks like: `dot`.** It writes Graphviz DOT.

Neither `--find` nor `name:` finds `libssl3` from `openssl`. The purl does, because a Debian package's purl carries its source package as the qualifier `upstream`. This query returned the same four packages:

```bash
bom document query kubernetes-v1.37.4-release.spdx \
  'purl:pkg:deb/debian/*?upstream=openssl' --fields name,version
```

`unpack` takes the qualifier from the dpkg `Source` field, and the query compares it exactly. It misses two kinds of package:

- **The field has a version.** `libbz2-1.0` in the same file has `upstream=bzip2%401.0.8-5` (`%40` is `@`), which `upstream=bzip2` does not match.
- **There is no `Source` field.** The purl has no `upstream`.

For both, search for the binary package by name, such as `name:libbz2`.

`trivy sbom FILE` scans the same file for vulnerabilities ([Inside Trivy](/blog/inside-trivy/)). Trivy's [documentation](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/target/sbom.md) warns that an SBOM from another tool "may result in inaccurate detection", so a scan of the image itself is the check.

## In production

An SBOM is useful when it describes the artifact that shipped, so the pipeline that builds the artifact generates it.

**Install.** The release has one binary per platform, such as `bom-amd64-linux`, and a `checksums.txt`.

**The configuration that matters.**

- **Source.** Generate from the image that was pushed, by digest, or from the image archive before the push. A document made from the source directory describes the source, not the image.
- **Format.** Pass `--format` explicitly.
- **Identity.** Set `--name` and a `--namespace` that is unique for each build.
- **Network.** `--offline` removes the calls to `proxy.golang.org` and `api.deps.dev`, and the data they supply.
  - Python, Rust, Maven and Ruby codebases call `pypi.org`, `crates.io`, `repo1.maven.org` and `rubygems.org`.
  - No run downloads a license list: the scanner's corpus is embedded, and `--license-list-version` only labels the document.
- **Time.** `SOURCE_DATE_EPOCH` sets the creation time. With the variable, `--name` and `--namespace` all set, two runs wrote byte-identical JSON files.
- **Several artifacts.** `-c` takes a YAML file that lists them under `artifacts`, each with a `source` and a `type`: `directory`, `image`, `docker-archive`, `archive` or `file`.
- **Afterwards.** Sign the document and attach it to the image as an attestation: [Inside cosign](/blog/inside-cosign/).

**What it costs.** Time, bandwidth and temporary disk for an image. A scan of `registry.k8s.io/pause:3.10` took 26.5 seconds. The tag is a multi-arch index, and bom pulled all seven platform images.

**What it cannot do.** bom lists. It does not say whether a package is vulnerable or allowed. It writes no CycloneDX and signs nothing. It lists only what its readers recognize: five of the seven platform images in that `pause` scan have one layer and no package. In the Kubernetes `v1.37.4` tree, the Linux [`pause` image](https://github.com/kubernetes/kubernetes/tree/v1.37.4/build/pause) is one C binary on an empty base, so none of the six readers finds anything.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# The installed release and its flags
bom version
bom generate --help

# What a document describes, one level deep
bom document outline --depth 1 sbom.spdx.json

# Whether files on disk still match the document.
# Keep the SBOM outside the directory, or it fails as an unlisted file.
bom validate --exit-code ../sbom.spdx.json --dir .
```

- **bom prints its help and asks for `at least one image or file` (run).**
  - A bare argument counts only when it is an existing directory. A file or an image reference needs its flag.
- **`filesystem has no files to scan` (run).**
  - The directory is empty, or every file matches an ignore pattern.
- **`cannot scan image references offline` (run).**
  - `--offline` was combined with `-i`. Use `--image-archive` with a saved image.
- **The image fetch fails with the registry's status (run, as `404 Not Found`).**
  - For a private image it is the registry's authorization error.
  - bom has no credentials flag. It reads the Docker configuration file. Without one, it reads the file named by `REGISTRY_AUTH_FILE`, or else Podman's `containers/auth.json`.
  - A broken credential helper degrades to anonymous access.
- **Dependencies have no license.**
  - The run was offline, or `api.deps.dev` was unreachable or returned no license. The lookup skips a module on any error.
- **A codebase is described as a plain directory.**
  - `go.mod` or the lock file is missing or not at the root of the scanned directory.
  - `--no-gomod` was set.
  - The archive wraps its content in one top-level directory (run: such a tarball of the four-file module gave no `DEPENDS_ON`).
  - An ignore pattern matches a parent of the scanned path, an `unpack` bug that bom's source notes (run: `--ignore 'build/'` hid the `go.mod` of `build/hello`). Scan `.` from inside the directory instead.
- **An image lists layers and no packages.**
  - None of the six readers found its file. The paths are in [What bom reads in an image](#what-bom-reads-in-an-image).
- **The document is huge.**
  - A multi-arch reference was scanned. Name one platform's manifest by digest.
  - A git checkout has no `.gitignore` at its root, or `--no-gitignore` was set (run: after `git init` in the four-file module, 29 of the 33 files were under `.git/`).
  - The directory holds build output. Add `--ignore` patterns.
- **The next tool cannot parse the document.**
  - The file is JSON and the tool expected tag-value, or the reverse. The default changed in `v0.8.0`.
  - Look at the first line: `{` or `SPDXVersion: SPDX-2.3`.

## Where each reader goes next

The next step depends on what the document is for.

- **Platform teams.** Generate from the pushed digest in the build pipeline. Then sign and attach the document: [Inside cosign](/blog/inside-cosign/).
- **CKS candidates.** Practice `bom generate` on a directory and an image archive with `--format` set, then `outline --find` and `query` on the Kubernetes release SBOM. The next curriculum line is about signing: [Inside cosign](/blog/inside-cosign/#where-the-cks-puts-it).
- **Application teams.** Find the package in the image's SBOM with `bom document outline --find`. For known vulnerabilities in that version, read [Inside Trivy](/blog/inside-trivy/).

The names in this post were checked against bom `v0.8.0`, `carabiner-dev/unpack` `v0.3.2`, the SPDX specification `v2.3`, the CycloneDX specification `1.7.2`, the Trivy `v0.77.0` documentation, Kubernetes `v1.37.4`, the Kubernetes v1.37 documentation, the Resources Allowed page and `kubernetes-sigs.github.io/bom/cli-reference/` as published on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The bom `v0.8.0` release binary, with its checksum verified, was run in a Linux container. It generated documents from a four-file Go module, a git checkout and tarballs of it, two npm directories and `registry.k8s.io/pause:3.10`. It also read the Kubernetes `v1.37.4` release SBOM. If bom behaves differently from what is described, I'd like to hear about it in `#release-management` on Kubernetes Slack.
