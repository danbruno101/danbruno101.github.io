---
title: "Inside Trivy"
description: "How Trivy turns a container image into a list of CVEs: where it finds the image, the package files it reads, the vulnerability database, how a package becomes a finding, the filters and the exit code, Trivy Operator in a cluster, and what to check when a scan says nothing."
pubDate: 2026-12-28T08:00:00Z
series: "Kubernetes security tools and the CKS"
seriesOrder: 12
---

A CI job scans `alpine:3.15` with Trivy. The report says `0`, the exit code is 0 and the job is green. Two log lines say why that zero means less than it looks. Run for this post, with the log wrapped by `fold`:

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

Alpine `3.15` reached its end of life on 2023-11-01, by the table compiled into Trivy ([`alpine.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/detector/ospkg/alpine/alpine.go)). Trivy compared the fourteen packages of the image with the fixed versions recorded for the `3.15` branch, and every recorded fix is installed. A CVE found since has no fix to compare with.

Trivy is a command-line scanner from Aqua Security. For a container image it lists the installed packages and looks each one up in a vulnerability database that it downloads. It runs nothing from the image, and it blocks nothing.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name Trivy. The O'Reilly CKS study guide covers it: in the book, not in the curriculum. [The overview](/blog/kubernetes-security-tools-and-the-cks/#where-each-tool-acts) places it at build time, the only tool in the series that scans an image for vulnerabilities. This post follows one image to an exit code, for three readers:

- **Platform teams** who run Trivy in pipelines or clusters, host its database and set the gate.
- **CKS candidates** who want to know what the curriculum still asks about images, and how to read a scan result.
- **Application teams** whose build fails on a finding and who need to know what removes it: a rebuild, another base image or an exception.

Everything below was read from Trivy `v0.77.0`, the `trivy-db` commit that release pins and Trivy Operator `v0.37.0`; the full list is at the end.

## Where the CKS puts it

Image scanning belongs to the domain Supply Chain Security, which is 20% of the exam. The v1.29 curriculum had a line for it: "Scan images for known vulnerabilities". The v1.37 curriculum has none ([What changed since v1.29](/blog/kubernetes-security-tools-and-the-cks/#what-changed-since-v129)). Its closest line reads "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)", and the two tools it names read manifests, not images. The same domain asks to "Understand your supply chain (e.g. SBOM, CI/CD, artifact repositories)", and the package list that a software bill of materials (SBOM) records is the first half of a scan. None of the eight entries on the [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) is Trivy's documentation. The Kubernetes [security checklist](https://v1-37.docs.kubernetes.io/docs/concepts/security/security-checklist/) asks that "Container images are regularly scanned during creation and in deployment" and names no scanner.

## Where Trivy runs

Trivy is one process with two inputs: the image and a vulnerability database. By default it has no daemon and keeps no state beyond a cache directory. In a pipeline it runs as a CI job after the image build. In a cluster, [Trivy Operator](https://github.com/aquasecurity/trivy-operator/tree/v0.37.0) starts the same binary in Jobs and stores each result as a custom resource.

![Where Trivy sits. On a laptop or in a CI job, trivy image reads an image from a daemon or registry and writes a report and an exit code, 0 unless a gate flag is set. In a cluster, trivy-operator watches workloads, creates a scan Job for each, reads its log and writes one VulnerabilityReport per container. Both download the vulnerability database from mirror.gcr.io, or from ghcr.io on a temporary error.](./images/trivy-where-it-sits.svg)

*The same binary in a pipeline and in a cluster, and the one artifact both depend on.*

Neither one sits in the admission path. The operator's chart and code contain no `ValidatingWebhookConfiguration`, so a pod whose image has a critical finding is admitted. Rejecting it takes an admission webhook that reads the result, the mechanism of [Inside OPA Gatekeeper](/blog/inside-opa-gatekeeper/).

`trivy config` checks Kubernetes manifests and Dockerfiles for misconfigurations: see [Kubesec](/blog/inside-kubesec/), [KubeLinter](/blog/inside-kubelinter/) and [Hadolint](/blog/inside-hadolint/). `trivy k8s --compliance k8s-cis-1.23`, marked experimental, reports on a cluster against the CIS Benchmark for Kubernetes v1.23: see [Inside kube-bench](/blog/inside-kube-bench/).

## One image scan, in order

A scan has six steps. Before them Trivy checks the vulnerability database and downloads it if a new build is due. `--timeout`, `5m0s` by default, is one deadline for that download and all six steps, so a cold cache can time out a small image ([`run.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/commands/artifact/run.go)). Every scan in this post passes `--scanners vuln`, because `trivy image` also scans for secrets by default.

