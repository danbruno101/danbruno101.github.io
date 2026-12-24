---
title: "Inside the service load balancer controller"
description: "How the cloud controller manager's service-lb-controller turns a Service of type LoadBalancer into a cloud load balancer: the LoadBalancer interface, one sync step by step, which Nodes become backends, the Service fields that shape the result, how the AWS, Azure, GCP and OCI providers differ, and what to check when EXTERNAL-IP stays pending."
pubDate: 2026-12-24T09:00:00Z
series: "Upstream Kubernetes on a cloud"
seriesOrder: 3
---

A Service of `type: LoadBalancer` on a cluster with no cloud controller manager shows `<pending>` under `EXTERNAL-IP` and stays that way. No binary built from `kubernetes/kubernetes` creates a load balancer, so nothing writes `status.loadBalancer`. The opposite failure is harder to spot. A Service that had a load balancer is deleted and sits in `Terminating`, because the controller that has to delete the cloud resource first is gone or failing.

Both failures belong to one controller: `service-lb-controller`, which runs inside the cloud controller manager (CCM). [The overview post](/blog/upstream-kubernetes-on-a-cloud/) lists it as component 3. This post opens it up, for three readers:

- **Platform teams** running a CCM someone else wrote, who need to know why a Service has no address or the wrong backends.
- **Neoclouds** implementing the `LoadBalancer` interface for a cloud that has no provider yet.
- **Hyperscaler engineers** on the GKE, AKS, EKS and OKE teams, who know their own provider's load balancer code and want the shared code path that calls it.

Everything below was read from `k8s.io/cloud-provider` `v0.38.0`, `k8s.io/api` `v0.38.0` and the provider versions named in the provider section.

## One controller in the CCM binary

The CCM is one binary with four shared controllers and one leader at a time. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) covers the binary, `cloudprovider.Interface`, leader election and how to run it. The controller that handles Services is one of the four.

Its canonical name is `service-lb-controller`, its alias is `service`, and its code is `controllers/service` in `k8s.io/cloud-provider`. Three things decide whether it runs and what it touches:

- **It starts only if the provider has load balancers.** `LoadBalancer()` on `cloudprovider.Interface` returns a `bool`. On `false` the CCM logs "Failed to start service controller: the cloud provider does not support external load balancers" and carries on with the other controllers.
- **`--controllers=*,-service` switches it off.** A cluster that hands every Service to another implementation can run the CCM for Nodes only.
- **It writes two fields.** One entry in `metadata.finalizers` and the whole of `status.loadBalancer`. Its patches never change `spec`.

Its events carry the source `service-controller`, which is the name to look for in `kubectl describe service`.

## The `LoadBalancer` interface

The controller reaches the cloud through one Go interface in `cloud.go`. A provider implements five methods:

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

- **`EnsureLoadBalancer`** creates the load balancer, or brings an existing one in line with the Service and the Node list. The controller calls it on every sync of a Service, including syncs where nothing in the cloud has to change, so it has to be idempotent. A `nil` status with a `nil` error fails the sync with "service status returned by EnsureLoadBalancer is nil".
- **`UpdateLoadBalancer`** gets the same Service with a new Node list. The controller calls it when the Node set changed and the Service did not.
- **`EnsureLoadBalancerDeleted`** returns `nil` when the load balancer is gone, whether this call deleted it or it never existed. The interface comment gives the reason: a cloud load balancer is several resources, and a lookup can report it missing while parts of it remain.
- **`GetLoadBalancer`** reports whether one exists. The controller calls it before a delete and after a failed `UpdateLoadBalancer`.
- **`GetLoadBalancerName`** is never called by the controller. Providers call it from their own methods to derive the cloud resource's name.

The Service and the Nodes are read-only for the provider. `clusterName` is the CCM's `--cluster-name`.

Two error values change what the controller does next:

- **`cloudprovider.ImplementedElsewhere`** from `EnsureLoadBalancer` or `UpdateLoadBalancer` says another controller owns this Service. The sync ends with no error and no status write. The finalizer is still added and removed by this controller.
- **`api.RetryError`** asks for a retry after a fixed delay in place of exponential backoff. A provider returns `api.NewRetryError(msg, retryAfter)` while the cloud is still provisioning.

## One sync, step by step

Every sync starts from a Service key on a work queue and takes one of two paths. The controller takes the left path when this function returns `true` and the Service is not being cleaned up:

