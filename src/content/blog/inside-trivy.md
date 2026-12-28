---
title: "Inside Trivy"
description: "How Trivy turns a container image into a list of CVEs: where it finds the image, the package files it reads, the vulnerability database, how a package becomes a finding, the filters and the exit code, Trivy Operator in a cluster, and what to check when a scan says nothing."
pubDate: 2026-12-28T08:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 12
---

A CI job scans `alpine:3.15` with Trivy. The report says `0`, the exit code is 0 and the job is green. Two lines above the report say why that zero means less than it looks. Run for this post, with the log wrapped by `fold`:

```text
2026-12-28T19:02:01Z WARN This OS version is no longer supported by the distribution 
family="alpine" version="3.15.11"
2026-12-28T19:02:01Z WARN The vulnerability detection may be insufficient because 
security updates are not provided
...
┌──────────────────────────────┬────────┬─────────────────┐
│            Target            │  Type  │ Vulnerabilities │
├──────────────────────────────┼────────┼─────────────────┤
│ alpine:3.15 (alpine 3.15.11) │ alpine │        0        │
└──────────────────────────────┴────────┴─────────────────┘
...
exit code: 0
```

Alpine `3.15` reached its end of life on 2023-11-01, by the table compiled into Trivy ([`alpine.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/detector/ospkg/alpine/alpine.go)). Trivy compared the fourteen packages of the image with the fixes recorded for the `3.15` branch and found every one installed. Its own warning gives the limit: "security updates are not provided", so a CVE found since has no fix to compare with.

Trivy is a command-line scanner from Aqua Security. For a container image it lists the installed packages and looks each one up in a vulnerability database that it downloads. It runs nothing from the image, and it blocks nothing.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name Trivy, and the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for it. Trivy is covered by the O'Reilly CKS study guide: in the book, not in the curriculum. [The overview](/blog/kubernetes-security-tools-and-the-cks/#where-each-tool-acts) places it at build time. Of the sixteen tools in this series it is the only one that scans an image for vulnerabilities. This post follows one image from its layers to an exit code, for three readers:

- **Platform teams** who run Trivy in pipelines and Trivy Operator in clusters, and have to host the database, set the gate and pay for the scan Jobs.
- **CKS candidates** who want to know what the curriculum still asks about images now that the scanning line is gone, and how to read a scan result.
- **Application teams** whose build fails on a finding and who need to know whether a rebuild, another base image or an exception removes it.

Everything below was read from Trivy `v0.77.0`, the `trivy-db` commit that release pins and Trivy Operator `v0.37.0`; the full list is at the end.

## Where the CKS puts it

Image scanning belongs to the domain Supply Chain Security, which is 20% of the exam. The v1.29 curriculum had a line for it: "Scan images for known vulnerabilities". The v1.37 curriculum has none ([What changed since v1.29](/blog/kubernetes-security-tools-and-the-cks/#what-changed-since-v129)). Its closest line reads "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)", and the two tools it names read manifests, not images. The same domain asks to "Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories)", and the package list of an image is the first half of a scan. The allowed docs list has eight entries and none is Trivy's documentation. The [candidate instructions](https://docs.linuxfoundation.org/tc-docs/certification/important-instructions-cks) name no Trivy release. On `kubernetes.io`, the [security checklist](https://v1-37.docs.kubernetes.io/docs/concepts/security/security-checklist/) asks that "Container images are regularly scanned during creation and in deployment" and names no scanner.

## Where Trivy runs

Trivy is one process with two inputs: the image and a vulnerability database. It has no daemon and keeps no state beyond a cache directory, so it runs wherever its binary runs. In a pipeline that is a CI job after the image build. In a cluster, [Trivy Operator](https://github.com/aquasecurity/trivy-operator/tree/v0.37.0), a separate project, starts the same binary in Jobs and stores each result as a custom resource.

![Where Trivy sits. On a laptop or in a CI job, trivy image takes an image from a local daemon or from the registry and writes a report and an exit code, which is 0 unless --exit-code is set. In a cluster, the trivy-operator Deployment in the namespace trivy-system watches workloads. It creates a scan Job that runs trivy image once per container of the workload, reads the Job's log and writes one VulnerabilityReport per container into the workload's namespace. Both download the vulnerability database, an OCI artifact, from mirror.gcr.io/aquasec/trivy-db:2 and then ghcr.io/aquasecurity/trivy-db:2. In Standalone mode every scan Job downloads it. Neither is in the API server's admission chain: a pod with a vulnerable image is still admitted.](./images/trivy-where-it-sits.svg)

*The same binary in a pipeline and in a cluster, and the one artifact both depend on.*

Neither one sits in the admission path. The operator's chart and code at `v0.37.0` contain no `ValidatingWebhookConfiguration`, so a pod whose image has a critical finding is admitted like any other. Rejecting it takes an admission webhook that reads the result, the mechanism of [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).

`trivy image` runs two scanners unless told otherwise: "By default, vulnerability and secret scanning are enabled" ([container image](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/target/container_image.md)). Every run in this post passes `--scanners vuln`. Trivy also checks Kubernetes manifests and Dockerfiles for misconfigurations (`trivy config`), which this series covers with [Kubesec](/blog/inside-kubesec/), [KubeLinter](/blog/inside-kubelinter/) and [Hadolint](/blog/inside-hadolint/).

## One image scan, in order

A scan has six steps. The first three never open the database.

![One image scan in six steps. One: find the image in docker, containerd, podman or the remote registry; the first source that has it wins. Two: analyze each layer that is not in the scan cache, keyed by the layer's diff ID: OS release file, package database, installed language packages. Three: apply the layers in order; whiteouts delete files and each package keeps the layer that added it. Four: detect, comparing the installed version with the fixed version in the advisory. Five: fill in status, severity, its source and references. Steps four and five read trivy.db, opened read-only, which holds advisories per distribution release and per language ecosystem and details per CVE. Six: filter by severity, status, ignore file, Rego policy and VEX, write the report and set the exit code.](./images/trivy-scan-path.svg)

*Steps 1 to 3 read the image. Steps 4 and 5 read `trivy.db`.*

**Find the image.** `--image-src` defaults to `docker,containerd,podman,remote`, and the first source that returns the image wins ([`image.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/image/image.go)). On a machine with a Docker daemon, a tag pulled last month is what gets scanned, not what the registry serves today. `--image-src remote` skips the local sources. When no source has the image, the error lists every attempt. Run for this post on a machine with no daemon:

