---
title: "Inside the kubelet credential provider"
description: "How the kubelet gets credentials for a cloud's private registry: the two flags, the config file, the exec protocol and its cache, the order credentials are tried in, what the AWS, Azure and GCP plugins do, service account tokens for image pulls, and what to check when pods sit in ImagePullBackOff."
pubDate: 2026-12-24T05:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 7
---

A cluster built by hand on cloud VMs runs public images and fails on the first private one. The container sits in `ErrImagePull`, then `ImagePullBackOff`, on every Node. The same manifest pulls the same image on the cloud's managed service. The registry is reachable, and the pull arrived there with no credentials. containerd `v2.4.4` words a refused authorization like this:

```text
pull access denied, repository does not exist or may require authorization
```

The manifest is fine. The kubelet has no code that can get a token from a cloud's registry. The built-in AWS provider was removed in v1.27 ([#116329](https://github.com/kubernetes/kubernetes/pull/116329)) and the last built-in one, for GCP, in v1.31 ([#124519](https://github.com/kubernetes/kubernetes/pull/124519)).

What replaced them is the kubelet credential provider. It is a binary per cloud that the kubelet runs when it needs registry credentials. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) places it among the other components a builder adds to upstream Kubernetes. This post opens it up, for three readers:

- **Platform teams** whose Nodes have to pull from ECR, ACR or Artifact Registry without a pull secret in every namespace.
- **Neoclouds** that run a registry of their own and need their Nodes to authenticate to it.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who know one cloud's plugin and want the kubelet's half of the contract.

Everything below was read from `k8s.io/kubernetes` `v1.38.0`, `k8s.io/kubelet` `v0.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904` and containerd `v2.4.4`.

## Where it came from

[KEP-2133](https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/2133-kubelet-credential-providers) starts from a kubelet with "three built-in implementations of the kubelet credential provider for ACR (Azure Container Registry), ECR (Elastic Container Registry), and GCR (Google Container Registry)". Its motivation is "to remove built-in functionality that favors any specific cloud provider". The plugin mechanism was alpha in v1.20, beta in v1.24 and stable in v1.26.