```go
func wantsLoadBalancer(service *v1.Service) bool {
	// if LoadBalancerClass is set, the user does not want
	// the default cloud-provider Load Balancer
	return service.Spec.Type == v1.ServiceTypeLoadBalancer &&
		service.Spec.LoadBalancerClass == nil
}
```

![Decision flow of one sync. The controller takes a Service key from the work queue and evaluates wantsLoadBalancer and needsCleanup. On the create or update path it records EnsuringLoadBalancer, adds the load-balancer-cleanup finalizer, lists Nodes through three predicates and calls EnsureLoadBalancer, which ends in a status patch with EnsuredLoadBalancer, a SyncLoadBalancerFailed event with a retry, or ImplementedElsewhere. On the tear down path it calls GetLoadBalancer and EnsureLoadBalancerDeleted, removes the finalizer and empties the status. An error on that path leaves the finalizer and the Service stays Terminating.](./images/service-lb-sync-decision.svg)

*One pass of `syncLoadBalancerIfNeeded` in `controllers/service/controller.go`.*

**Create or update.** The controller records `EnsuringLoadBalancer`, then adds its finalizer before the first cloud call:

```yaml
metadata:
  finalizers:
  - service.kubernetes.io/load-balancer-cleanup
```

A Service deleted mid-creation therefore stays in the API until the cloud resource is gone. The controller then lists the Nodes, calls `EnsureLoadBalancer`, records `EnsuredLoadBalancer` and patches `status.loadBalancer` if it differs from what the Service already has.

**Tear down.** This path runs when `wantsLoadBalancer` is `false` or `needsCleanup` is `true`. `needsCleanup` means the Service holds the finalizer and either has a deletion timestamp or is no longer `type: LoadBalancer`. The controller calls `GetLoadBalancer`. If one exists it records `DeletingLoadBalancer` and calls `EnsureLoadBalancerDeleted`. Only after that does it remove the finalizer, record `DeletedLoadBalancer` and empty the status.

An error on either path produces the same event, `SyncLoadBalancerFailed`. On the tear down path the message starts with "Error syncing load balancer: failed to delete load balancer". The source also has a `DeleteLoadBalancerFailed` reason, used only on an older path for a Service that left the API without a finalizer.

![Sequence diagram of a Service of type LoadBalancer. The service controller adds the load-balancer-cleanup finalizer, calls EnsureLoadBalancer with the Service and the Nodes, and writes the returned address to status.loadBalancer.ingress. When a Node joins or leaves it calls UpdateLoadBalancer. On delete it calls EnsureLoadBalancerDeleted and then removes the finalizer.](./images/ccm-service-lifecycle.svg)

*The same two paths over the life of one Service, with the Node-driven call between them.*

A Service event always leads to `EnsureLoadBalancer`. A Node event leads to `UpdateLoadBalancer`. A CCM start counts as a Service event for every Service: the informer delivers each existing one as an add, so a new leader runs a full `EnsureLoadBalancer` for every LoadBalancer Service in the cluster. A burst of `EnsuringLoadBalancer` and `EnsuredLoadBalancer` events after a CCM restart is that pass.

## What puts a Service on the queue

Not every Service update reaches the provider. `needsUpdate` compares the old and new object and enqueues the Service only when one of these differs:

- Whether it wants a load balancer at all (`spec.type` and `spec.loadBalancerClass`).
- `spec.ports`: name, protocol, port, `nodePort`, `targetPort` and `appProtocol`.
- `spec.loadBalancerSourceRanges`, `spec.loadBalancerIP` and `spec.externalIPs`.
- `spec.externalTrafficPolicy` and `spec.healthCheckNodePort`.
- `spec.sessionAffinity` and `spec.sessionAffinityConfig`.
- The number of entries in `spec.ipFamilies`.
- `metadata.annotations`, compared as a whole map.
- `metadata.uid`.

Any annotation change triggers a full `EnsureLoadBalancer`, including a change to a key no provider reads. `spec.selector` and labels are not on the list. Which pods back the Service is `kube-proxy`'s business on each Node.

Failed syncs go back on the queue with a per-Service backoff that starts at 5s and doubles up to 300s. `--concurrent-service-syncs` sets the number of workers and defaults to 1. With the default, a provider whose `EnsureLoadBalancer` blocks for minutes while the cloud provisions holds up every Service behind it, deletions included.