![One image scan in six steps. One: find the image. Two: analyze each layer that is not in the scan cache. Three: apply the layers in order. Four: detect, comparing versions. Five: fill in status and severity. Steps four and five read trivy.db, checked before step one and opened read-only. Six: filter by severity, status, ignore file, Rego policy and VEX, then report and exit.](./images/trivy-scan-path.svg)

*Steps 1 to 3 read the image. Steps 4 and 5 read `trivy.db`.*

**Find the image.** `--image-src` defaults to `docker,containerd,podman,remote`, and the first source that has the image wins ([`image.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/image/image.go)). With a Docker daemon, a tag pulled last month is scanned, not what the registry serves today. `--image-src remote` skips the local sources.

**Analyze the layers.** Trivy reads the layers' diff IDs from the image configuration, then walks each layer that is not in the scan cache ([`artifact/image/image.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/artifact/image/image.go)). Analyzers pick files by path. `etc/os-release` and `etc/alpine-release` name the distribution. `lib/apk/db/installed`, `var/lib/dpkg/status` and `var/lib/rpm/rpmdb.sqlite` list the packages. The cache key is made of the diff ID, the analyzer versions and the scan options. A second image on the same base costs only its own layers.

**Apply the layers.** `ApplyLayers` merges the per-layer results in order and applies whiteouts, the markers for deleted files ([`docker.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/applier/docker.go)). Each package keeps the first layer that holds it in that version, and a finding shows it in `Layer`. An upgraded package points at the layer that upgraded it.

The OS scan sees only what a package manager recorded: a binary added with `COPY` has no entry in `var/lib/dpkg/status`. A language analyzer may still recognize it. Steps 4 and 5 are in [From a package to a finding](#from-a-package-to-a-finding), step 6 in [Filters and the exit code](#filters-and-the-exit-code).

## Which files count as packages

For language packages, an image scan and a filesystem scan read different files. `trivy image` disables the 21 lock-file analyzers listed in `TypeLockfiles` ([`run.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/commands/artifact/run.go), [`const.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/fanal/analyzer/const.go)) and reads what is installed: `.dist-info/METADATA` for Python, `package.json` for Node.js, JAR files, Go binaries. A filesystem scan (`trivy fs`) reads the lock files.

![Bar chart of the file kinds Trivy v0.77.0 reads per language, for an image scan and for a filesystem scan. Ruby 1 and 1. Python 2 and 5. PHP 1 and 1. Node.js 1 and 4. .NET 4 and 4. Java 1 and 3. Go 1 and 1. Rust 2 and 1. C/C++ 0 and 1. Elixir 0 and 1. Dart 0 and 1. Swift 0 and 2. Julia 1 and 1. Total 14 and 26 of 34.](./images/trivy-files-by-target.svg)

*Counted from the [coverage table](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/coverage/language/index.md) at `v0.77.0`: 14 of 34 file kinds for an image, 26 for a filesystem.*

C/C++, Elixir, Dart and Swift have no file kind for an image, so a dependency in those languages is invisible in an image scan. A `package-lock.json` copied into the image is not read either. A JAR is identified by its `pom.properties`. Without one, Trivy checks `MANIFEST.MF` against a second database, `trivy-java-db`, then searches there by SHA-1, then by file name ([`parse.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/dependency/parser/java/jar/parse.go)). The first JAR in a scan triggers the download of that database.

## From a package to a finding

Step 4, detect, is a lookup by distribution. [`detect.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/detector/ospkg/detect.go) maps 22 OS families to a detector, and a detector reads only its own distribution's advisories.

The Debian detector looks up each package's source name under the major release ([`debian.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/detector/ospkg/debian/debian.go)). An advisory with a fixed version is a finding when the installed version is lower. One with no fixed version is a finding without any comparison. Alpine's data has only the first kind, by a comment in `alpine.go`. A CVE count compares the record-keeping of two distributions as much as their packages.

