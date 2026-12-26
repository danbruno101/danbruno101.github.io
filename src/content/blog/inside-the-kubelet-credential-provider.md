---
title: "Inside the kubelet credential provider"
description: "How the kubelet gets credentials for a cloud's private registry: the two flags, the config file, the exec protocol and its cache, the order credentials are tried in, what the AWS, Azure and GCP plugins do, service account tokens for image pulls, and what to check when pods sit in ImagePullBackOff."
pubDate: 2026-12-24T05:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 7
---

A cluster built by hand on cloud VMs runs public images and fails on the first private one. The container sits in `ErrImagePull`, then `ImagePullBackOff`, on every Node. The same manifest pulls the same image on the cloud's managed service. The registry is reachable, and the pull arrived there with no credentials. containerd `v2.4.4` words a refused authorization like this:

```text
pull access denied, repository does not exist or may require authorization
```

The manifest is fine. The kubelet has no code that can get a token from a cloud's registry. The built-in AWS provider was removed in v1.27 ([#116329](https://github.com/kubernetes/kubernetes/pull/116329)) and the last built-in one, for GCP, in v1.31 ([#124519](https://github.com/kubernetes/kubernetes/pull/124519)).

What replaced them is the kubelet credential provider. It is a binary per cloud that the kubelet runs when it needs registry credentials. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) lists it under image pulls, next to the other components a builder adds to upstream Kubernetes. This post follows one pull through the kubelet, the plugin and the runtime, for three readers:

- **Platform teams** whose Nodes have to pull from ECR, ACR or Artifact Registry without a pull secret in every namespace.
- **Neoclouds** that run a registry of their own and need their Nodes to authenticate to it.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who know one cloud's plugin and want the kubelet's half of the contract.

Everything below was read from `k8s.io/kubernetes` `v1.38.0`, `k8s.io/kubelet` `v0.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904` and containerd `v2.4.4`.

## Where it came from

[KEP-2133](https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/2133-kubelet-credential-providers) added the plugin mechanism as part of an effort "to remove built-in functionality that favors any specific cloud provider". It was alpha in v1.20, beta in v1.24 and stable in v1.26.

Ownership is split, and the split decides where a bug goes. KEP-2133 is a SIG Node KEP. The kubelet's side is the package `pkg/credentialprovider`, whose `OWNERS` file carries the `sig/auth` label: a kubelet that mishandles a correct answer is an issue for `kubernetes/kubernetes`. The plugins live in `cloud-provider-aws`, `cloud-provider-azure` and `cloud-provider-gcp`, which [`sigs.yaml`](https://github.com/kubernetes/community/blob/master/sigs.yaml) lists under SIG Cloud Provider: a plugin that returns the wrong answer is an issue for that repository.

## What sits on a Node

In the default mode everything the mechanism needs is on the Node: two kubelet flags, a config file, a directory with the plugin binary, and a cache in the kubelet's memory. No API object is involved until a provider entry switches to service account tokens, further down.

