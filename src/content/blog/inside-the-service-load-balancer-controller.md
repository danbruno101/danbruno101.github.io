---
title: "Inside the service load balancer controller"
description: "How the cloud controller manager's service-lb-controller turns a Service of type LoadBalancer into a cloud load balancer: the LoadBalancer interface, one sync step by step, the two work queues, which Nodes become backends, how the AWS, Azure, GCP and OCI providers differ, what a new provider has to get right, and what to check when EXTERNAL-IP stays pending."
pubDate: 2026-12-24T09:00:00Z
updatedDate: 2026-12-26
series: "Upstream Kubernetes on a cloud"
seriesOrder: 3
---

A Service of `type: LoadBalancer` on a cluster with no cloud controller manager (CCM) shows `<pending>` under `EXTERNAL-IP` and stays that way. No binary built from `kubernetes/kubernetes` creates a load balancer, so nothing writes `status.loadBalancer`. The opposite failure is harder to spot. A Service that had a load balancer is deleted and sits in `Terminating`, because the controller that has to delete the cloud resource first is gone or failing.

Both failures belong to one controller: `service-lb-controller`, which runs inside the CCM. [The overview post](/blog/upstream-kubernetes-on-a-cloud/) shows where it sits among the components a cloud adds to upstream Kubernetes. This post follows its code path, for three readers:

- **Platform teams** running a CCM someone else wrote, who need to know why a Service has no address or the wrong backends.
- **Neoclouds** implementing the `LoadBalancer` interface for a cloud that has no provider yet.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who know their own provider's load balancer code and want the shared code path that calls it.

Everything below was read from `k8s.io/cloud-provider` `v0.38.0`, Kubernetes `v1.38.0` and the provider versions named in the provider section.

## One controller in the CCM binary

The Service controller is one of four shared controllers in the CCM, a binary with one leader at a time. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers the binary, `cloudprovider.Interface`, leader election and how to run it.

Its canonical name is `service-lb-controller`, its alias is `service`, and its code is `controllers/service` in `k8s.io/cloud-provider`. Three things decide whether it runs and what it touches:

- **It starts only if the CCM provider has load balancers.** `LoadBalancer()` on `cloudprovider.Interface` returns the implementation and a `bool`. On `false` the CCM logs "Failed to start service controller: the cloud provider does not support external load balancers" and carries on with the other controllers.
- **`--controllers=*,-service` switches it off**, for a cluster that hands every Service to another implementation.
- **It writes two fields.** One entry in `metadata.finalizers` and the whole of `status.loadBalancer`. Both go out as patches to `services/status` that never change `spec`, so the write permission it needs on Services is `patch` on `services/status`.

It creates no DNS record, and Ingress and Gateway API need their own controllers. Its events carry the source `service-controller`, which is the name to look for in `kubectl describe service`.

## The `LoadBalancer` interface

The controller reaches the cloud through one Go interface in `cloud.go`. A CCM provider implements five methods:

```go
type LoadBalancer interface {
	GetLoadBalancer(ctx context.Context, clusterName string,
		service *v1.Service) (status *v1.LoadBalancerStatus, exists bool, err error)
	GetLoadBalancerName(ctx context.Context, clusterName string,
		service *v1.Service) string
	EnsureLoadBalancer(ctx context.Context, clusterName string,
		service *v1.Service, nodes []*v1.Node) (*v1.LoadBalancerStatus, error)
	UpdateLoadBalancer(ctx context.Context, clusterName string,
		service *v1.Service, nodes []*v1.Node) error
	EnsureLoadBalancerDeleted(ctx context.Context, clusterName string,
		service *v1.Service) error
}
```

What the controller expects from each one:

- **`EnsureLoadBalancer`** creates the load balancer, or brings an existing one in line with the Service and the Node list. The controller calls it on every sync of a Service, so it has to be idempotent. A `nil` status with a `nil` error fails the sync with "service status returned by EnsureLoadBalancer is nil".
- **`UpdateLoadBalancer`** gets the same Service with a new Node list. The controller calls it when the Node set changed and the Service did not.
- **`EnsureLoadBalancerDeleted`** returns `nil` when the load balancer is gone, whether this call deleted it or it never existed. The interface comment gives the reason: a `Get` can report a load balancer missing while parts of it remain.
- **`GetLoadBalancer`** reports whether one exists. The controller calls it before a delete and after a failed `UpdateLoadBalancer`.
- **`GetLoadBalancerName`** is never called by the controller. Providers use it to derive the cloud resource's name.