Node changes use a second queue with a single worker. `--node-sync-period` still parses, and its deprecation message reads "This flag is currently no-op and will be deleted."

## Which Nodes become backends

The provider does not pick the Nodes. `EnsureLoadBalancer` and `UpdateLoadBalancer` receive every Node that passes three predicates:

- **Not being deleted.** The Node has no deletion timestamp.
- **Not excluded by label.** The value of the label below is parsed as a boolean. `true` excludes the Node, and so does a value that does not parse, the empty string included. `false` keeps the Node in.
- **Not tainted `ToBeDeletedByClusterAutoscaler`.** Cluster Autoscaler adds that taint before it removes a Node. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers that side.

```text
node.kubernetes.io/exclude-from-external-load-balancers
```

`Ready` is not on the list. The file defines a `nodeReadyPredicate`, and no code path in the controller calls it. A `NotReady` Node stays registered, and the cloud load balancer's health check decides whether it gets traffic.

The events that trigger a Node sync are a different, shorter list: a Node is added, a Node is deleted, its exclude label changes, or its `spec.providerID` changes. The autoscaler taint filters the set and does not trigger a sync. Per the source comment, "if any other situation causes an LB sync, tainted nodes will be excluded at that time". That other situation is usually the Node's own deletion.

On a Node sync the controller compares each Service's new Node set with the one it last sent, by Node name and `providerID`. Services whose set is unchanged are skipped, and the rest get `UpdateLoadBalancer`, up to `--concurrent-service-syncs` at a time.

## Service fields that shape the load balancer

Seven fields in the Service API change what gets built. The shared controller decides on one of them, and the provider or `kube-proxy` reads the rest.

