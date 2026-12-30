---
title: "Inside Hadolint"
description: "How Hadolint checks a Dockerfile before it is built: the parser, the 74 DL rules and the hand-off to ShellCheck, a run on a bad and a fixed Dockerfile, the security rules, configuration and ignore comments, the failure threshold and the exit code, and what a linter that never reads the image cannot tell."
pubDate: 2026-12-03
updatedDate: 2026-12-28
series: "Securing Kubernetes end to end"
seriesOrder: 9
---

A pod sets `runAsNonRoot: true` and no `runAsUser`. The last `USER` line of its image's Dockerfile is `USER app`. The kubelet cannot tell whether `app` is root, so the container waits in `CreateContainerConfigError`. The pod's event carries this message, put together here from the kubelet's format string ([`security_context_others.go`](https://github.com/kubernetes/kubernetes/blob/v1.37.4/pkg/kubelet/kuberuntime/security_context_others.go)):

```text
Error: container has runAsNonRoot and image has non-numeric user (app), cannot
verify user is non-root (pod: "<pod>", container: <name>)
```

That `USER` line could be read before the image was built. Run for this post on that Dockerfile, Hadolint prints:

```text
Dockerfile:3 DL3066 info: Non-numeric user-id may not be resolvable by host system
```

Hadolint is a linter for Dockerfiles. One static binary parses the file, applies 74 rules of its own (`DL` codes) and hands the shell inside each `RUN` to ShellCheck (`SC` codes). It reads the Dockerfile and nothing else.

The Certified Kubernetes Security Specialist (CKS) curriculum does not name Hadolint. [The overview](/blog/kubernetes-security-tools-and-the-cks/) gives its status as "in the book, not in the curriculum": the O'Reilly CKS study guide covers it. This post follows a Dockerfile through it, for three readers:

- **Platform teams** who put Hadolint in CI and decide which findings fail a build.
- **CKS candidates** who need to read a finding, find its rule and fix the Dockerfile.
- **Application teams** whose pull request fails on a rule code and who want to know what the rule read.

Everything below was read from Hadolint `v2.18.0` and `language-docker` `v16.0.2`, and the release binary was run; the full list is at the end.

## Where the CKS puts it