```text
...
container image: unable to find the specified image "alpine:0.0.404" in ["docker" 
"containerd" "podman" "remote"]: 4 errors occurred:
...
 * containerd error: containerd socket not found: /run/containerd/containerd.sock
...
 * remote error: GET https://index.docker.io/v2/library/alpine/manifests/0.0.404: 
MANIFEST_UNKNOWN: manifest unknown; unknown tag=0.0.404
```

**Analyze the layers.** Trivy reads the image configuration for the diff IDs of the layers, then walks the tar of each layer that is not in its scan cache ([`artifact/image/image.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/artifact/image/image.go)). Analyzers pick files by path. `etc/os-release` and `etc/alpine-release` name the distribution. `lib/apk/db/installed`, `var/lib/dpkg/status` and `var/lib/rpm/rpmdb.sqlite` list the packages. The result for a layer is stored under a key derived from its diff ID, the analyzer versions and the scan options, so a second image on the same base costs only its own layers.

**Apply the layers.** `ApplyLayers` merges the per-layer results in order, applies whiteouts and records for each package the layer it came from ([`docker.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/applier/docker.go)). That is the `Layer` field of a finding in the JSON report.

Software that no package manager recorded does not exist for the OS scan. A binary added with `COPY` or compiled during the build has no entry in `var/lib/dpkg/status`. A language analyzer may still recognise it.

## Which files count as packages

For language packages, an image scan and a filesystem scan read different files. `trivy image` disables the 21 lock-file analyzers listed in `TypeLockfiles` ([`run.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/commands/artifact/run.go), [`const.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/analyzer/const.go)) and reads what is installed: `.dist-info/METADATA` for Python, `package.json` for Node.js, JAR files, Go binaries. The documentation gives the rule: for "a post-build artifact, like a container image, Trivy will analyze installed package metadata". A filesystem scan (`trivy fs`) reads the lock files.