- **`spec.loadBalancerClass`** (stable since v1.24). The one field the controller itself reads. When it is set, `wantsLoadBalancer` is `false` and the Service never reaches the provider. It cannot be changed once set.
- **`spec.externalTrafficPolicy`** with **`spec.healthCheckNodePort`**. `Local` makes the API allocate a health check port. `kube-proxy` on every Node serves `/healthz` on it: 200 when the Node has a local endpoint for the Service, 503 when it has none. The provider has to point the cloud's health check at that port. All four providers below do, through the shared helper `GetServiceHealthCheckPathPort`.
- **`spec.allocateLoadBalancerNodePorts`**. `false` stops NodePort allocation, for implementations that send traffic straight to pods. A provider that needs NodePorts has nothing to forward to. The AWS provider logs "Ignoring port without NodePort defined" and skips the port.
- **`spec.loadBalancerSourceRanges`**. The provider turns it into the cloud's firewall or security group rules. With nothing set, the shared helper returns `0.0.0.0/0`.
- **`spec.loadBalancerIP`**. Deprecated in v1.24. The API comment reads "This field was under-specified and its meaning varies across implementations." The AWS provider rejects it with "LoadBalancerIP cannot be specified for AWS ELB". The Azure provider reads it only when its own IP annotation is absent.
- **`status.loadBalancer.ingress[].ipMode`** ([KEP-1860](https://github.com/kubernetes/enhancements/tree/master/keps/sig-network/1860-kube-proxy-IP-node-binding), stable since v1.32). The provider sets it in the status it returns. `VIP` is the default: packets reach the Node still addressed to the load balancer's IP, and `kube-proxy` handles that IP on the Node. With `Proxy`, packets arrive addressed to the Node or the pod, and `kube-proxy` leaves the IP to the load balancer.

![Two panels showing the data path of a LoadBalancer Service. Under externalTrafficPolicy Cluster the load balancer sends to any Node that passes its health check, and kube-proxy on a Node without a pod forwards to a pod on another Node and rewrites the source address. Under externalTrafficPolicy Local the load balancer health checks spec.healthCheckNodePort on every Node, a Node without a local pod answers 503, a Node with one answers 200, traffic goes only to that Node and the pod sees the client's source address.](./images/service-lb-traffic-policy.svg)

*The controller passes the same Node list under both policies. The health check is what narrows it under `Local`.*

## How four providers implement it

The five methods are the same everywhere, and what they build is not. Each entry below is what the provider's source does at the version named.

- **AWS** (`cloud-provider-aws` `v1.38.0`). A Classic Load Balancer by default, and a Network Load Balancer with the type annotation set to `nlb`. Backends are instances on the Service's NodePort. The address is a hostname. The values `external` and `nlb-ip` make every method step aside, with `ImplementedElsewhere` from the two that can return it. That is how a Service is handed to [`aws-load-balancer-controller`](https://kubernetes-sigs.github.io/aws-load-balancer-controller/) (`v3.8.0` docs). That controller also claims Services whose `spec.loadBalancerClass` is `service.k8s.aws/nlb`, and it can register pod IPs as targets.
- **Azure** (`cloud-provider-azure` `v1.37.7`). A Standard SKU Azure Load Balancer shared by the cluster's Services, named after `--cluster-name` by default, with a second one suffixed `-internal`. The backend pool holds the VMs' network interfaces by default. Rules use a floating IP by default, so packets reach the Node addressed to the load balancer's IP and the Service port, not the NodePort. All three mutating methods take one lock, so a higher `--concurrent-service-syncs` does not run them in parallel.
- **GCP** (`cloud-provider-gcp` at commit `32874fd0d904`). An external load balancer is a forwarding rule, a target pool of instances, a firewall rule and a static IP. An internal one uses instance groups behind a backend service. Under `Cluster` the health check targets `kube-proxy` on port 10256. On a new external Service, the annotation `cloud.google.com/l4-rbs: enabled` makes the provider return `ImplementedElsewhere`. The binary also registers `gke-service-lb-controller`, off by default, which handles only Services with one of two legacy classes.
- **OCI** (`oci-cloud-controller-manager` `v1.36.0`). An OCI Load Balancer by default and a Network Load Balancer with the type annotation set to `nlb`. Backends are Node internal IPs on the NodePort. It is the only one of the four that sets `ipMode`, from the annotation `oci.oraclecloud.com/ingress-ip-mode`. `loadBalancer.disabled` in the cloud config makes `LoadBalancer()` return `false`.

The annotations those entries refer to, with the cloud config key that changes Azure's backend type:

```text
# AWS: nlb, or external / nlb-ip to hand the Service off
service.beta.kubernetes.io/aws-load-balancer-type: nlb
service.beta.kubernetes.io/aws-load-balancer-internal: "true"
# Azure
service.beta.kubernetes.io/azure-load-balancer-internal: "true"
service.beta.kubernetes.io/azure-load-balancer-ipv4: 10.0.0.10
service.beta.kubernetes.io/azure-disable-load-balancer-floating-ip: "true"
# Azure cloud config: nodeIPConfiguration (default), nodeIP, podIP
loadBalancerBackendPoolConfigurationType: nodeIPConfiguration
# GCP
networking.gke.io/load-balancer-type: Internal
# GCP legacy classes, set in spec.loadBalancerClass
networking.gke.io/l4-regional-external-legacy
networking.gke.io/l4-regional-internal-legacy
# OCI
oci.oraclecloud.com/load-balancer-type: nlb
service.beta.kubernetes.io/oci-load-balancer-internal: "true"
```

All four put Nodes behind the load balancer and rely on `kube-proxy` for the last hop. Azure's config comment marks its `podIP` backend type as "not supported yet". Pod IP backends need pods with addresses from the cloud's own network. The AWS controller's docs list that as a prerequisite for its `ip` target type. [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) covers which network models give pods such addresses.

Nothing validates an annotation written for another cloud or another controller. For an internal load balancer on AWS, the kubernetes.io Service page shows the annotation `aws-load-balancer-scheme` with the value `internal`. `cloud-provider-aws` `v1.38.0` has no code that reads that key. It belongs to `aws-load-balancer-controller`, and the CCM reads `aws-load-balancer-internal`. A Service that carries only the `scheme` annotation and is reconciled by the CCM is not internal.

## What this controller leaves to others

The controller handles one kind of object, and the work around it belongs to other components:

- **Ingress and Gateway API.** Layer 7 routing needs a separate controller per cloud.
- **DNS.** The controller writes an IP or a hostname to the Service status and creates no record for it.
- **Pods and endpoints.** It watches Services and Nodes only. `kube-proxy` on the Nodes stops sending to a pod that is not ready, and the cloud load balancer's backend list does not change.

## When it does not work

These checks follow from the code paths above. I have not run them against a broken cluster for this post.

```bash
# What did the controller last say about this Service?
kubectl describe service web

# Every failed sync in the cluster
kubectl get events -A --field-selector reason=SyncLoadBalancerFailed

# Is another implementation supposed to own it?
kubectl get service web -o jsonpath='{.spec.loadBalancerClass}'

# Which Nodes carry the exclude label?
kubectl get nodes -l node.kubernetes.io/exclude-from-external-load-balancers
```

- **`<pending>` and no events.** Nothing picked the Service up. Either no CCM runs, `--controllers` excludes `service`, the provider declined load balancers (search the CCM log for `Failed to start service controller`), or `spec.loadBalancerClass` names a class no installed controller watches. The field is immutable, so the fix for the last case is a new Service.
- **`<pending>` after `EnsuringLoadBalancer`, with no later event.** The call is still running, or the provider returned `ImplementedElsewhere` and the controller it deferred to is not installed.
- **`<pending>` with `SyncLoadBalancerFailed`.** The message is "Error syncing load balancer: failed to ensure load balancer:" followed by the provider's error, verbatim. A quota limit or a missing permission surfaces here. The CCM log has `error processing service` with the key.
- **A Service stuck in `Terminating`.** The finalizer is still on it. With a running CCM there is a `SyncLoadBalancerFailed` event whose message contains "failed to delete load balancer" or "failed to check if load balancer exists before cleanup". With no CCM there is no event at all. Removing the finalizer by hand frees the Service and leaves the cloud load balancer behind.
- **Traffic reaches a `NotReady` Node.** That Node is still a backend by design. Look at the health check the provider configured. Under `Cluster`, the AWS and Azure providers default to probing the Service's NodePort and offer a shared probe of `kube-proxy` on port 10256 as a cloud config option.
- **One slow Service delays the others.** `--concurrent-service-syncs` is 1. Raise it, unless the provider serializes its own calls as Azure's does.
- **`UnAvailableLoadBalancer`.** The Node set was empty after the three predicates. For an external load balancer the GCE provider then fails the sync with "cannot EnsureLoadBalancer() with no hosts".
- **`UpdateLoadBalancerFailed`.** A Node change could not be pushed to one Service's load balancer. The message lists the Node names.
- **An annotation has no effect.** It is spelled for another cloud or another controller, and no component reports that.

The controller registers four metrics, all alpha:

```text
service_controller_loadbalancer_sync_total
service_controller_nodesync_error_total
service_controller_nodesync_latency_seconds
service_controller_update_loadbalancer_host_latency_seconds
```

All four measure the Node-driven path. The shared controller has no metric for how long `EnsureLoadBalancer` takes or how often it fails, so the events are the signal to alert on.

## Where each reader goes next

The sync loop, the Node predicates and the events are the same code under every provider. What each reader does with that differs.

- **Platform teams.** Keep one list per cloud of the annotations in use, set `--concurrent-service-syncs` above 1 where the provider allows it, and alert on `SyncLoadBalancerFailed`. Then read [Inside pod networking on a cloud](/blog/inside-pod-networking-on-a-cloud/) to see whether pod IP backends are an option on each cloud.
- **Neoclouds.** Make `EnsureLoadBalancer` idempotent and return `api.RetryError` while the cloud provisions. Return `nil` from `EnsureLoadBalancerDeleted` for a load balancer that is already gone, and point the health check at `spec.healthCheckNodePort` under `Local`. [Inside the cloud controller manager](/blog/inside-the-cloud-controller-manager/) shows how the provider package becomes a binary.
- **Hyperscaler engineers.** When a Service behaves differently across clouds, the difference is in the provider's five methods or in a second controller, not in the loop. [Inside Cluster Autoscaler and Karpenter](/blog/inside-cluster-autoscaler-and-karpenter/) covers the taint that this controller filters on.

The names in this post were checked against `k8s.io/cloud-provider` `v0.38.0`, `k8s.io/api` `v0.38.0`, `cloud-provider-aws` `v1.38.0`, `cloud-provider-azure` `v1.37.7`, `cloud-provider-gcp` at commit `32874fd0d904`, `oci-cloud-controller-manager` `v1.36.0`, the `aws-load-balancer-controller` `v3.8.0` docs and the kubernetes.io Service docs on 2026-12-24. Nothing here was run on a live cluster for this post. If a provider behaves differently from what is described, I'd like to hear about it in `#sig-cloud-provider` on Kubernetes Slack.