![Anatomy of a Node. The kubelet has two flags, --image-credential-provider-config and --image-credential-provider-bin-dir, and an in-memory credential cache. It reads the config file at start, runs the plugin binary from the bin dir on a cache miss, and passes credentials to the container runtime in the CRI PullImage call. Three arrows leave the Node. The plugin calls the cloud's token API as the Node's identity. The runtime pulls from the registry. With tokenAttributes the kubelet reads the pod's ServiceAccount and requests a token for it from kube-apiserver.](./images/credprov-node-anatomy.svg)

*What bootstrap puts on a Node, and the three connections that leave it.*

- **`--image-credential-provider-config`** is the path of a `CredentialProviderConfig` file. Since v1.34 it can be a directory, and the kubelet merges the `.json`, `.yaml` and `.yml` files in it in lexical order.
- **`--image-credential-provider-bin-dir`** is the directory holding the plugin binaries.

Neither flag has a default or a field in `KubeletConfiguration`, so with `kubeadm` they travel in `kubeletExtraArgs`, which [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) covers. With example paths:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: JoinConfiguration
nodeRegistration:
  kubeletExtraArgs:
  - name: image-credential-provider-config
    value: /etc/kubernetes/credential-providers/config.yaml
  - name: image-credential-provider-bin-dir
    value: /usr/local/bin/credential-providers
```

The kubelet reads both once, at start, when either flag is set. The first check that fails makes it log `Failed to register CRI auth plugins` and exit with status 1. The common errors, in the order the checks run:

```text
plugin binary directory <dir> did not exist
credential provider config path is empty
unable to access path "<path>": ...
no configuration files found in directory "<path>"
error decoding config "<file>": strict decoding error: unknown field ...
duplicate provider name "<name>" found in configuration file(s)
failed to validate credential provider config: ...
plugin binary executable  did not exist
error inspecting binary executable : ...
```

Decoding has been strict since v1.32, so a misspelled field is fatal. The first two lines are also what one flag without the other produces. The second-to-last line has a blank where the path belongs in `v1.38.0`, so compare each `name` with the files in the bin dir. The last one is a file that is present but not executable.

A typo here costs the whole Node, not only its private pulls. Binary and config have to be right before the kubelet's first start, so they belong in the node image or the bootstrap data.

## The config file

The file holds one `providers` entry per plugin. This is the ECR entry from the [kubernetes.io task page](https://kubernetes.io/docs/tasks/administer-cluster/kubelet-credential-provider/):

```yaml
apiVersion: kubelet.config.k8s.io/v1
kind: CredentialProviderConfig
providers:
- name: ecr-credential-provider
  matchImages:
  - "*.dkr.ecr.*.amazonaws.com"
  - "*.dkr.ecr.*.amazonaws.com.cn"
  - "*.dkr.ecr-fips.*.amazonaws.com"
  - "*.dkr.ecr.us-iso-east-1.c2s.ic.gov"
  - "*.dkr.ecr.us-isob-east-1.sc2s.sgov.gov"
  defaultCacheDuration: "12h"
  apiVersion: credentialprovider.kubelet.k8s.io/v1
```

`cloud-provider-azure` ships its own example under `examples/out-of-tree/`. This copy leaves out six `matchImages` lines, the same two patterns for `.cn`, `.de` and `.us`:

```yaml
kind: CredentialProviderConfig
apiVersion: kubelet.config.k8s.io/v1
providers:
- name: acr-credential-provider
  apiVersion: credentialprovider.kubelet.k8s.io/v1
  defaultCacheDuration: 10m
  matchImages:
  - "*.azurecr.io"
  - "*.*.geo.azurecr.io"
  - "mcr.microsoft.com"
  args:
  - /etc/kubernetes/azure.json
  - --registry-mirror=mcr.microsoft.com:xxx.azurecr.io
```

- **`name`** is the file name of the binary in the bin dir. It is unique across the config and cannot contain `/` or a space.
- **`matchImages`** decides whether the plugin is run at all for an image.
- **`defaultCacheDuration`** is required. The kubelet uses it when a response carries no `cacheDuration`.
- **`apiVersion`** is the version of the request the kubelet writes, and the response has to come back in the same one. `v1.38.0` still accepts `v1alpha1` and `v1beta1` of that API here.
- **`args`** and **`env`** go to the binary. `env` is added to the kubelet's own environment.
- **`tokenAttributes`** switches the entry to service account tokens, covered further down.

A `matchImages` pattern is a registry host with an optional port and path. The rules are in `URLsMatch` in `pkg/credentialprovider/keyring.go`:

- A `*` matches inside one DNS label. The pattern and the image host need the same number of labels, which is why the Azure file lists `*.*.geo.azurecr.io` next to `*.azurecr.io`.
- The pattern's path has to be a prefix of the image's path, compared as a string: `registry.example.com/team` also matches `registry.example.com/team-b/app`, and a trailing `/` stops that. Globs do not work in a path or a port.
- The ports have to be equal. A pattern without a port does not match an image that names one.

## One pull, step by step

The kubelet asks for credentials only when it is about to pull, and the plugin is a process that lives for one request.

![Sequence diagram of one image pull. The kubelet finds that the image matches a matchImages pattern and misses its cache. It runs the plugin with a CredentialProviderRequest on stdin. The plugin calls the cloud's token API as the Node's identity, gets a short-lived token and writes a CredentialProviderResponse to stdout. The kubelet caches the auth under the cacheKeyType for the cacheDuration, then calls CRI PullImage with the image and the auth. The runtime pulls from the registry with the username and password and returns the image ref.](./images/credprov-pull-sequence.svg)

*One pull of a private image on a Node whose cache is empty.*

On a cache hit, steps 3 to 7 do not happen: the kubelet goes from the lookup to `PullImage`.

The kubelet strips the tag or digest and matches the repository name against every entry's `matchImages`. On a match with nothing cached it runs `<bin-dir>/<name>` with `args` and writes this to its stdin:

```json
{
  "apiVersion": "credentialprovider.kubelet.k8s.io/v1",
  "kind": "CredentialProviderRequest",
  "image": "123456789012.dkr.ecr.us-east-1.amazonaws.com/team/app"
}
```

The plugin answers on stdout. The values here are examples of what `ecr-credential-provider` returns:

```json
{
  "apiVersion": "credentialprovider.kubelet.k8s.io/v1",
  "kind": "CredentialProviderResponse",
  "cacheKeyType": "Registry",
  "cacheDuration": "6h0m0s",
  "auth": {
    "123456789012.dkr.ecr.us-east-1.amazonaws.com": {
      "username": "AWS",
      "password": "<token>"
    }
  }
}
```

- **`auth`** maps image patterns to a `username` and a `password`, the only two fields an entry has. The keys follow the `matchImages` rules, and the kubelet matches the image against them again. A key that does not match the image is dropped without a log line.
- **`cacheKeyType`** is `Image`, `Registry` or `Global`. It names what the entry is cached under: the repository, the registry host, or everything this entry matches. Any other value makes the kubelet reject the response.
- **`cacheDuration`** is how long the kubelet keeps the entry. When it is absent the kubelet uses `defaultCacheDuration`. `0` means do not cache.

The kubelet then passes the username and password to the runtime as the `auth` argument of CRI `PullImage`. The plugin never talks to the registry, and the runtime never talks to the plugin.

## The cache, and what a failure costs

Each provider entry has its own cache in the kubelet's memory, so a kubelet restart empties it. A lookup tries the image, then its registry host, then the global key, and skips entries past their expiry. Nothing else evicts an entry: a pull that fails with a cached credential leaves it in place.

Concurrent lookups for the same image share one run of the plugin. Lookups for different images do not, even when the answer would be cached per registry: the kubelet does not know the `cacheKeyType` until the plugin answers. A new Node that pulls twenty images from one registry at once can run the plugin twenty times.

The kubelet gives a plugin one minute. The source calls it "a catch-all timeout", and no field changes it.

The kubelet rejects an answer for a non-zero exit, a timeout, stdout that does not decode, another `apiVersion` or an invalid `cacheKeyType`. Each time it logs `Failed to provide credentials for image` and continues with whatever other credentials it has. Only a non-zero exit or a timeout adds the plugin's stderr to that line and moves the error counter.

With no other credential, the runtime pulls anonymously and the registry refuses. The pull then backs off (10s, doubling to 300s). The credential lookup does not: in each sync of the pod the kubelet resolves credentials from every source, and only then checks the back-off and returns `ImagePullBackOff` without calling the runtime. A failed sync is retried 10 to 15 seconds later, and failures are not cached. A failing plugin therefore runs about four to six times a minute for each container waiting on the image, with a log line each time. A plugin that hangs holds that pod's worker for the full minute.

## Which credentials are tried first

The plugin is one of three sources, and `pkg/kubelet/images` puts them in a fixed order:

1. The pod's `imagePullSecrets`. Pull secrets set on a service account land here too: when a pod sets none of its own, the `ServiceAccount` admission plugin copies the service account's into `spec.imagePullSecrets` at creation.
2. A Docker `config.json` on the Node, which the kubelet looks for in its root directory (`--root-dir`, default `/var/lib/kubelet`) among other places.
3. The plugins. When two provider entries return the same `auth` key, the one listed first in the config is tried first.

The kubelet collects all of them first, then calls `PullImage` once per credential and stops at the first pull that works. The plugin is therefore run even for a pod that has a working pull secret. Once it holds one credential the kubelet makes no anonymous attempt, so a stale cached token can also break public images on the same registry host.

With no credential from any source, the kubelet calls `PullImage` without `auth`, and the runtime falls back to its own registry config. The CRI docs of containerd give the precedence: "auth config passed by CRI takes precedence over this config".

## Which pulls take this path

One image never reaches those three sources. containerd pulls the sandbox (pause) image itself while it creates the pod sandbox, with no `auth` from the kubelet. In `v2.4.4` that is `ensurePauseImageExists`, and the image name comes from `pinned_images.sandbox` in the containerd config. A pause image mirrored into a private registry needs credentials in that config, or has to be on the node image already.

Every other image a Node pulls from the cloud's registry depends on the plugin. That includes a [cloud controller manager (CCM)](/blog/inside-the-cloud-controller-manager/) image kept there, before any Node is initialized, the [CNI plugin's DaemonSet](/blog/inside-pod-networking-on-a-cloud/), and the pods of the [CSI driver](/blog/inside-a-csi-driver/) and the [autoscaler](/blog/inside-cluster-autoscaler-and-karpenter/). The plugin itself needs no CCM: it authenticates as the VM and never reads `spec.providerID`.

## What each cloud's plugin does

The three plugins differ in where the identity comes from, what they let the kubelet cache, and how they fail. Each list ends with service account mode, which the next section explains.

`ecr-credential-provider`, from `cloud-provider-aws`:

- **Install.** No `args` are needed. Release binaries carry a suffix (`ecr-credential-provider-linux-amd64`), so rename the file or change `name`.
- **Identity.** The AWS SDK credential chain, which on EC2 means the instance role from IMDS. The role needs `ecr:GetAuthorizationToken` for the plugin, plus `ecr:BatchGetImage` and `ecr:GetDownloadUrlForLayer` for the pull. `--ecr-private-token-type=global-token` uses `signin:CreateBearerToken` instead.
- **Returns.** One `auth` key, the image's registry host, cached per `Registry` for half the token's remaining life.
- **On failure.** It exits non-zero.
- **Service account mode.** STS `AssumeRoleWithWebIdentity` with the role from the annotation `eks.amazonaws.com/ecr-role-arn`, then from `AWS_ECR_ROLE_ARN`. With neither it logs `no arn provided` and uses the Node's credentials. Listing the annotation in `requiredServiceAccountAnnotationKeys` makes the kubelet skip the plugin instead.

`acr-credential-provider`, from `cloud-provider-azure`:

- **Install.** The Makefile builds `azure-acr-credential-provider` while the example config says `name: acr-credential-provider`, so one of the two has to change. The one positional argument is the cloud config file (`azure.json`).
- **Identity.** With `useManagedIdentityExtension` in `azure.json`, a managed identity token, exchanged at the registry for an ACR refresh token. Without it, the service principal from the file as username and password.
- **Returns.** With a managed identity, the login server as `auth` key, plus `*.azurecr.*` with an empty username and password for anonymous pulls. Cached per `Registry` for 60 minutes.
- **On failure.** It exits non-zero. For an image that is neither on ACR nor mapped by `--registry-mirror` it exits 0 with an empty `auth` and `cacheDuration` 0. Listing `mcr.microsoft.com` without the mirror flag therefore runs the plugin on every lookup for nothing.
- **Service account mode.** It needs the annotations `kubernetes.azure.com/acr-client-id` and `kubernetes.azure.com/acr-tenant-id`, and exits non-zero without them.

`auth-provider-gcp`, from `cloud-provider-gcp`:

- **Install.** `args` has to hold the subcommand `get-credentials`. The repo ships no example config.
- **Identity.** With the default `--authFlow=gcr`, an access token for the VM's service account, read from the metadata server.
- **Returns.** The username `_token` under five `auth` keys: the image's registry host, `gcr.io`, `*.gcr.io`, `*.pkg.dev` and `container.cloud.google.com`. `cacheKeyType` is `Image` and `cacheDuration` is 0 unless `KUBE_SIDECAR_CACHE_TYPE` and `KUBE_SIDECAR_CACHE_DURATION` are set in `env`. By default the kubelet therefore runs it on every credential lookup, retry syncs included.
- **On failure.** When the metadata server or the token exchange fails, it logs to its own stderr, returns an empty `auth` and exits 0, so the kubelet log shows nothing.
- **Service account mode.** It needs `--identity-provider`, one of `--workload-pool` and `--project-id`, and the annotation `iam.gke.io/enable-wi-image-pull` set to `true`. After that opt-in there is no fallback to the Node's identity.

OCI has no plugin: `oci-cloud-controller-manager` `v1.36.0` has no credential provider under `cmd/`.

## Service account tokens instead of the Node's identity

With the configs above, every pod on a Node pulls with the Node's identity. [KEP-4412](https://github.com/kubernetes/enhancements/tree/master/keps/sig-auth/4412-projected-service-account-tokens-for-kubelet-image-credential-providers), owned by SIG Auth, states the consequence: "any pod running on that node can access those images".

The KEP adds `tokenAttributes` to a provider entry. The ECR entry from earlier gains:

```yaml
  tokenAttributes:
    serviceAccountTokenAudience: <audience>
    cacheType: ServiceAccount
    requireServiceAccount: true
    requiredServiceAccountAnnotationKeys:
    - eks.amazonaws.com/ecr-role-arn
```

`<audience>` is the value the cloud's token service expects, and `kube-apiserver` has to allow it. With `ServiceAccountNodeAudienceRestriction` (beta, on by default since v1.33) and the `NodeRestriction` admission plugin, a kubelet gets tokens only for audiences the pod spec references. For any other audience it needs the verb `request-serviceaccounts-token-audience` on a resource named after the audience. The cluster side is one annotated service account per workload and one rule, from the [node authorization page](https://kubernetes.io/docs/reference/access-authn-authz/node/):

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: app
  namespace: team-a
  annotations:
    eks.amazonaws.com/ecr-role-arn: <role ARN>
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: node-audience-registry
rules:
- verbs: ["request-serviceaccounts-token-audience"]
  apiGroups: [""]
  resources: ["<audience>"]
```

A `ClusterRoleBinding` gives the role to the group `system:nodes`. Without `resourceNames` the rule covers every service account.

On each lookup for a matching image, the kubelet now takes four steps before it looks in the cache:

1. It reads the pod's `ServiceAccount` from `kube-apiserver`: a `GET` on every lookup, cache hit or not.
2. It collects the listed annotations. When a required key is missing, the kubelet does not run the plugin for that pod and says so only at `--v=5`. That makes the annotation a per-workload opt-in.
3. It gets a token for the service account, bound to the pod and issued for the audience. A missing RBAC rule fails here: `kube-apiserver` answers `is not authorized to request tokens`, and the kubelet logs `Failed to provide credentials for image` with `failed to get service account token`.
4. It builds the cache key. With `cacheType: ServiceAccount` the key holds the service account's namespace, name, UID and the annotations passed, so pods of one service account share an entry. `Token` adds a hash of the token.

On a miss the request carries two more fields, `serviceAccountToken` and `serviceAccountAnnotations`, and the plugin exchanges the token for registry credentials that belong to the workload.

`requireServiceAccount: true` skips the plugin for a pod without a service account name. `false` runs it without a token, which static pods need, and cannot be combined with required annotation keys.

The feature gate is on the kubelet:

```text
KubeletServiceAccountTokenForCredentialProviders
```

It was alpha in v1.33 and has been beta and on by default since v1.34. It is still beta in `v1.38.0`, and the KEP's history records that GA moved from v1.38 to v1.39. With the gate off, a config that sets `tokenAttributes` fails validation and the kubelet does not start.

A related gate covers images already on disk. With `KubeletEnsureSecretPulledImages` ([KEP-2535](https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/2535-ensure-secret-pulled-images), beta and on by default since v1.35) the kubelet records which credential pulled an image. A Node-wide credential leaves the image usable by every pod on the Node. A service account token ties it to that service account, so a pod of another one pulls again with its own credentials.

## What a cloud has to write

A registry with static credentials needs no plugin: a pull secret or the Node's `config.json` covers it. A plugin is for a registry that hands out short-lived tokens for the VM's identity, and it is one small binary. This sketch follows `auth-provider-gcp`, which uses plain `encoding/json` and sets `apiVersion` and `kind` by hand. It was not compiled for this post.

```go
func main() {
	var req v1.CredentialProviderRequest
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	host, _, _ := strings.Cut(req.Image, "/")
	user, pass, ttl, err := tokenFor(host) // the cloud's token API
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	resp := v1.CredentialProviderResponse{
		CacheKeyType:  v1.RegistryPluginCacheKeyType,
		CacheDuration: &metav1.Duration{Duration: ttl / 2},
		Auth: map[string]v1.AuthConfig{
			host: {Username: user, Password: pass},
		},
	}
	resp.APIVersion = "credentialprovider.kubelet.k8s.io/v1"
	resp.Kind = "CredentialProviderResponse"
	json.NewEncoder(os.Stdout).Encode(resp)
}
```

The types are in `k8s.io/kubelet`, package `pkg/apis/credentialprovider/v1`. The kubelet's side sets four rules:

- **Only the response goes to stdout, within one minute.** The kubelet decodes stdout strictly, so a log line before the JSON, or an unknown field in it, is a failed answer. The decode error carries no detail, because the output may hold credentials. Logs go to stderr.
- **Exit status and `auth` give three answers.** Non-zero: the plugin could not answer, and the kubelet logs stderr and counts an error. Exit 0 with an empty `auth` and `cacheDuration: "0s"`: nothing for this image, ask again. Exit 0 with an empty `auth` and any other `cacheDuration`, or none: the kubelet caches "no credentials".
- **`auth` keys have to cover everything the cache key covers.** The kubelet stores the whole `auth` map under the image, the registry host or the global key. A `Registry` response keyed `registry.example.com/team-a` is served from the cache for `registry.example.com/team-b/app`, matches nothing, and the plugin does not run again until the entry expires. Key by host when caching by `Registry`.
- **Return a `cacheDuration` shorter than the token's life.** Nothing evicts a cached entry early.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

Four commands collect the evidence. The last one is the only way to read what the plugin says: the kubelet never logs a response, and it drops the stderr of a plugin that exits 0.

```bash
# Is the kubelet running with both flags?
ps -o args= -C kubelet | tr ' ' '\n' | grep image-credential-provider

# What did registration or the plugin report? (systemd hosts)
journalctl -u kubelet | grep -E 'CRI auth plugins|provide credentials for image'

# The runtime's last pull error, kept while the pull backs off
kubectl get pod <pod> -o \
  jsonpath='{.status.containerStatuses[*].state.waiting.message}'

# The plugin's own answer, run the way the kubelet runs it (as root).
# stdout holds a live token.
echo '{"apiVersion":"credentialprovider.kubelet.k8s.io/v1",
  "kind":"CredentialProviderRequest",
  "image":"<registry-host>/<repository>"}' |
  /usr/local/bin/credential-providers/<name> <args>; echo "exit=$?"
```

Pass the image without tag or digest, with the entry's `args` and `env`. A good answer exits 0 and prints one JSON object with the entry's `apiVersion`, a valid `cacheKeyType`, and an `auth` key that matches the image under the `matchImages` rules.

The runtime's error, the one the introduction quotes, is the first thing to read. The kubelet copies it verbatim into the pod's `Failed` event (`Failed to pull image`) and keeps it in the container's waiting message while the pull backs off. In containerd `v2.4.4` the wording says whether a credential reached the runtime, with one error for each credential the kubelet tried:

- **`no basic auth credentials` or `failed to fetch anonymous token`.** The runtime had no username and password for the registry. Nothing reached it, so the cause is on the Node.
- **`failed to fetch oauth token`.** The runtime sent a username and password to the registry's token service, which refused them. A credential arrived and is wrong or expired.
- **`server message:` and the registry's own error.** The runtime got a token and the registry refused the request made with it.

Four symptoms point at one place each:

- **The kubelet does not start after a config change.** The log has `Failed to register CRI auth plugins` and one of the errors under [What sits on a Node](#what-sits-on-a-node).
- **The kubelet log has `Failed to provide credentials for image`.** The error holds the plugin's stderr after `exit status 1`, `context deadline exceeded` after the one-minute timeout, or `did not match expected apiVersion` for a response in another version. The AWS and Azure plugins answer a request that is not `v1` with `group version ... is not supported`. A VM with no role, or a role that may not request a registry token, ends here.
- **Pulls work, fail some hours later, then work again.** A cached entry outlived its token: `cacheDuration` or `defaultCacheDuration` is too long.
- **A pod stays in `ContainerCreating` with `FailedCreatePodSandBox` events.** The sandbox image is in a private registry, and the plugin is not on that path. The same event with a CNI error is a different failure, which [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers.

The hard case is `ImagePullBackOff` with no plugin line in the kubelet log. Six paths end there, and at the default verbosity the kubelet logs none of them:

1. No `matchImages` pattern matched. Count the DNS labels and look for a port.
2. The plugin's `auth` key does not match the image.
3. The plugin exited 0 with an empty `auth`, as `auth-provider-gcp` does when the metadata server fails.
4. Service account mode skipped the plugin: a required annotation is missing, or the pod has no service account name.
5. A cache hit returned an entry that does not help this image: a stale token, or `auth` keys narrower than the cache key.
6. The plugin worked and the registry refused the credential. A role that can get a token but cannot read the repository ends here.

The by-hand run separates the first three, a kubelet restart clears the fifth, and the pod's `Failed` event shows the sixth. Three kubelet metrics, all at `ALPHA` stability, cover the plugin:

```text
kubelet_credential_provider_plugin_errors_total{plugin_name}
kubelet_credential_provider_plugin_duration{plugin_name}
kubelet_credential_provider_config_info{hash}
```

The duration metric is a histogram whose `_count` goes up on every run of the plugin, failed or not. A count that stays flat while a pod retries means the kubelet is not running the plugin. That is path 1 or 4, or a cache hit: path 5, and path 6 when the answer was cached. The `hash` label is a SHA-256 over every config file, each prefixed with its length, so it never equals a file's `sha256sum`. Compare it between Nodes instead: one running an old file stands out.

## Where each reader goes next

The kubelet's half ships in every release, so the work left over depends on who owns the plugin and the node image.

- **Platform teams.** Take the plugin from the cloud's provider repo and run it by hand once on a Node. The flags and the node image are in [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/).
- **Neoclouds.** Write the plugin once the registry issues tokens for a VM's identity. The next per-cloud code is the autoscaler's: [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/).
- **Hyperscaler engineers.** Read `pkg/credentialprovider/plugin/plugin.go` next to the service's own plugin, and follow KEP-4412 toward GA in v1.39. The same provider repos ship the CCM: [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).

The names in this post were checked against `k8s.io/kubernetes` `v1.38.0`, `k8s.io/kubelet` `v0.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904`, `oci-cloud-controller-manager` `v1.36.0`, containerd `v2.4.4` and the `master` branch of `kubernetes/enhancements` on 2026-12-26. Nothing here was run on a live cluster for this post. If a plugin behaves differently from what is described, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