The Service and the Nodes are read-only for the provider. `clusterName` is the CCM's `--cluster-name`.

Two error values change what the controller does next:

- **`cloudprovider.ImplementedElsewhere`** from `EnsureLoadBalancer` or `UpdateLoadBalancer` says another controller owns this Service. The sync ends with no error and no status write.
- **`api.RetryError`** from `EnsureLoadBalancer` asks for a retry after a fixed delay in place of exponential backoff. A provider returns `api.NewRetryError(msg, retryAfter)` while the cloud is still provisioning.

## One sync, step by step

Every sync starts from a Service key on a work queue and takes one of two paths: create or update, or tear down. Two functions choose. The first is `wantsLoadBalancer`:

```go
func wantsLoadBalancer(service *v1.Service) bool {
	// if LoadBalancerClass is set, the user does not want
	// the default cloud-provider Load Balancer
	return service.Spec.Type == v1.ServiceTypeLoadBalancer &&
		service.Spec.LoadBalancerClass == nil
}
```

The second, `needsCleanup`, is `true` when the Service holds the controller's finalizer and either has a deletion timestamp or is no longer `type: LoadBalancer`. The create or update path runs when the first is `true` and the second is `false`. Any other Service that reaches the queue is torn down.

![Decision flow of one sync, chosen by wantsLoadBalancer and needsCleanup. The create or update path records EnsuringLoadBalancer, adds the finalizer, lists Nodes through three predicates and calls EnsureLoadBalancer, which ends in a status patch, a SyncLoadBalancerFailed event with a retry, or ImplementedElsewhere. The tear down path calls GetLoadBalancer and EnsureLoadBalancerDeleted, removes the finalizer and empties the status. An error before the finalizer is removed leaves the Service Terminating.](./images/service-lb-sync-decision.svg)

*One pass of `syncLoadBalancerIfNeeded` in `controllers/service/controller.go`.*

**Create or update.** The controller records `EnsuringLoadBalancer`, then adds its finalizer before the first cloud call:

```yaml
metadata:
  finalizers:
  - service.kubernetes.io/load-balancer-cleanup
```

A Service deleted mid-creation therefore stays in the API until the cloud resource is gone. The controller then lists the Nodes, calls `EnsureLoadBalancer`, records `EnsuredLoadBalancer` and patches `status.loadBalancer` if it differs from what the Service already has.

**Tear down.** The controller calls `GetLoadBalancer`. If one exists it records `DeletingLoadBalancer` and calls `EnsureLoadBalancerDeleted`. Only after that does it remove the finalizer, which lets `kube-apiserver` delete the Service, and record `DeletedLoadBalancer`. The last step empties the status.

An error on either path produces the same event, `SyncLoadBalancerFailed`. Its message starts with "Error syncing load balancer:" and names the step. On the tear down path, three steps can fail with the finalizer still in place:

```text
failed to check if load balancer exists before cleanup
failed to delete load balancer
failed to remove load balancer cleanup finalizer
```

`DeleteLoadBalancerFailed` ("Error deleting load balancer:") is used only on an older path, for a Service already gone from the API when its key is synced.

## Who reconciles a Service

A Service can leave this controller at three levels. Its events, its finalizers and `spec.loadBalancerClass` show which.

- **The whole binary.** `--controllers=*,-service` is set, or the CCM provider's `LoadBalancer()` returns `false`. No Service gets an event or a finalizer from the CCM.
- **One Service, in the shared controller.** `spec.loadBalancerClass` is set, so `wantsLoadBalancer` is `false` and the provider is never called. The Service has no `service-controller` event and no `load-balancer-cleanup` finalizer. While the Service stays `type: LoadBalancer` the API rejects any change to the class, adding or removing it included (`may not change once set`), and wipes it when the type changes.
- **One Service, in the provider.** `EnsureLoadBalancer` returns `ImplementedElsewhere`. The Service has the `EnsuringLoadBalancer` event and the finalizer, then no `EnsuredLoadBalancer` and no status from this controller.