Language packages take another path: each ecosystem has its own advisories and version comparison ([`driver.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/detector/library/driver.go)). Their result has the `Class` `lang-pkgs`, and the OS result has `os-pkgs`. The file that holds the package is in `PkgPath`, or in the result's `Target` for a Go binary.

To avoid false positives, Trivy drops two groups of packages before any lookup, with no warning ([documentation](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/scanner/vulnerability.md)):

- **A language package that an OS package installed**, like Python's `requests` from `dnf`. Only the distribution's advisory, which knows about a backported fix, is used.
- **An OS package from a third-party repository** such as EPEL or Docker, recognized by a heuristic. The distribution's advisories do not describe it. The trace is a DEBUG line, `Skipping third-party packages`.

`debian:12.0-slim`, the initial release of Debian 12, has 88 packages and 404 findings. One of them, run for this post and selected with `jq`:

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

Step 5 filled in `Status` and `Severity`. A finding with a fixed version is `fixed`. For the others `trivy-db` translates the state in Debian's security tracker: `ignored` becomes `will_not_fix`, `postponed` becomes `fix_deferred`, and `no-dsa` and `unfixed` become `affected` ([`debian.go`](https://github.com/aquasecurity/trivy-db/blob/47cac51ea952e511f4ab46a871206dc1f9ce430f/pkg/vulnsrc/debian/debian.go)). Without a fix the report has no `FixedVersion` key, and `jq` prints `null`.

The severity is not Debian's. Trivy takes the severity that the advisory's own source gives the package, then NVD's, then another vendor's ([`vulnerability.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/vulnerability/vulnerability.go)). Here NVD's 4, `CRITICAL`, wins, while Red Hat and Ubuntu rate the CVE 2, `MEDIUM`. `SeveritySource` names the winner and `--vuln-severity-source` changes the order.

Of the 404 findings, 78 carry Debian's severity and 79 NVD's. Another 232 carry some other vendor's, with no `SeveritySource` key and one WARN line for the whole scan. The last 15 are `UNKNOWN`. By status the 404 are 191 `fixed`, 142 `affected`, 57 `fix_deferred` and 14 `will_not_fix`. A rebuild on the current base removes the 191. The rest stay: `debian:12-slim`, at 12.15 on the same day, has 213 findings and none is `fixed`.

## The database