![Bar chart of the file kinds Trivy v0.77.0 reads per language, for an image scan and for a filesystem scan, counted from the coverage table in its documentation. Ruby 1 and 1. Python 2 and 5. PHP 1 and 1. Node.js 1 and 4. .NET 4 and 4. Java 1 and 3. Go 1 and 1. Rust 2 and 1. C/C++ 0 and 1. Elixir 0 and 1. Dart 0 and 1. Swift 0 and 2. Julia 1 and 1. In total 14 file kinds for an image scan and 26 for a filesystem scan, out of 34.](./images/trivy-files-by-target.svg)

*Counted from the [coverage table](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/coverage/language/index.md) at `v0.77.0`: 14 of 34 file kinds for an image, 26 for a filesystem.*

C/C++, Elixir, Dart and Swift have no file kind for an image, so a dependency in those languages is invisible in an image scan. A `package-lock.json` copied into the image is not read either. For a JAR whose `pom.properties` and `MANIFEST.MF` do not identify it, Trivy looks the file up in a second database, `trivy-java-db`, which it downloads when it meets a JAR.

## From a package to a finding

Detection is a lookup by distribution. [`detect.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/detector/ospkg/detect.go) maps 22 OS families to a detector, and a detector reads only its own distribution's advisories. The [documentation](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/scanner/vulnerability.md) states the trade: "Trivy prioritizes precision in vulnerability detection, aiming to minimize false positives while potentially accepting some false negatives".

The Debian detector looks up each package's source name under the major release ([`debian.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/detector/ospkg/debian/debian.go)). An advisory with a fixed version is a finding when the installed version is lower. An advisory with no fixed version is a finding without any comparison. The Alpine detector meets only the first case: a comment in `alpine.go` says the database has no Alpine advisories for unfixed vulnerabilities. A CVE count therefore compares the record-keeping of two distributions as much as their packages.

`debian:12.0-slim`, the initial release of Debian 12, has 88 packages and 404 findings against the database of 2026-12-28. One of them, run for this post and selected with `jq`:

```json
{
  "VulnerabilityID": "CVE-2023-45853",
  "PkgName": "zlib1g",
  "InstalledVersion": "1:1.2.13.dfsg-1",
  "FixedVersion": null,
  "Status": "will_not_fix",
  "Severity": "CRITICAL",
  "SeveritySource": "nvd",
  "VendorSeverity": {
...
    "nvd": 4,
...
    "redhat": 2,
    "ubuntu": 2
  },
  "DataSource": "debian",
  "PURL": "pkg:deb/debian/zlib1g@1.2.13.dfsg-1?arch=amd64&distro=debian-12.0&epoch=1"
}
```

`Status` is Debian's: `will_not_fix`, with no `FixedVersion`. `Severity` is not Debian's. Trivy takes the severity that the advisory's own source gives the package, then NVD's, then another vendor's ([`vulnerability.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/vulnerability/vulnerability.go)). Here NVD's 4, `CRITICAL`, wins, while Red Hat and Ubuntu rate the same CVE 2, `MEDIUM`. `SeveritySource` names the winner and `--vuln-severity-source` changes the order. Of the 404 findings, 78 carry Debian's severity and 79 NVD's. Another 232 carry some other vendor's, with an empty `SeveritySource` and one WARN line for the whole scan. The last 15 have no rating and are `UNKNOWN`.

By status the 404 are 191 `fixed`, 142 `affected`, 57 `fix_deferred` and 14 `will_not_fix`. The 191 go away with a rebuild on the current base. The rest do not: `debian:12-slim`, at 12.15 on the same day, has 213 findings and `--ignore-unfixed` leaves 0 of them.

## The database