In all three, `EXTERNAL-IP` stays `<pending>` until another implementation writes the status.

AWS uses the last two. In `cloud-provider-aws`, the values `external` and `nlb-ip` of the `aws-load-balancer-type` annotation make every method step aside, with `ImplementedElsewhere` from the two that can return it. That hands the Service to [`aws-load-balancer-controller`](https://kubernetes-sigs.github.io/aws-load-balancer-controller/) (`v3.8.0` docs). Since `v2.5.0` that controller also ships a mutating webhook (chart value `enableServiceMutatorWebhook`) that sets `spec.loadBalancerClass`, by default to `service.k8s.aws/nlb`, on new Services of `type: LoadBalancer`. With the webhook on, a new Service never reaches the CCM and the CCM's annotations do nothing. The result is a Network Load Balancer, internal unless `aws-load-balancer-scheme` is `internet-facing`. Older Services stay with the CCM: the API will not add a class in place. Changing the type away and back lets one be set, but `needsCleanup` is then `true` and the CCM deletes its load balancer on the way.

Changing that annotation to `external` on a Service that already has a load balancer from the CCM strands it. `EnsureLoadBalancer` returns `ImplementedElsewhere` before it touches anything. On delete, `GetLoadBalancer` reports `exists=false`, `EnsureLoadBalancerDeleted` is never called, and the finalizer comes off.

On GCP, the annotation `cloud.google.com/l4-rbs: enabled` on a new external Service makes the provider return `ImplementedElsewhere`.

## What puts a Service on the queue

Not every Service update reaches the CCM provider. `needsUpdate` compares the old and new object and enqueues the Service only when one of these differs:

- Whether it wants a load balancer at all (`spec.type` and `spec.loadBalancerClass`).
- `spec.ports`: name, protocol, port, `nodePort`, `targetPort` and `appProtocol`.
- `spec.loadBalancerSourceRanges`, `spec.loadBalancerIP` and `spec.externalIPs`.
- `spec.externalTrafficPolicy` and `spec.healthCheckNodePort`.
- `spec.sessionAffinity` and `spec.sessionAffinityConfig`.
- The number of entries in `spec.ipFamilies`.
- `metadata.annotations`, compared as a whole map.
- `metadata.uid`.

Any annotation change triggers a full `EnsureLoadBalancer`, including a change to a key no provider reads. That makes an annotation the way to force a sync by hand. `spec.selector` and labels are not on the list.

Nothing re-ensures a load balancer on a timer. The Service handler gets a resync every 30s, but a resync hands it the same stored object as old and new, so `needsUpdate` is `false`. A listener deleted in the cloud console stays deleted until a field on the list changes, the CCM restarts or leadership moves. `--node-sync-period` cannot force a periodic pass: its deprecation message reads "This flag is currently no-op and will be deleted."

The resync does re-queue a Service for which `needsCleanup` is `true`. A Service stuck in `Terminating` is retried about every 30s, whatever its backoff says.

### Workers, retries and the Node queue

The controller has two queues with separate workers.

![Two columns. Left: Service events feed the Service queue, whose workers, one by default, call EnsureLoadBalancer or EnsureLoadBalancerDeleted. Right: Node events feed the Node queue, whose single worker calls UpdateLoadBalancer for every cached Service whose Node set changed. A dashed arrow shows a failed update going back to the Service queue. No lock ties the two columns together.](./images/service-lb-two-queues.svg)

*A failed `UpdateLoadBalancer` comes back as a full `EnsureLoadBalancer`.*

**The Service queue** has `--concurrent-service-syncs` workers, 1 by default, and a worker is held for the whole provider call. With the default, an `EnsureLoadBalancer` that blocks for minutes while the cloud provisions holds up every Service behind it, deletions included. A failed sync returns to the queue with a per-Service backoff that starts at 5s and doubles up to 300s.

A CCM start refills that queue. The informer delivers each existing Service as an add, so a new leader runs a full `EnsureLoadBalancer` for every LoadBalancer Service without a class. A burst of `EnsuringLoadBalancer` and `EnsuredLoadBalancer` events after a restart is that pass.

**The Node queue** has one worker. Each Node event is one key, and each key is one pass over every cached Service. The pass compares each Service's Node set with the one last sent, by Node name and `spec.providerID`, and skips Services whose set is unchanged. The rest get `UpdateLoadBalancer`, up to `--concurrent-service-syncs` at a time. A Service whose update fails goes on the Service queue.

![Sequence diagram of one Service of type LoadBalancer. The Service controller adds the load-balancer-cleanup finalizer, calls EnsureLoadBalancer and writes the returned address to status.loadBalancer.ingress. A Node added, deleted or excluded by label brings UpdateLoadBalancer. A delete brings GetLoadBalancer and EnsureLoadBalancerDeleted, then the finalizer comes off.](./images/ccm-service-lifecycle.svg)

*Step 6 comes from the Node queue, every other step from the Service queue.*

No lock ties the two paths together. Even with one Service worker, a provider can see `EnsureLoadBalancer` and `UpdateLoadBalancer` for the same Service at the same time.

## Which Nodes become backends

The shared controller picks the candidate set, and a CCM provider can only narrow it. The controller never watches pods: `kube-proxy` stops sending to a pod that is not ready, and the cloud load balancer's backend list does not change.

### The shared predicates

`EnsureLoadBalancer` and `UpdateLoadBalancer` receive every Node that passes three predicates:

- **Not being deleted.** The Node has no deletion timestamp.
- **Not tainted `ToBeDeletedByClusterAutoscaler`.** Cluster Autoscaler adds that taint before it removes a Node.
- **Not excluded by the label below.** The value is parsed as a boolean. `true` excludes the Node, and so does a value that does not parse, the empty string included. `false` keeps the Node in.

```text
node.kubernetes.io/exclude-from-external-load-balancers
```

`kubeadm` puts the label, empty, on every control plane Node ([Inside Cluster API and kubeadm](/blog/inside-cluster-api-and-kubeadm/)), and the controller has no control plane predicate of its own. Karpenter sets it to `karpenter`, which does not parse, on a Node it is draining ([Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/)).

The parsing arrived in `k8s.io/cloud-provider` `v0.34.0`. Before that, the label's presence excluded the Node whatever its value. The Azure provider still works that way in `v1.37.7`, so `false` does not bring a Node back on Azure. Removing the label is the one spelling that means "include" everywhere.

`Ready` is not a predicate. [KEP-3458](https://github.com/kubernetes/enhancements/tree/master/keps/sig-network/3458-remove-transient-node-predicates-from-service-controller), stable in v1.30, removed it. A `NotReady` Node stays registered, and the cloud load balancer's health check decides whether it gets traffic.

### Provider filters

Providers narrow the set further:

- **AWS** drops Nodes with an empty or unparsable `spec.providerID` and applies its `target-node-labels` annotation.
- **Azure** drops control plane Nodes (`excludeMasterFromStandardLB`, default `true`) and Nodes it does not manage.
- **OCI** applies a label selector annotation whose key differs between a Load Balancer and a Network Load Balancer. Both keys are in the annotation block below.

### Node sync triggers

A Node sync has four triggers: a Node is added, a Node is deleted, the label predicate's result changes, or `spec.providerID` changes. The autoscaler taint filters the set and does not trigger a sync. A tainted Node leaves the backend set at the next sync that something else causes. Karpenter's label does trigger one.

### Draining a tainted Node

A health check that probes `kube-proxy` drains a tainted Node sooner. Its `/healthz` on port 10256 answers 503 once the Node carries the taint or a deletion timestamp. Under `externalTrafficPolicy: Cluster` the GCP and OCI providers probe that port. The AWS and Azure providers probe the Service's NodePort by default, which says nothing about the taint, and offer the 10256 probe as a cloud config option.

## Service fields that shape the load balancer

Most Service fields pass through the shared controller to the CCM provider, which reads them in its own way.

- **`spec.loadBalancerSourceRanges`.** The provider turns it into the cloud's firewall or security group rules. With nothing set, the shared helper returns `0.0.0.0/0`.
- **`spec.loadBalancerIP`.** Deprecated in v1.24. The AWS provider rejects it with "LoadBalancerIP cannot be specified for AWS ELB". The Azure provider reads it only when the `azure-load-balancer-ipv4` annotation (`-ipv6` for an IPv6 address) is absent.
- **`spec.allocateLoadBalancerNodePorts`.** With `false`, a port has no NodePort, and the AWS provider skips it.

Two fields matter more, because `kube-proxy` on each Node reads them too.

- **`spec.externalTrafficPolicy`** with **`spec.healthCheckNodePort`**. `Local` makes the API allocate a health check port. `kube-proxy` on every Node serves `/healthz` on it: 200 when the Node has a local endpoint for the Service and `kube-proxy` is healthy, 503 otherwise. The provider has to point the cloud's health check at that port, and all four below do, through the shared helper `GetServiceHealthCheckPathPort`.
- **`status.loadBalancer.ingress[].ipMode`** ([KEP-1860](https://github.com/kubernetes/enhancements/tree/master/keps/sig-network/1860-kube-proxy-IP-node-binding), stable since v1.32). The provider sets it in the status it returns, next to an `ip`. `VIP` is the default: `kube-proxy` programs the load balancer's IP on every Node, so in-cluster traffic to that IP never reaches the load balancer. With `Proxy`, for a cloud that delivers packets addressed to the Node or the pod, `kube-proxy` skips the address and in-cluster clients go through the load balancer.

![Two panels. Under externalTrafficPolicy Cluster the load balancer sends to any Node that passes its health check, on a NodePort or on kube-proxy port 10256. On a Node without a pod, kube-proxy forwards to another Node and rewrites the source address. Under Local the load balancer health checks spec.healthCheckNodePort. A Node without a local pod answers 503, a Node with one answers 200 and gets the traffic, and the pod sees the client's source address.](./images/service-lb-traffic-policy.svg)

*The controller passes the same Node list under both policies. The health check is what narrows it under `Local`.*

## How four providers implement it

The five methods are the same everywhere, and what they build is not.

- **AWS** (`cloud-provider-aws` `v1.38.0`). A Classic Load Balancer, or a Network Load Balancer with the type annotation set to `nlb`. Backends: instances on the Service's NodePort. Status: a hostname, so no `ipMode`.
- **Azure** (`cloud-provider-azure` `v1.37.7`). Rules on a Standard SKU Azure Load Balancer shared by the cluster's Services and named after `--cluster-name` by default, with a second one suffixed `-internal`. Backends: the VMs' network interfaces. Rules use a floating IP by default, so packets reach the Node addressed to the load balancer's IP and the Service port, not the NodePort. Status: an IP. Lock: one for all three mutating methods, so a higher `--concurrent-service-syncs` does not run them in parallel.
- **GCP** (`cloud-provider-gcp` at commit `32874fd0d904`). External: a forwarding rule, a target pool of instances, a firewall rule and a static IP. Internal: instance groups behind a backend service. Status: an IP.
- **OCI** (`oci-cloud-controller-manager` `v1.36.0`). An OCI Load Balancer, or a Network Load Balancer with the type annotation set to `nlb`. Backends: Node internal IPs on the NodePort. Status: an IP, with `ipMode` from the annotation `oci.oraclecloud.com/ingress-ip-mode`. Lock: one per Service, not waited for. A second call for the same Service fails with "An operation for the service is already in progress." and is retried. `loadBalancer.disabled` in the cloud config makes `LoadBalancer()` return `false`.

The annotations and cloud config keys this post refers to:

```text
# AWS: nlb, or external / nlb-ip to hand the Service off
service.beta.kubernetes.io/aws-load-balancer-type: nlb
service.beta.kubernetes.io/aws-load-balancer-internal: "true"
service.beta.kubernetes.io/aws-load-balancer-target-node-labels: pool=edge
# AWS cloud config (INI): probe kube-proxy on 10256
[Global]
ClusterServiceLoadBalancerHealthProbeMode = Shared
# Azure
service.beta.kubernetes.io/azure-load-balancer-internal: "true"
service.beta.kubernetes.io/azure-load-balancer-ipv4: 10.0.0.10
service.beta.kubernetes.io/azure-disable-load-balancer-floating-ip: "true"
# Azure cloud config: nodeIPConfiguration (default), nodeIP, podIP
loadBalancerBackendPoolConfigurationType: nodeIPConfiguration
# Azure cloud config: probe kube-proxy on 10256
clusterServiceLoadBalancerHealthProbeMode: shared
# GCP
networking.gke.io/load-balancer-type: Internal
# OCI Load Balancer (the default type)
service.beta.kubernetes.io/oci-load-balancer-internal: "true"
oci.oraclecloud.com/node-label-selector: pool=edge
# OCI Network Load Balancer
oci.oraclecloud.com/load-balancer-type: nlb
oci-network-load-balancer.oraclecloud.com/internal: "true"
oci-network-load-balancer.oraclecloud.com/node-label-selector: pool=edge
```

By default all four put Nodes behind the load balancer and rely on `kube-proxy` for the last hop. The Azure provider accepts the `podIP` backend type only with `serviceGatewayEnabled: true` and `loadBalancerSku: service`, and fails to initialise on a partial combination. Pod IP backends need pods with addresses from the cloud's own network, and [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers which network models provide them.

Nothing validates an annotation written for another cloud, another controller or another load balancer type. For an internal load balancer on AWS, the kubernetes.io Service page shows `aws-load-balancer-scheme: internal`. That key belongs to `aws-load-balancer-controller`. `cloud-provider-aws` `v1.38.0` has no code that reads it and reads `aws-load-balancer-internal`. A Service that carries only the `scheme` annotation and is reconciled by the CCM is not internal. OCI has the same trap inside one provider: an `nlb` Service that carries only the `service.beta.kubernetes.io` key is public.

## What a cloud has to write

The calling code is stricter than the five methods' comments, and in one place it contradicts them.

- **Not found is `(nil, false, nil)`.** The interface comment says `GetLoadBalancer` "must return a NotFound error". The tear down path treats any error from it as a failed sync and keeps the finalizer, so a provider that follows the comment blocks every delete. The AWS and OCI providers return `nil, false, nil`.
- **Never return an empty status.** A status with no ingress entries is accepted. The controller records `EnsuredLoadBalancer`, finds nothing to patch and forgets the key. Nothing retries, and the Service shows `<pending>` until its next change.
- **`RetryError` works from `EnsureLoadBalancer` only.** That path wraps the error with `%w` and the delete path with `%v`, so the same value from `EnsureLoadBalancerDeleted` gets exponential backoff. Every retry also emits a `Warning` event `SyncLoadBalancerFailed`, so an alert on that reason fires during normal provisioning.
- **`UpdateLoadBalancer` can come first, or overlap.** The controller caches the Service and its Node set before the provider call. A Node event during a slow or failed create brings an update for a load balancer that does not exist yet. On an error the controller asks `GetLoadBalancer` and drops the error when `exists` is `false`. A provider needs its own lock per Service.
- **Delete before stepping aside.** The interface comment forbids `ImplementedElsewhere` from `EnsureLoadBalancerDeleted`. The controller tolerates it, removes the finalizer and records `DeletedLoadBalancer`. Whatever the provider built for that Service stays in the cloud.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# The controller's events for this Service
kubectl describe service web

# Every failed sync in the cluster
kubectl get events -A --field-selector reason=SyncLoadBalancerFailed

# The class, if another implementation owns the Service
kubectl get service web -o jsonpath='{.spec.loadBalancerClass}'

# Nodes that carry the exclude label, with its value
L=node.kubernetes.io/exclude-from-external-load-balancers
kubectl get nodes -l "$L" -L "$L"

# The taint keys on one Node
kubectl get node <name> -o jsonpath='{.spec.taints[*].key}'

# kube-proxy's health answer under Cluster
curl -i http://<node-ip>:10256/healthz

# What it answers for one Service under Local
curl -i http://<node-ip>:<healthCheckNodePort>/healthz
```

**No address**, in order of how far the sync got:

- **`<pending>` and no events.** Nothing picked the Service up: no CCM runs, or one of the cases in [Who reconciles a Service](#who-reconciles-a-service) applies. Search the CCM log for `Failed to start service controller`. A class that no installed controller watches is fixed by a new Service, or by a round trip through another type.
- **`<pending>` after `EnsuringLoadBalancer`, with no later event.** The call is still running, or the CCM provider returned `ImplementedElsewhere` and the controller it deferred to is not installed.
- **`<pending>` with `SyncLoadBalancerFailed`.** The message is "Error syncing load balancer: failed to ensure load balancer:" followed by the provider's error, verbatim. A quota limit or a missing cloud permission surfaces here. "failed to add load balancer cleanup finalizer" is the controller's own patch failing, before any cloud call: check its RBAC.
- **`<pending>` with `EnsuredLoadBalancer`.** The provider returned a status with no ingress entries.

**Will not delete.** The finalizer is still on the Service. With a running CCM there is a `SyncLoadBalancerFailed` event that names one of the three tear down steps. With no CCM there is no event at all. Removing the finalizer by hand frees the Service and leaves the cloud load balancer behind.

**Has an address, wrong backends:**

- **Traffic reaches a `NotReady` or draining Node.** That Node is still a backend by design. Look at which health check the provider configured under `Cluster`.
- **`UnAvailableLoadBalancer`.** This `Warning` event means the Node set was empty after the three predicates, as on a `kubeadm` cluster with only control plane Nodes. `EnsureLoadBalancer` is still called, with zero Nodes. For an external load balancer the GCP provider then fails the sync with "cannot EnsureLoadBalancer() with no hosts".
- **`UpdateLoadBalancerFailed`.** A Node change could not be pushed to one Service's load balancer. The message lists up to 20 Node names, the total count and the provider's error.

**One slow Service delays the others.** Raise `--concurrent-service-syncs`, unless the provider serializes its own calls as Azure's does.

To find the cloud resource behind an event, start from the Service UID. `cloudprovider.DefaultLoadBalancerName` is `a` plus the UID without dashes, cut to 32 characters. AWS and GCP use it as the load balancer's name, and AWS adds the tag `kubernetes.io/service-name` with `<namespace>/<name>`. On Azure it prefixes the Service's rules on the shared load balancer. OCI names a Load Balancer after the UID and a Network Load Balancer `<namespace>/<name>/<uid>`. In the CCM log, a failed sync is `error processing service` with the key.

The controller registers four metrics of its own, all alpha, and all four measure the Node-driven path:

```text
service_controller_loadbalancer_sync_total
service_controller_nodesync_error_total
service_controller_nodesync_latency_seconds
service_controller_update_loadbalancer_host_latency_seconds
```

The Service path shows up in the work queue metrics, because the queue is named `service`. The AWS, Azure and GCP binaries import the package that registers them:

```text
workqueue_work_duration_seconds{name="service"}
workqueue_retries_total{name="service"}
workqueue_longest_running_processor_seconds{name="service"}
```

The first is the time one sync takes. The second rises on every failed sync and every `RetryError`. The third shows a worker stuck in one call.

## Where each reader goes next

The loop is one code path under every CCM provider, so each reader's next step is on their own side of the interface.

- **Platform teams.** Keep one list per cloud of the annotations in use and of which controller owns each Service, and alert on `SyncLoadBalancerFailed`. Pod IP backends need pods that hold cloud addresses. [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers which plugins give them one.
- **Neoclouds.** Work through the list in [What a cloud has to write](#what-a-cloud-has-to-write) before the first `EnsureLoadBalancer` reaches a real cloud API. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) shows how the provider package becomes a binary.
- **Hyperscaler engineers.** Check whether the provider returns `ImplementedElsewhere` from `EnsureLoadBalancerDeleted`, as the GCP provider does. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers who sets the taint and the label this controller filters on.

The names in this post were checked against `k8s.io/cloud-provider` `v0.38.0`, `k8s.io/api` `v0.38.0`, Kubernetes `v1.38.0`, Karpenter `v1.16.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904`, `oci-cloud-controller-manager` `v1.36.0`, the `aws-load-balancer-controller` `v3.8.0` docs and the kubernetes.io Service docs on 2026-12-26. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