The database is two local files in `db/` of the cache directory: `trivy.db`, which Trivy opens read-only, and a small `metadata.json` ([`db.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/db/db.go)). Both arrive as one OCI artifact. `trivy version`, run for this post after the first download, prints the metadata:

```text
Version: 0.77.0
Vulnerability DB:
  Version: 2
  UpdatedAt: 2026-12-28 13:15:19.495463687 +0000 UTC
  NextUpdate: 2026-12-29 13:15:19.495463244 +0000 UTC
  DownloadedAt: 2026-12-28 18:49:44.318118911 +0000 UTC
```

The download of 156,646,290 bytes unpacked to a `trivy.db` of 1,992,769,536 bytes. Trivy tries `mirror.gcr.io/aquasec/trivy-db:2` first, and `ghcr.io/aquasecurity/trivy-db:2` only after a temporary error such as a 429 or a 5xx. A refused connection or a `DENIED` ends the run.

The publisher and the client run on different clocks. The `trivy-db` repository builds on the cron `0 */6 * * *` ([`cron.yml`](https://github.com/aquasecurity/trivy-db/blob/47cac51ea952e511f4ab46a871206dc1f9ce430f/.github/workflows/cron.yml)) with `--update-interval 24h` ([`Makefile`](https://github.com/aquasecurity/trivy-db/blob/47cac51ea952e511f4ab46a871206dc1f9ce430f/Makefile)), which sets `NextUpdate` 24 hours after the build. A client downloads again only once `NextUpdate` has passed, and not within an hour of its last download. A cache that persists keeps one build for up to a day.

`--skip-db-update` removes the check. Trivy checks the schema version and scans with the file it has, however old. With an empty cache it refuses, and a `db/` without a valid `metadata.json` counts as empty. Run for this post:

```text
2026-12-28T19:02:20Z FATAL Fatal error run error: init error: DB error: database error: 
--skip-db-update cannot be specified on the first run
```

A result belongs to an image and a database build together: the same digest can have more findings a day later.

## Filters and the exit code

Step 6 removes findings, and only what is left reaches the exit code. The order of the filters is fixed in [`filter.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/result/filter.go), whatever the order of the flags.

![Bar chart of the findings left on debian:12.0-slim after each filter stage, in the order Trivy applies them. No filter: 404. Stage 1, --severity HIGH,CRITICAL: 72. Stage 2, --ignore-unfixed: 60. Stage 3, an ignore file with one CVE: 58. Stage 4, a Rego policy, was not used. Stage 5, one OpenVEX statement: 57. With --exit-code 1 the run exits 1 with 57 findings left, and 0 with none.](./images/trivy-filter-stages.svg)

*Five runs on one image, each adding one filter.*

`--ignore-unfixed` "is a shorthand of `--ignore-status affected,will_not_fix,fix_deferred,end_of_life`" ([filtering](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/configuration/filtering.md)). The ignore file here has one entry, `CVE-2023-4911 exp:2027-01-31`, which drops that CVE from two packages until the date. A `.trivyignore` in the working directory applies with no flag. One OpenVEX statement marks `CVE-2023-47038` as `not_affected` for `perl-base`. The Rego policy (`--ignore-policy`) and VEX are documented as experimental.

`--show-suppressed` keeps in the report what the ignore file, the Rego policy and VEX removed, under the JSON key `ExperimentalModifiedFindings`. What `--severity` and `--ignore-unfixed` removed leaves no record. Run for this post:

```bash
trivy image --scanners vuln --quiet --format json --severity HIGH,CRITICAL \
  --ignore-unfixed --ignorefile trivyignore --vex vex.json --show-suppressed \
  --exit-code 1 debian:12.0-slim > suppressed.json; echo "exit code: $?"
```

The exit code, then each entry printed with `jq` as finding, `Status`, `Source` and `Statement`, which a plain ignore file cannot hold:

```text
exit code: 1
CVE-2023-4911 libc-bin: ignored (trivyignore) 
CVE-2023-4911 libc6: ignored (trivyignore) 
CVE-2023-47038 perl-base: not_affected (vex.json) vulnerable_code_not_in_execute_path
```

With no flag the exit code is 0 whatever the scan found. Two flags change that, in this order ([`operation.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/commands/operation/operation.go)):

- `--exit-on-eol <n>` returns `n` when the OS release is past its end of life. On `alpine:3.15`, `--exit-on-eol 3` exits 3 under the same `0`. The dates are compiled into the release, so a database update does not change them, and a version the table does not list passes with a WARN.
- `--exit-code <n>` returns `n` when at least one finding is left after the filters.

A fatal error exits 1 with no flag at all, as the refused `--skip-db-update` did, so a gate that also uses 1 cannot tell a finding from a failed download. Nor can `--exit-code` tell no finding from no scan. Run for this post with `--exit-code 1` on `fedora:40`:

```text
2026-12-28T19:02:17Z INFO Detected OS family="fedora" version="40"
2026-12-28T19:02:17Z WARN Unsupported os family="fedora"
...
│   -    │  -   │        -        │
...
exit code: 0
```

Fedora is not one of the 22 families, so nothing was compared. The report shows `-`, "Not scanned" in its legend, and the gate passes. `busybox:1.36`, which has no package database, gives the same. The `-` needs a report with no result at all. A JAR in the Fedora image would add a `lang-pkgs` result, and then only the WARN line says that no OS package was compared.

## Trivy Operator in a cluster

A pipeline scans an image once, and the database keeps changing afterwards. Trivy Operator scans what is running, and scans it again.

The operator installs twelve custom resource definitions. `VulnerabilityReport`, in the group `aquasecurity.github.io`, is the one for images. One controller per kind in `targetWorkloads` works in three steps ([`workload.go`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/pkg/vulnerabilityreport/controller/workload.go), [`image.go`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/pkg/plugins/trivy/image.go)):

1. It hashes the pod spec and looks for reports that carry the hash in the label `resource-spec-hash`. If they exist, it stops.
2. It creates a Job named `scan-vulnerabilityreport-<hash>` in its own namespace. That hash is of the workload's kind, namespace and name; the pod spec hash is a label. In the default `Standalone` mode an init container runs `trivy image --download-db-only`. Then one container per container of the workload runs `trivy image --format json` on that container's image.
3. It reads the result from the Job's log, writes one `VulnerabilityReport` per container into the workload's namespace, owned by the workload, and deletes the Job. The project's example is `replicaset-nginx-6d4cf56db6-nginx`.

A failed Job is deleted too, so `kubectl get jobs` shows nothing after a failure. The trace is in the operator's log: one `Scan job container` line for each container that exited non-zero ([`scanjob.go`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/pkg/vulnerabilityreport/controller/scanjob.go)). Quoted from the project's [troubleshooting page](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/docs/getting-started/installation/troubleshooting.md) and shortened:

```text
{"level":"error",...,"logger":"reconciler.scan job","msg":"Scan job container",
"job":"trivy-system/scan-vulnerabilityreport-57ff7d8c55",...,"status.reason":"Error",
"status.message":"...init error: DB error: failed to download vulnerability DB: ..."}
```

`status.message` falls back to the container's log, so it holds Trivy's own FATAL line. The Job is tried once (`backoffLimit: 0`). Its deadline, `operator.scanJobTimeout`, is `5m` for the download and every scan container together ([`builder.go`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/pkg/vulnerabilityreport/builder.go)). A Job that hits the deadline can leave no line, because the operator reports only on containers that have terminated. Setting `operator.scanJobTTL`, empty by default, to `10m` keeps a finished Job that long for `kubectl logs`.

A report expires after `scannerReportTTL`, `24h`. The [quick start](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/docs/getting-started/quick-start.md) says that deleting a report makes the operator "automatically rescan the resource". Each running image is therefore rescanned about once a day, against a new download, and `kubectl delete` on a report forces a rescan. The hash covers the pod spec, not the image digest, so a tag that is pushed again waits for the TTL. `kubectl get vulnerabilityreports -A -o wide` shows the counts per severity.

## In production

Most of running Trivy is running its database.

**Install.** The CLI is a release binary or the image `docker.io/aquasec/trivy` ([installation](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/getting-started/installation.md)). The operator installs from its Helm chart, `0.39.0` for `v0.37.0`. Quoted from its [README](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/README.md):

```bash
helm repo add aqua https://aquasecurity.github.io/helm-charts/
helm repo update
helm install trivy-operator aqua/trivy-operator \
  --namespace trivy-system \
  --create-namespace \
  --version 0.39.0
```

**The database.** The default registries are "public free infrastructure", where "you may encounter rate limiting" ([air-gapped environment](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/advanced/air-gap.md)). In CI, keep `db/` and `java-db/` of the cache between jobs, or every job repeats the download. For many scanners, `trivy server` holds the database and clients scan with `--server`. The operator's equivalent is `operator.builtInTrivyServer: true`.

**A mirror.** With no egress, copy `trivy-db` and `trivy-java-db` into a registry the scanners can reach and point `--db-repository` and `--java-db-repository` at it ([self-hosting](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/advanced/self-hosting.md)).

- The copy has to keep the one layer and its media type. Trivy refuses anything else with errors like `unacceptable media type` ([`artifact.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/oci/artifact.go)).
- `--db-repository` replaces the default list, so there is no fallback unless it is listed too.
- A database copied by hand goes into `db/` as both files, and needs `--skip-db-update` when its `metadata.json` has no `DownloadedAt`.
- The operator's keys are `trivy.dbRegistry`, `trivy.javaDbRegistry` and, for the scanner image, `trivy.image.registry`. All default to `mirror.gcr.io`.

**The gate.** Give the two flags codes other than 1, and test that OS packages were compared at all:

```bash
# 10: findings with a fix. 11: end-of-life base. 1: Trivy itself failed.
trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed \
  --exit-code 10 --exit-on-eol 11 --format json --output report.json "$IMAGE"

# Exits 1 when the report has no OS result or an OS result with no packages
jq -e 'any(.Results[]?; .Class == "os-pkgs" and (.Packages | length) > 0)' report.json
```

The `jq` line passes the saved `debian:12.0-slim` report and fails copies without that data; no `fedora:40` report was tried. An image built `FROM scratch` fails it. Exceptions go in `.trivyignore` with an `exp:` date, or in a VEX document with a justification.

**The operator's settings.** The defaults in [`values.yaml`](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/deploy/helm/values.yaml) report everything: `trivy.ignoreUnfixed` is `false` and `trivy.severity` lists all five. `operator.scanJobsConcurrentLimit` is `10`.

**What it costs.** A cold cache costs the 157 MB download and 2 GB of disk. In `Standalone` mode every scan Job pays both, on the node's disk. The scheduler does not count that space, because the chart leaves the ephemeral-storage request commented out. Each scan container requests `100m` and `100M` and is limited to `500m` and `500M`.

**What it cannot do.** Trivy reports known vulnerabilities in packages it can identify. It does not know whether the vulnerable code is ever called, which is the statement a VEX document makes. It signs nothing: `--format cosign-vuln` writes a record for `cosign attest` ([Inside cosign](/blog/inside-cosign/)). It writes an SBOM (`--format cyclonedx` or `spdx-json`) and scans one with `trivy sbom`; [Inside bom](/blog/inside-bom/) covers the document.

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# Which database build is in the cache, and when the next download is due
trivy version

# Download the database only, with debug logging
trivy image --download-db-only --debug

# Trivy Operator: one line per scan container that failed
kubectl logs -n trivy-system deployment/trivy-operator | grep 'Scan job container'

# Trivy Operator: scans in flight
kubectl get jobs,pods -n trivy-system -l app.kubernetes.io/managed-by=trivy-operator
```

- **The image is not found.**
  - `MANIFEST_UNKNOWN` under `remote error` means the tag is not in the registry (run).
  - For a private registry, log in with `trivy registry login` ([private registries](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/advanced/private-registries/index.md)).
- **The database does not download.**
  - `failed to download vulnerability DB`: allow `mirror.gcr.io` and `googlecode.l.googleusercontent.com`, and for the fallback `ghcr.io` and `pkg-containers.githubusercontent.com`.
  - The fallback needs an answer from the registry: HTTP 408, 429, 500, 502, 503 or 504, or the error code `BLOB_UNKNOWN` ([`artifact.go`](https://github.com/aquasecurity/trivy/blob/v0.77.0/pkg/oci/artifact.go)). A refused connection did not count (run). If the network blocks `mirror.gcr.io`, pass `--db-repository ghcr.io/aquasecurity/trivy-db:2`.
  - `DENIED: denied` from `ghcr.io` means stale credentials: run `docker logout ghcr.io` or unset `GITHUB_TOKEN` ([troubleshooting](https://github.com/aquasecurity/trivy/blob/v0.77.0/docs/guide/references/troubleshooting.md)).
- **The report is empty and the job is green.**
  - `-` with `WARN Unsupported os` (run). The distribution has no detector.
  - `-` with no `Detected OS` line (run). The image has no OS release file.
  - `0` with `No OS package is detected`: the OS was recognized and its package database was not found. The message names `/lib/apk/db/`, `/var/lib/dpkg/` and `/var/lib/rpm`.
- **A CVE published today is missing.**
  - The cached build is older than the CVE. Compare `UpdatedAt` in `trivy version`.
  - `--skip-db-update` is set and nothing refreshes the cache.
- **The scan stops or the scan cache is locked.**
  - `analyze error: timeout: context deadline exceeded`: the deadline also covers the database download. Fill `db/` first, or raise `--timeout`.
  - `cache may be in use by another process`: one process at a time can open the scan cache, `fanal/fanal.db`, and a second gives up after five seconds. Use `--cache-backend memory` or one cache directory per job.
- **Trivy Operator writes no report.**
  - The scan Job failed and is deleted. Read the `Scan job container` lines in the operator's log.
  - No such line: the Job may have passed `operator.scanJobTimeout`. Set `operator.scanJobTTL` and read the Job's conditions.
  - Scan pods, not the operator, need egress to the database and image registries ([operator troubleshooting](https://github.com/aquasecurity/trivy-operator/blob/v0.37.0/docs/getting-started/installation/troubleshooting.md)).

## Where each reader goes next

Two posts continue from here, on the package list and on the Dockerfile.

- **Platform teams.** Mirror `trivy-db`, fail a report with no OS packages, and keep the package list next to the image as an SBOM: [Inside bom](/blog/inside-bom/#in-production).
- **CKS candidates.** Practice `trivy image --severity HIGH,CRITICAL` on a public image and read the columns Library, Status, Installed Version and Fixed Version. The curriculum names SBOMs instead of the scan, and bom is on the allowed docs list: [Inside bom](/blog/inside-bom/#where-the-cks-puts-it).
- **Application teams.** Read the result's `Class` first, then `Status`. In `os-pkgs`, `fixed` means rebuild on the current base, and anything else means another base image or an exception with a date. In `lang-pkgs`, `fixed` means raise the dependency to `FixedVersion`. The base is one line of the Dockerfile, which a linter checks: [Inside Hadolint](/blog/inside-hadolint/).

The names in this post were checked against Trivy `v0.77.0`, `trivy-db` at commit `47cac51ea952`, `go-containerregistry` `v0.22.1` as Trivy pins it, Trivy Operator `v0.37.0` with its chart `0.39.0`, the CKS curriculum files for v1.29 and v1.37 and the Kubernetes v1.37 documentation on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The release binary was run in a Linux container with no Docker daemon, and pulled `alpine:3.15`, `debian:12.0-slim`, `debian:12-slim`, `fedora:40` and `busybox:1.36` from Docker Hub and the database from `mirror.gcr.io`. Every count belongs to that day's database build. If Trivy behaves differently from what is described, I'd like to hear about it in the project's [GitHub Discussions](https://github.com/aquasecurity/trivy/discussions).