The v1.37 curriculum never mentions a Dockerfile. The nearest domain is Supply Chain Security, 20% of the exam ([the overview](/blog/kubernetes-security-tools-and-the-cks/#the-curriculum-as-it-is) has the rest). Its closest line reads "Perform static analysis of user workloads and container images (e.g. Kubesec, KubeLinter)". Both tools the line names read manifests, not Dockerfiles ([Inside Kubesec](/blog/inside-kubesec/), [Inside KubeLinter](/blog/inside-kubelinter/)). The v1.29 line gave "docker files" as an example, and the v1.37 line does not ([v1.29 curriculum](https://github.com/cncf/curriculum/blob/1e0dae4/old-versions/CKS_Curriculum_v1.29.pdf)). The [allowed docs list](/blog/kubernetes-security-tools-and-the-cks/#the-allowed-docs-list) has no entry for Hadolint, ShellCheck or the Dockerfile reference.

## From text to findings

Hadolint makes one pass over a parsed file and executes nothing in it.

![Where Hadolint sits. docker build turns a Dockerfile into an image that goes to a registry and runs in a pod. Hadolint reads only the Dockerfile's text, not the build context, the base image or the result. The static hadolint 2.18.0 binary runs Language.Docker.Parser, Hadolint.Shell with ShellCheck's parser on each RUN, Hadolint.Process with 74 DL rules and the ShellCheck rule, Hadolint.Lint for overrides and ignores, then Hadolint.Formatter and the exit code. It runs from an editor plugin, a pre-commit hook or a CI job.](./images/hadolint-where-it-sits.svg)

*Hadolint acts on the text, before anything is built.*

- **Parse.** `Language.Docker.Parser` turns the text into a list of instructions. It is the project's own [`language-docker`](https://github.com/hadolint/language-docker/tree/v16.0.2), not BuildKit's parser.
- **Parse the shell.** [`Hadolint.Shell`](https://github.com/hadolint/hadolint/blob/v2.18.0/src/Hadolint/Shell.hs) runs ShellCheck's parser over every `RUN`, read as Bash, and keeps each command with its arguments.
- **Apply the rules.** [`Hadolint.Process`](https://github.com/hadolint/hadolint/blob/v2.18.0/src/Hadolint/Process.hs) joins 74 modules, `Hadolint.Rule.DL1001` to `DL4006`, with `Hadolint.Rule.Shellcheck`. Each rule is a fold: it goes through the instructions in order and keeps its own state, such as a stage's last `USER`.

For each `RUN` in shell form, `Shell.shellcheck` builds a script and runs ShellCheck's checker on it. The script is a `#!` line with the stage's shell, an `export NAME=1` line per `ARG` and `ENV` name, then the `RUN` text.

- **The shell is `/bin/sh` by default.** Bash syntax is then a finding: `SC3010`, "In POSIX sh, [[ ]] is undefined." Three things change it:
  - a `SHELL` instruction
  - a `# hadolint shell=` comment
  - a heredoc fed to `bash`, `ksh`, `ash` or `dash` (`RUN <<EOF bash`)
- **A `RUN` in exec form** (a JSON array) gets the `DL` rules and no ShellCheck.
- **An `SC` finding carries the line of the `RUN` keyword**, however long the command.
- **An `SC` finding keeps ShellCheck's level** (`SC2086` is `info`).
- **`ignored`, `override` and the ignore comments** take `SC` codes too.

## A bad Dockerfile and a fixed one

Eight lines are enough for ten findings:

```dockerfile
FROM alpine
ARG SCRATCH
ADD server.js /app/
RUN apk add nodejs curl sudo
RUN curl -fsSL https://example.com/tool.tar.gz | sudo tar -xz -C /opt
RUN rm -rf $SCRATCH/*
USER root
CMD node /app/server.js
```

Run for this post, with `fold` wrapping the long lines:

```text
$ hadolint --no-color Dockerfile | fold -s -w 88
Dockerfile:1 DL3006 warning: Always tag the version of an image explicitly
Dockerfile:3 DL3020 error: Use COPY instead of ADD for files and folders
Dockerfile:4 DL3018 warning: Pin versions in apk add. Instead of `apk add <package>` 
use `apk add <package>=<version>`
Dockerfile:4 DL3019 info: Use the `--no-cache` switch to avoid the need to use 
`--update` and remove `/var/cache/apk/*` when done installing packages
Dockerfile:5 DL3004 error: Do not use sudo as it leads to unpredictable behavior. Use a 
tool like gosu to enforce root
Dockerfile:5 DL4006 warning: Set the SHELL option -o pipefail before RUN with a pipe in 
it. If you are using /bin/sh in an alpine image or if your shell is symlinked to 
busybox then consider explicitly setting your SHELL to /bin/ash, or disable this check
Dockerfile:6 SC2115 warning: Use "${var:?}" to ensure this never expands to /* .
Dockerfile:7 DL3002 warning: Last USER should not be root
Dockerfile:7 DL3066 info: Non-numeric user-id may not be resolvable by host system
Dockerfile:8 DL3025 warning: Use arguments JSON notation for CMD and ENTRYPOINT 
arguments
$ echo "${PIPESTATUS[0]}"
1
```

Line 6 is ShellCheck's: with `SCRATCH` unset, the command is `rm -rf /*`.

The fixed file:

```dockerfile
FROM alpine:3.24
SHELL ["/bin/ash", "-o", "pipefail", "-c"]
# Versions come from the build: --build-arg NODEJS_VERSION=... and so on.
ARG NODEJS_VERSION
ARG CURL_VERSION
ARG SCRATCH=/tmp/build
COPY server.js /app/
RUN apk add --no-cache "nodejs=${NODEJS_VERSION}" "curl=${CURL_VERSION}" \
 && curl -fsSL https://example.com/tool.tar.gz | tar -xz -C /opt \
 && rm -rf "${SCRATCH:?}"/*
USER 10001:10001
CMD ["node", "/app/server.js"]
```

The same command prints nothing and exits 0. One change answers each code:

- `DL3006`: the tag `3.24`.
- `DL3020`: `COPY`.
- `DL3018`: a version after `=`.
- `DL3019`: `--no-cache`.
- `DL3004`: no `sudo`.
- `DL4006`: the `SHELL` line.
- `SC2115`: `"${SCRATCH:?}"`.
- `DL3002`, `DL3066`: `USER 10001:10001`.
- `DL3025`: `CMD` as a JSON array.

The file still pipes a download into `tar` unverified: no rule asks for a checksum.

## The rules that matter for security

The [README](https://github.com/hadolint/hadolint/blob/v2.18.0/README.md#rules) links each of the 74 `DL` rules to its wiki page, and some `SC` codes to ShellCheck's wiki. Each `DL` rule is one module, `src/Hadolint/Rule/<code>.hs`.

![Bar chart of Hadolint v2.18.0's 74 DL rules by default severity: 14 error, 46 warning, 11 info, 1 style and 2 ignore. At the default threshold the first three make the exit code 1. The style rule is printed and leaves it at 0. The ignore rules, DL1001 and DL3057, are not reported.](./images/hadolint-rules-by-severity.svg)

*Counted from `src/Hadolint/Rule/DL*.hs` at `v2.18.0`.*

- **The base image.**
  - `DL3006` fires on a `FROM` with no tag and no digest. `scratch`, an earlier stage's alias and a name that starts with a variable (`FROM ${BASE}`) pass.
  - `DL3007` fires on the literal tag `latest`. `FROM ubuntu:${TAG}` passes whatever `TAG` holds.
  - No rule asks for a digest.
- **The user.**
  - `DL3002` fires when a stage's last `USER` is `root` or `0`, with or without a group. It checks build stages too.
  - `DL3066` checks the last stage only. It fires when the user part of the last `USER` is not all digits, the case the kubelet refuses above.
  - A stage with no `USER` gets no finding from either rule.
- **A user set from a variable.** `ARG RUN_AS=root` with `USER ${RUN_AS}` prints nothing.
  - `DL3002` expands a variable from `ENV` lines only, those of an earlier stage it builds on included.
  - `DL3066` passes any user that names a declared `ARG` or `ENV`.
- **`sudo`.** `DL3004` fires when `sudo` is a command in a `RUN`.
- **`ADD`.** `DL3020` fires on an `ADD` whose source is neither a URL nor a file with an archive extension. An `ADD` from a URL passes without `--checksum`.
- **Pipes.** `DL4006` fires on a `RUN` with a pipe.
  - A `SHELL` instruction that sets `-o pipefail` for `bash`, `zsh` or `ash` turns it off.
  - `set -o pipefail &&` inside an ordinary `RUN` does not.
  - `set -o pipefail` in a heredoc fed to `bash`, `zsh`, `ash` or `ksh` does, if it comes before the first pipe.
- **Unpinned packages.** `DL3008` (`apt-get`), `DL3013` (`pip`), `DL3016` (`npm`), `DL3018` (`apk`) and eight more of the kind are warnings. `DL3018` passes any package argument that contains `=`, `~`, `>` or `<`.
- **Secrets.** `DL3064` compares the name of an `ARG` or `ENV` variable with 40 names and eight substrings such as `token`. A name that ends in `_FILE` passes. It never reads the value.

## Configuration and ignore comments

Hadolint reads its settings from three sources, in this order ([`app/Main.hs`](https://github.com/hadolint/hadolint/blob/v2.18.0/app/Main.hs)):

1. environment variables (`HADOLINT_IGNORE`, `HADOLINT_FAILURE_THRESHOLD`, `HADOLINT_TRUSTED_REGISTRIES` and others)
2. one configuration file
3. flags

For a single value the later source wins. Lists are joined. The help text of `--ignore` says the opposite ("If present, the ignore list in the config file is ignored"), but in a run both lists applied.

Without `--config`, Hadolint uses the first of these that exists, `.yaml` before `.yml` in each place:

- `.hadolint.yaml` in the current directory
- `hadolint.yaml` in `$XDG_CONFIG_HOME`, or in `~/.config`
- `hadolint.yaml` or `config.yaml` in `~/.hadolint/`
- `~/.hadolint.yaml`

This file loads as written:

```yaml
failure-threshold: warning
ignored:
  - DL3019
override:
  error:
    - DL3002
    - DL3066
trustedRegistries:
  - registry.example.com
  - "*.gcr.io"
```

- **`override`** has the lists `error`, `warning`, `info` and `style`. A code in two lists takes the higher severity.
- **`trustedRegistries`** turns on `DL3026`, an error.
  - It checks `FROM`, `COPY --from=<image>` and the `from=` of a `RUN --mount`.
  - An entry has to equal the registry, port included.
  - A `*` at either end of an entry stands for the rest: `*.gcr.io` allows `eu.gcr.io` and refuses `gcr.io`.
  - A name whose first part has no dot, such as `alpine` or `localhost/app`, needs `docker.io` or `hub.docker.com` in the list.
- **`label-schema`** turns on label checks (`DL3049` to `DL3056` and `DL3058`).
- **`strict-labels`** makes `DL3050` report any label not in the schema.

Comments in the Dockerfile do the rest:

```dockerfile
# hadolint global ignore=DL3059
FROM alpine:3.24 AS build
# hadolint ignore=DL3018,DL3019 # versions come from the lock file
RUN apk add nodejs
# hadolint stage ignore=DL3018
FROM alpine:3.24
RUN apk add --no-cache tini
```

- **`ignore=`** covers the line directly below it.
- **`global ignore=`** covers the file.
- **`stage ignore=`** covers a stage. It is in [`Pragma.hs`](https://github.com/hadolint/hadolint/blob/v2.18.0/src/Hadolint/Pragma.hs) and not in the README.
  - To cover a whole stage, put it directly above the `FROM`, with no blank line between. The `FROM` line itself is not covered.
  - Inside a stage it covers only what follows, starting two lines below the comment.

`disable-ignore-pragma` turns all three off.

## From a finding to the exit code

A CI job reads only the exit code, and five steps decide it. Ignore comments drop a finding first. The `override` lists then set its severity. The `ignored` list comes after both, so a code in `override` and in `ignored` is never printed.

![Flow from a finding to the exit code. A rule emits a finding with a default severity. 1: an ignore pragma covering the line drops it. 2: an override list replaces its severity, error winning over warning and info. 3: the ignored list, or the default severity ignore of DL1001 and DL3057, drops it. 4: the rest is printed. 5: at or above failure-threshold, info by default, the exit code is 1, otherwise 0. --no-fail and the formats codeclimate and codacy always exit 0. Otherwise a parse error exits 1 with no rule run.](./images/hadolint-finding-to-exit.svg)

*One finding, from the rule to the exit code.*

- **`failure-threshold`** (`-t`) defaults to `info`. `none` is the lowest threshold, not an off switch: a file with one `style` finding exits 0 by default and 1 with `-t none`.
- **`--no-fail`** and `HADOLINT_NOFAIL` exit 0 whatever is found, a parse error included.
- **The formats `codeclimate` and `codacy`** do the same. `gitlab_codeclimate` does not: it follows the threshold.
- **`--format`** (`-f`) takes `tty`, `json`, `checkstyle`, `codeclimate`, `gitlab_codeclimate`, `gnu`, `codacy`, `sonarqube`, `sarif` and `junit`.
  - `-f` and `-o` repeat and pair up in order: `-f sarif -o hadolint.sarif -f tty` writes the file and prints the findings.
  - `tty`, the default, colors its output in a pipe too, unless `--no-color` or `NO_COLOR` is set.

## In production

Hadolint has no server side: it runs where the Dockerfile is.

**Install.** The [release](https://github.com/hadolint/hadolint/releases/tag/v2.18.0) has one binary per platform and a `checksums.sha256` file. The images `hadolint/hadolint` and `ghcr.io/hadolint/hadolint` are built `FROM scratch` and lint standard input; the `-debian` and `-alpine` tags add a shell.

**Where it runs.** [`docs/INTEGRATION.md`](https://github.com/hadolint/hadolint/blob/v2.18.0/docs/INTEGRATION.md) covers editors, CI systems and pre-commit, where the `hadolint-docker` hook names its image without a tag.

**The configuration that matters.** Commit `.hadolint.yaml` at the repository root and run the job from there, or pass `--config`: the lookup starts in the current directory, not next to the Dockerfile. Choose `failure-threshold` on purpose: the default fails a build on `info` advice such as `DL3059`.

**What it costs.** The Linux binary is 52 MB, needs no daemon and made no network call in a traced run. The larger cost is triage: 46 of the 74 rules are warnings.

**What it cannot do.** Hadolint never reads the image. It does not know what the base image contains, whether a tag exists, which user an image without `USER` runs as or what a `RUN` installs. `nodejs=${NODEJS_VERSION}` satisfies `DL3018` with no value behind it. Scanning the built image for known vulnerabilities is Trivy's job ([Inside Trivy](/blog/inside-trivy/)).

## When it does not work

The symptoms below come from reading the source and the documentation at the versions named. Those marked "run" were reproduced with the release binary in a Linux container. None was reproduced on a cluster.

```bash
# The configuration file used and the merged settings, on standard error
hadolint --verbose Dockerfile

# Findings as JSON: a parse error has the code DL1000
hadolint --format json Dockerfile

# The exit code of hadolint, not of the last command in the pipe (Bash)
hadolint --no-color Dockerfile | tee hadolint.txt; echo "${PIPESTATUS[0]}"
```

- **A parse error instead of findings.**
  - The line reads `<file>:<line>:<column> unexpected ...`. The exit code is 1 and no rule ran (run).
  - `RUN --mount` and ten of eleven heredoc forms parse at `v2.18.0` (run).
  - The eleventh is a `<<-EOF` heredoc with a tab before the closing marker. The [Dockerfile reference](https://github.com/moby/buildkit/blob/dockerfile/1.29.0/frontend/dockerfile/docs/reference.md#here-documents) allows the tab, and Hadolint wants the marker in column 1. Its error names the first body line, not the marker (run).
- **`SC2215` on a `RUN` with a flag.**
  - The parser knows `--mount`, `--network` and `--security`. It reads `--device=...` as the start of the command, and ShellCheck reports the flag (run).
- **`SC1071` or `SC1072` on every `RUN`.**
  - `SC1072` on a Windows image: with no `SHELL` instruction, PowerShell is read as `/bin/sh`. Add the comment `# hadolint shell=powershell` (run).
  - A `SHELL` that names `pwsh`, `powershell` or `cmd` also switches ShellCheck off (run with `pwsh`).
  - `SC1071` on another interpreter, such as `fish`: ShellCheck does not support it, and a pipe adds `DL4006`. Put `# hadolint stage ignore=SC1071,DL4006` directly above the `FROM` (run).
- **A finding that is wrong for this file.**
  - `DL3064` fires on `ENV DB_USERNAME=app`: the name contains `username` (run). If the variable holds a path, end its name in `_FILE` (run).
  - Put `# hadolint ignore=<code>` on the line above. A blank line between the two cancels it (run).
- **The configuration has no effect.**
  - A file that does not parse is reported on standard error, and the run continues without it. Only environment variables and flags apply (run).
  - `trustedRegistries: docker.io` is such a file: the README's schema allows a string, and the parser fails with `expected !!seq instead of !!str` (run).
  - A misspelled key, such as `trusted-registries`, is skipped without a message (run).

## Where each reader goes next

The next step depends on who owns the Dockerfile.

- **Platform teams.** Commit one `.hadolint.yaml`, raise the rules worth blocking on to `error`, set `failure-threshold: error` and list the registries. Then scan what the Dockerfile produces: [Inside Trivy](/blog/inside-trivy/#in-production).
- **CKS candidates.** Practice reading a finding down to its rule module and fixing the Dockerfile without an ignore comment. Then move to the first tool the curriculum line names: [Inside Kubesec](/blog/inside-kubesec/).
- **Application teams.** Look the code up on the wiki and fix the line, or ignore it with a reason in the comment. For what the built image contains, read [Inside Trivy](/blog/inside-trivy/).

The names in this post were checked against Hadolint `v2.18.0`, `language-docker` `v16.0.2`, the Dockerfile reference at `dockerfile/1.29.0` of `moby/buildkit` and Kubernetes `v1.37.4` on 2026-12-28. Nothing here was run on a Kubernetes cluster for this post. The release's `hadolint-linux-x86_64` binary, which matches the project's `checksums.sha256` and links ShellCheck 0.12.0, was run in a Linux container on files written for this post. If Hadolint behaves differently from what is described, I'd like to hear about it in an issue on [`hadolint/hadolint`](https://github.com/hadolint/hadolint/issues).