Every lookup above is local. The database is one file, `trivy.db`, which Trivy downloads as an OCI artifact and opens read-only ([`db.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/db/db.go)). `trivy version`, run for this post after the first download:

```text
Version: 0.77.0
Vulnerability DB:
  Version: 2
  UpdatedAt: 2026-12-28 13:15:19.495463687 +0000 UTC
  NextUpdate: 2026-12-29 13:15:19.495463244 +0000 UTC
  DownloadedAt: 2026-12-28 18:49:44.318118911 +0000 UTC
```

That download was one layer of 156,646,290 bytes, which unpacked to a `trivy.db` of 1,992,769,536 bytes. Trivy tries `mirror.gcr.io/aquasec/trivy-db:2` first and `ghcr.io/aquasecurity/trivy-db:2` second. The tag is the schema version.

The publisher and the client run on different clocks. The `trivy-db` repository builds the database on the cron `0 */6 * * *` ([`cron.yml`](https://github.com/aquasecurity/trivy-db/blob/47cac51ea952e511f4ab46a871206dc1f9ce430f/.github/workflows/cron.yml)) with `--update-interval 24h` ([`Makefile`](https://github.com/aquasecurity/trivy-db/blob/47cac51ea952e511f4ab46a871206dc1f9ce430f/Makefile)), which sets `NextUpdate` 24 hours after the build. A client downloads again only once `NextUpdate` has passed, and not within an hour of its last download. "Every six hours" describes the registry. A cache directory that persists keeps one build for up to a day.

`--skip-db-update` removes the check. Trivy validates the schema version and scans with the file it has, however old. With an empty cache it refuses. Run for this post:

```text
2026-12-28T19:02:20Z ERROR [vulndb] The first run cannot skip downloading DB
2026-12-28T19:02:20Z FATAL Fatal error run error: init error: DB error: database error: 
--skip-db-update cannot be specified on the first run
```

A result belongs to an image and a database build together. The same digest scanned a day later can have more findings.

## Filters and the exit code

Filters decide which findings are left, and only what is left reaches the exit code. The order is fixed in [`filter.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/result/filter.go), whatever the order of the flags.

![Bar chart of the findings left on debian:12.0-slim after each filter stage, in the order Trivy applies them, with the database of 2026-12-28. No filter: 404. Stage 1, severity, with --severity HIGH,CRITICAL: 72. Stage 2, status, with --ignore-unfixed: 60. Stage 3, an ignore file with one CVE: 58. Stage 4, a Rego policy with --ignore-policy, was not used in this run. Stage 5, VEX, with one OpenVEX statement: 57. With --exit-code 1 and 57 findings left the run exits 1. With none left it exits 0.](./images/trivy-filter-stages.svg)

*Five runs on one image, each adding one filter.*

`--severity HIGH,CRITICAL` leaves 72 of 404. `--ignore-unfixed` "is a shorthand of `--ignore-status affected,will_not_fix,fix_deferred,end_of_life`" ([filtering](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/configuration/filtering.md)) and leaves 60. An ignore file with the one line `CVE-2023-4911 exp:2027-01-31` drops that CVE from two packages until the date. One OpenVEX statement then marks `CVE-2023-47038` as `not_affected` for `pkg:deb/debian/perl-base`. The documentation marks the Rego policy and VEX as experimental.

`--show-suppressed` keeps in the report what the ignore file and VEX removed. Run for this post with every filter and `--exit-code 1`:

```bash
trivy image --scanners vuln --quiet --format json --severity HIGH,CRITICAL \
  --ignore-unfixed --ignorefile trivyignore --vex vex.json --show-suppressed \
  --exit-code 1 debian:12.0-slim > suppressed.json; echo "exit code: $?"
jq -r -f suppressed.jq suppressed.json
```

The output, exit code first:

```text
exit code: 1
CVE-2023-4911 libc-bin: ignored (trivyignore) 
CVE-2023-4911 libc6: ignored (trivyignore) 
CVE-2023-47038 perl-base: not_affected (vex.json) vulnerable_code_not_in_execute_path
```

The exit code has two rules ([`operation.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/commands/operation/operation.go)). With neither flag it is 0 whatever the scan found. `--exit-on-eol <n>` returns `n` when the OS release is past its end of life, and is checked first: on `alpine:3.15`, `--exit-on-eol 3` exits 3 under the same `0`. `--exit-code <n>` returns `n` when at least one finding is left after the filters.

The second rule cannot tell no finding from no scan. Run for this post with `--exit-code 1` on `fedora:40`:

```text
2026-12-28T19:02:17Z INFO Detected OS family="fedora" version="40"
2026-12-28T19:02:17Z WARN Unsupported os family="fedora"
...
│   -    │  -   │        -        │
...
exit code: 0
```

Fedora is not one of the 22 families, so nothing was compared. The report shows `-`, which its legend spells out as "Not scanned", and the gate passes. `busybox:1.36`, which has no package database, gives the same `-` and the same 0.

## Trivy Operator in a cluster

A pipeline scans an image once, before it runs. The database keeps changing afterwards. Trivy Operator scans what is running, and scans it again.

The operator installs twelve custom resource definitions in the group `aquasecurity.github.io`, and `VulnerabilityReport` is the one for images. One controller per kind in `targetWorkloads` works in three steps ([`workload.go`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/pkg/vulnerabilityreport/controller/workload.go), [`image.go`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/pkg/plugins/trivy/image.go)):

1. It hashes the pod spec and looks for reports that carry the hash in the label `resource-spec-hash`. If they exist, it stops.
2. It creates a Job named `scan-vulnerabilityreport-<hash>` in its own namespace. In the default `Standalone` mode an init container runs `trivy image --download-db-only`, then one container per container of the workload runs `trivy image` on that container's image with `--format json`.
3. It reads the result from the Job's log and writes one `VulnerabilityReport` per container into the workload's namespace, owned by the workload: `replicaset-nginx-6d4cf56db6-nginx` in the project's example.

A report expires. `scannerReportTTL` is `24h`, and the [quick start](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/docs/getting-started/quick-start.md) says what follows: "When a VulnerabilityReport gets deleted Trivy-Operator will automatically rescan the resource." Each running image is rescanned about once a day against a new download of the database. The operator reports and does nothing else: `kubectl get vulnerabilityreports -A -o wide` shows the counts per severity, and acting on them is left to whoever reads them.

## In production

Most of running Trivy is running its database.

**Install.** The CLI is a release binary or a container image, `docker.io/aquasec/trivy`, also published on GHCR and ECR ([installation](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/getting-started/installation.md)). The operator installs from its chart, `0.39.0` for `v0.37.0`. Quoted from its [README](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/README.md):

```bash
helm repo add aqua https://aquasecurity.github.io/helm-charts/
helm repo update
helm install trivy-operator aqua/trivy-operator \
  --namespace trivy-system \
  --create-namespace \
  --version 0.39.0
```

**The database.** Copy the `trivy-db` and `trivy-java-db` artifacts into a registry the scanners can reach, and point `--db-repository` and `--java-db-repository` at it ([air-gapped environment](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/advanced/air-gap.md)). The documentation warns about the default: "Trivy is an open source project that relies on public free infrastructure. In case of extreme load, you may encounter rate limiting". In CI, keep the cache directory between jobs, or every job repeats the download. For many scanners, `trivy server` holds the database and clients scan with `--server`. The operator's equivalent is `operator.builtInTrivyServer: true`.

**The gate.** `--severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --exit-on-eol 1` fails on what a rebuild can fix and on an expired base. Add a separate check that the scan produced a result, for the `-` case. Exceptions go in `.trivyignore` with an `exp:` date or in a VEX document with a justification, and `--show-suppressed` keeps them in the report.

**The operator's settings.** The defaults in [`values.yaml`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/deploy/helm/values.yaml) report everything: `trivy.ignoreUnfixed: false` and all five severities in `trivy.severity`. `operator.scanJobsConcurrentLimit` is `10`. `trivy.dbRegistry` and `trivy.dbRepository` point the scan Jobs at a mirror.

**What it costs.** A cold cache costs the 156 MB download and 2 GB of disk. In `Standalone` mode every scan Job pays it in its init container. The scan containers request `100m` and `100M` and are limited to `500m` and `500M`. With the 24-hour TTL every workload is rescanned daily, and each container of each workload has its own report object.

**What it cannot do.** Trivy reports known vulnerabilities in packages it can identify. It has no finding for software outside a package database or a supported language file, for a distribution without a detector, or for a release past its end of life. It does not know whether the vulnerable code is ever called, which is the statement a VEX document makes. It rejects no pod. It signs nothing: `--format cosign-vuln` writes a record for `cosign attest` to attach to the image, the subject of [Inside cosign](/blog/inside-cosign/). It writes the package list as an SBOM (`--format cyclonedx` or `spdx-json`) and scans one with `trivy sbom`, and [Inside bom](/blog/inside-bom/) covers the document itself.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. None of them was reproduced on a cluster for this post.

```bash
# Which database build is in the cache, and when the next download is due
trivy version

# Download the database only, with debug logging
trivy image --download-db-only --debug

# Start again from an empty cache
trivy clean --all

# Trivy Operator: its own log, then the scan Jobs
kubectl logs -n trivy-system deployment/trivy-operator
kubectl get jobs -n trivy-system
```

- **The image is not found.**
  - The FATAL line `unable to find the specified image` lists one error per source. `MANIFEST_UNKNOWN` under `remote error` means the tag is not in the registry.
  - For a private registry, `trivy registry login` stores credentials in the Docker configuration file ([private registries](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/advanced/private-registries/index.md)).
  - A stale result with no error: a local daemon answered first. Pass `--image-src remote`.
- **The database does not download.**
  - The error is `failed to download vulnerability DB`. The air-gap page lists the hosts: `mirror.gcr.io` and `googlecode.l.googleusercontent.com`, then `ghcr.io` and `pkg-containers.githubusercontent.com` for the fallback.
  - The second repository is tried only after a temporary error such as a 429 or a 5xx ([`artifact.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/oci/artifact.go)). Run for this post with two unreachable repositories, a refused connection on the first ended the run and the second was never tried.
  - `DENIED: denied` from `ghcr.io` comes from stale credentials. The [troubleshooting page](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/references/troubleshooting.md) says to run `docker logout ghcr.io` or unset `GITHUB_TOKEN`.
- **The report is empty.**
  - `-` with `WARN Unsupported os`: the distribution has no detector.
  - `-` with `Supported files for scanner(s) not found` and no `Detected OS` line: the image has no OS release file and no package database, like `busybox:1.36` above.
  - `No OS package is detected`: the OS was recognised and its package database was not. The message names `/lib/apk/db/`, `/var/lib/dpkg/` and `/var/lib/rpm`, which some images delete to save space.
  - `0` with `This OS version is no longer supported by the distribution`: the release is past its end of life.
- **A CVE published today is missing.**
  - The cached build is older than the CVE. Compare `UpdatedAt` and `NextUpdate` in `trivy version`.
  - `--skip-db-update` is set in the pipeline and the cache is never refreshed.
- **The scan stops or the cache is locked.**
  - `analyze error: timeout: context deadline exceeded`: raise `--timeout`, `5m0s` by default.
  - `cache may be in use by another process`: the default `fs` backend allows one process at a time. Use `--cache-backend memory` or one cache directory per job.
- **Trivy Operator writes no report.**
  - The scan Job failed. Scan pods, not the operator, download the database and pull the image, so they need egress to both ([operator troubleshooting](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/docs/getting-started/installation/troubleshooting.md)).
  - The Job ran longer than `operator.scanJobTimeout`, `5m` by default.

## Where each reader goes next

The next step is the package list itself, or the file that chose the packages.

- **Platform teams.** Mirror `trivy-db`, add `--exit-on-eol` to the gate and treat a report with `-` as a failure. Then keep the package list next to the image as an SBOM: [Inside bom](/blog/inside-bom/#in-production).
- **CKS candidates.** Practise `trivy image --severity HIGH,CRITICAL` on a public image and read `PkgName`, `InstalledVersion`, `FixedVersion` and `Status`. The curriculum no longer names the scan. It names SBOMs, and `bom` is on the allowed docs list: [Inside bom](/blog/inside-bom/).
- **Application teams.** Read `Status` first. `fixed` means rebuild on the current base. Anything else means another base image or an exception with a date. The base is one line of the Dockerfile, and a linter checks that file: [Inside Hadolint](/blog/inside-hadolint/).

The names in this post were checked against Trivy `v0.77.0`, `trivy-db` at commit `47cac51ea952`, Trivy Operator `v0.37.0` with its chart `0.39.0`, the CKS curriculum files for v1.29 and v1.37 and the Kubernetes v1.37 documentation on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The `trivy` `0.77.0` release binary was run in a Linux container with no Docker daemon. It pulled `alpine:3.15`, `debian:12.0-slim`, `debian:12-slim`, `fedora:40` and `busybox:1.36` from Docker Hub and the database from `mirror.gcr.io`. Every count belongs to the database built on 2026-12-28 and will differ on another day. If Trivy behaves differently from what is described, I'd like to hear about it. The project itself asks for a [GitHub Discussion](https://github.com/aquasecurity/trivy/discussions).