Ownership is split. In [`sigs.yaml`](https://github.com/kubernetes/community/blob/master/sigs.yaml) the kubelet is a SIG Node subproject, and KEP-2133 is owned by SIG Node with SIG Auth and SIG Cloud Provider participating. The plugins live in `cloud-provider-aws`, `cloud-provider-azure` and `cloud-provider-gcp`, which `sigs.yaml` lists under SIG Cloud Provider's `provider-aws`, `provider-azure` and `provider-gcp` subprojects. No `sigs.yaml` entry is named for credential providers, and the `OWNERS` file of `pkg/credentialprovider` carries the `sig/auth` label.

## What sits on a Node

Everything the mechanism needs is on the Node: two kubelet flags, a config file, a directory with the plugin binary, and a cache in the kubelet's memory. No API object is involved.

![Anatomy of a Node. The kubelet has two flags, --image-credential-provider-config and --image-credential-provider-bin-dir, and an in-memory credential cache. It reads the config file at start, runs the plugin binary from the bin dir on a cache miss, and passes credentials to the container runtime in the CRI PullImage call. Three arrows leave the Node: the plugin calls the cloud's token API as the Node's identity, the runtime pulls from the registry, and with tokenAttributes the kubelet asks kube-apiserver for a service account token.](./images/credprov-node-anatomy.svg)

*What bootstrap puts on a Node, and the three connections that leave it.*

- **`--image-credential-provider-config`** is the path of a `CredentialProviderConfig` file. Since v1.34 it can be a directory, and the kubelet merges the `.json`, `.yaml` and `.yml` files in it in lexical order.
- **`--image-credential-provider-bin-dir`** is the directory holding the plugin binaries.

Neither flag has a default, and neither has a field in `KubeletConfiguration`. With `kubeadm` they go into `kubeletExtraArgs` (the paths are examples):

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

The kubelet reads both once, at start. If the directory is missing, the file does not decode, or a binary named in the file is not in the directory, the kubelet logs `Failed to register CRI auth plugins` and exits with status 1. A typo in this file costs the whole Node, not only its private pulls. Since v1.32 the file is decoded strictly, so an unknown field is an error too.

Both have to be right before the kubelet's first start, so they belong in the node image or the bootstrap script. [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) covers where that bootstrap data comes from.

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

`cloud-provider-azure` ships its own example under `examples/out-of-tree/`:

```yaml
kind: CredentialProviderConfig
apiVersion: kubelet.config.k8s.io/v1
providers:
- name: acr-credential-provider
  apiVersion: credentialprovider.kubelet.k8s.io/v1
  defaultCacheDuration: 10m
  matchImages:
  - "*.azurecr.io"
  - "*.azurecr.cn"
  - "*.azurecr.de"
  - "*.azurecr.us"
  - "*.*.geo.azurecr.io"
  - "*.*.geo.azurecr.cn"
  - "*.*.geo.azurecr.de"
  - "*.*.geo.azurecr.us"
  - "mcr.microsoft.com"
  args:
  - /etc/kubernetes/azure.json
  - --registry-mirror=mcr.microsoft.com:xxx.azurecr.io
```

- **`name`** is the file name of the binary in the bin dir. It is unique in the file and cannot contain `/` or a space.
- **`matchImages`** decides whether the plugin is run at all for an image.
- **`defaultCacheDuration`** is required. The kubelet uses it when a response carries no `cacheDuration`.
- **`apiVersion`** is the version of the request the kubelet writes, and the response has to come back in the same one. `v1.38.0` still accepts `v1alpha1` and `v1beta1` of that API here.
- **`args`** and **`env`** go to the binary. `env` is added to the kubelet's own environment.
- **`tokenAttributes`** switches the provider to service account tokens, covered further down.

A `matchImages` pattern is a registry host with an optional port and path. The rules are in `URLsMatch` in `pkg/credentialprovider/keyring.go`:

- A `*` matches inside one DNS label. The pattern and the image host need the same number of labels, which is why the Azure file lists `*.*.geo.azurecr.io` next to `*.azurecr.io`.
- The pattern's path has to be a prefix of the image's path. Globs do not work in a path or a port.
- The ports have to be equal. A pattern without a port does not match an image that names one.

## One pull, step by step

The kubelet asks for credentials only when it is about to pull, and the plugin is a process that lives for one request.

![Sequence diagram of one image pull. The kubelet finds that the image matches a matchImages pattern and misses its cache. It runs the plugin with a CredentialProviderRequest on stdin. The plugin calls the cloud's token API as the Node's identity, gets a short-lived token and writes a CredentialProviderResponse to stdout. The kubelet caches the auth under the cacheKeyType for the cacheDuration, then calls CRI PullImage with the image and the auth. The runtime pulls from the registry with the username and password and returns the image ref.](./images/credprov-pull-sequence.svg)

*One pull of a private image on a Node whose cache is empty.*

The kubelet strips the tag or digest and matches the repository name against every provider's `matchImages`. On a match with nothing cached it runs `<bin-dir>/<name>` with `args` and writes this to its stdin:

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
- **`cacheKeyType`** is `Image`, `Registry` or `Global`. It names what the entry is cached under: the repository, the registry host, or everything this provider matches. Any other value makes the kubelet reject the response.
- **`cacheDuration`** is how long the kubelet keeps the entry. When it is absent the kubelet uses `defaultCacheDuration`. `0` means do not cache.

The kubelet then passes the username and password to the runtime as the `auth` argument of CRI `PullImage`. The plugin never talks to the registry, and the runtime never talks to the plugin.

## The cache, and what a failure costs

Each provider has its own cache in the kubelet's memory, so a kubelet restart empties it. A lookup tries the image, then its registry host, then the global key, and skips entries past their expiry. Concurrent pulls of the same image share one run of the plugin.

The kubelet gives a plugin one minute. The source calls it "a catch-all timeout", and no field changes it.

A non-zero exit, a timeout, a response in another `apiVersion` and an invalid `cacheKeyType` all end the same way. The kubelet logs `Failed to provide credentials for image` and continues with whatever other credentials it has. For a non-zero exit or a timeout the line includes the plugin's stderr, and an error counter goes up. With no other credential, the runtime pulls anonymously and the registry refuses. The pod waits in the image pull back-off (10s, doubling to 300s) and the next attempt runs the plugin again. Errors are not cached.

## Which credentials are tried first

The plugin is one of three sources, and `pkg/kubelet/images` puts them in a fixed order:

1. The pod's `imagePullSecrets`. Pull secrets set on a service account land here too, because the API server copies them into `spec.imagePullSecrets` when the pod is created.
2. A Docker `config.json` on the Node, which the kubelet looks for in its root directory (`--root-dir`, default `/var/lib/kubelet`) among other places.
3. The plugins. When two providers return the same `auth` key, the one listed first in the config is tried first.

The kubelet collects all of them first, then calls `PullImage` once per credential and stops at the first pull that works. The plugin is therefore run even for a pod that has a working pull secret.

With no credential from any source, the kubelet calls `PullImage` without `auth`, and the runtime falls back to its own registry config. The CRI docs of containerd give the precedence: "auth config passed by CRI takes precedence over this config".

One image never takes this path. containerd pulls the sandbox (pause) image itself while it creates the pod sandbox, with no `auth` from the kubelet. In `v2.4.4` that is `ensurePauseImageExists`, and the image name comes from `pinned_images.sandbox` in the containerd config. A pause image mirrored into a private registry needs credentials in that config, or has to be on the node image already.

Every other image a Node pulls from the cloud's registry depends on the plugin. That includes a [cloud controller manager](/blog/inside-the-cloud-controller-manager/) image kept there, before any Node is initialized, and the pods of the [CSI driver](/blog/inside-a-csi-driver/) and the [autoscaler](/blog/inside-cluster-autoscaler-and-karpenter/). The plugin needs no CCM. It authenticates as the VM and never reads the `spec.providerID` the CCM writes.

## What each cloud's plugin does

The three plugins differ in where the identity comes from and how long they let the kubelet cache.

- **AWS, `ecr-credential-provider`.** It uses the AWS SDK credential chain, which on EC2 means the instance role from IMDS. It calls `ecr:GetAuthorizationToken` in the region parsed from the image host. `--ecr-private-token-type=global-token` switches private registries to `signin:CreateBearerToken`. The response is keyed `Registry`, with a `cacheDuration` of half the token's remaining life.
- **Azure, `acr-credential-provider`.** It takes the cloud config file (`azure.json`) as its one positional argument. With `useManagedIdentityExtension` it gets a token for the managed identity and exchanges it at the registry for an ACR refresh token. Without it, it returns the service principal from the file as username and password. The response is keyed `Registry` and cached for 60 minutes.
- **GCP, `auth-provider-gcp`.** It needs the subcommand `get-credentials` in `args`. The default `--authFlow=gcr` reads an access token for the VM's service account from the metadata server and returns it with the username `_token` for `gcr.io`, `*.gcr.io`, `*.pkg.dev` and `container.cloud.google.com`. It returns `cacheDuration: 0` unless `KUBE_SIDECAR_CACHE_DURATION` is set in `env`, so by default it runs on every pull. The repo ships no example config.
- **OCI.** `oci-cloud-controller-manager` `v1.36.0` has no credential provider under `cmd/`.

## Service account tokens instead of the Node's identity

With the configs above, every pod on a Node pulls with the Node's identity. [KEP-4412](https://github.com/kubernetes/enhancements/tree/master/keps/sig-auth/4412-projected-service-account-tokens-for-kubelet-image-credential-providers), owned by SIG Auth, states the consequence: "any pod running on that node can access those images".

The KEP adds `tokenAttributes` to a provider entry. An entry for the ECR plugin could add:

```yaml
  tokenAttributes:
    serviceAccountTokenAudience: <audience the cloud's token service expects>
    cacheType: ServiceAccount
    requireServiceAccount: true
    requiredServiceAccountAnnotationKeys:
    - eks.amazonaws.com/ecr-role-arn
```

The kubelet then requests a token for the pod's service account, bound to the pod and issued for that audience. It adds two fields to the request: `serviceAccountToken`, and `serviceAccountAnnotations` with the listed keys. The plugin exchanges the token for registry credentials that belong to the workload. `ecr-credential-provider` calls STS `AssumeRoleWithWebIdentity` with the role from that annotation. The ACR plugin reads `kubernetes.azure.com/acr-client-id` and `kubernetes.azure.com/acr-tenant-id`. `auth-provider-gcp` needs `--identity-provider` and the annotation `iam.gke.io/enable-wi-image-pull`.

- **Opt-in per workload.** When a key in `requiredServiceAccountAnnotationKeys` is missing from the service account, the kubelet does not run the plugin for that pod.
- **The cache gets a second dimension.** With `cacheType: ServiceAccount` an entry is keyed by the service account's namespace, name, UID and the annotations passed. `Token` adds a hash of the token.
- **The API server has to allow the audience.** With `ServiceAccountNodeAudienceRestriction` (beta, on by default since v1.33) and the `NodeRestriction` admission plugin, a kubelet can request tokens only for audiences the pod spec references. For this one, `system:nodes` needs an RBAC rule with the verb `request-serviceaccounts-token-audience` on the audience.

The feature gate is on the kubelet:

```text
KubeletServiceAccountTokenForCredentialProviders
```

It was alpha in v1.33 and has been beta and on by default since v1.34. It is still beta in `v1.38.0`, and the KEP's history records that GA moved from v1.38 to v1.39. With the gate off, a config that sets `tokenAttributes` fails validation and the kubelet does not start.

A related gate covers images already on disk. `KubeletEnsureSecretPulledImages` ([KEP-2535](https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/2535-ensure-secret-pulled-images), beta and on by default since v1.35) makes the kubelet record which credential pulled an image. A Node-wide credential leaves the image usable by every pod on the Node. A service account token ties it to that service account.

## What a neocloud writes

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

The types are in `k8s.io/kubelet`, package `pkg/apis/credentialprovider/v1`. Three rules come from the kubelet's side:

- **Only the response goes to stdout, within one minute.** Logs go to stderr, which the kubelet prints when the plugin fails.
- **Exit non-zero on failure.** An empty `auth` with a valid `cacheKeyType` and exit 0 is an answer, and the kubelet caches it.
- **Return a `cacheDuration` shorter than the token's life.** Nothing evicts a cached entry early.

The rest is distribution. The binary and the config have to be on every Node before the kubelet starts, so the node image and the Cluster API bootstrap template carry them.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# Is the kubelet running with both flags?
ps -o args= -C kubelet | tr ' ' '\n' | grep image-credential-provider

# What did registration or the plugin report? (systemd hosts)
journalctl -u kubelet | grep -E 'CRI auth plugins|provide credentials for image'
```

- **The kubelet does not start after a change to the config.** The log has `Failed to register CRI auth plugins`, and the error names the cause: the bin dir or a binary "did not exist", or the config failed validation. The Azure Makefile builds its binary as `azure-acr-credential-provider` while the example config says `name: acr-credential-provider`, so one of the two has to change.
- **`ImagePullBackOff`, and no plugin line in the kubelet log.** No `matchImages` pattern matched, so the plugin never ran. The kubelet logs nothing for a non-match. Count the DNS labels and look for a port. The same silence follows an `auth` key that does not match the image.
- **`ImagePullBackOff`, with `Failed to provide credentials for image`.** The plugin failed. The error holds its stderr after `exit status 1`, or `context deadline exceeded` after the one-minute timeout. A VM without a role that may read the registry ends here.
- **A wrong `apiVersion`.** In the config, the kubelet refuses to start. In a response, the error says the response `did not match expected apiVersion`. The AWS and Azure plugins accept only `v1` requests and answer anything else with `group version ... is not supported`.
- **Pulls work, fail some hours later, then work again.** An entry outlived its token: `cacheDuration` or `defaultCacheDuration` is longer than the token's life. A failed pull does not evict the entry. Restarting the kubelet does.
- **A pod stays in `ContainerCreating` with `FailedCreatePodSandBox` events.** The sandbox image is in a private registry, and the plugin is not on that path.

The Pod's events carry the runtime's error verbatim: reason `Failed` with `Failed to pull image`, then `BackOff`. Three kubelet metrics cover the plugin:

```text
kubelet_credential_provider_plugin_errors_total{plugin_name}
kubelet_credential_provider_plugin_duration{plugin_name}
kubelet_credential_provider_config_info{hash}
```

The last one is a hash of the config the kubelet loaded, so a Node running an old file stands out in a fleet.

## Where each reader goes next

The kubelet's half is the same on every cloud. What is left to do depends on who owns the plugin and the node image.

- **Platform teams.** Take the plugin from the cloud's provider repo and bake it into the node image with its config. Set both flags through `kubeletExtraArgs`, which [Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/) covers.
- **Neoclouds.** Write the plugin once the registry issues tokens for a VM's identity, and ship it in the same image as the kubelet. The CCM comes next: [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/).
- **Hyperscaler engineers.** Read `pkg/credentialprovider/plugin/plugin.go` next to the service's own plugin, and follow KEP-4412 toward GA in v1.39. Two components whose images take this path are next: [Inside a CSI driver](/blog/inside-a-csi-driver/) and [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/).

The names in this post were checked against `k8s.io/kubernetes` `v1.38.0`, `k8s.io/kubelet` `v0.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904`, `oci-cloud-controller-manager` `v1.36.0`, containerd `v2.4.4` and the `master` branch of `kubernetes/enhancements` on 2026-12-24. Nothing here was run on a live cluster for this post. If a plugin behaves differently from what is described, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
