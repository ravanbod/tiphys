# Tiphys HTTP API (v1)

Contract between `web/` and the Go portal. The frontend is served by the portal itself (same origin), so there is no CORS. Behavior is defined by `spec.md`; this file fixes paths and JSON shapes.

## Conventions

- Base path `/api/v1`, JSON, `camelCase`. Timestamps are RFC 3339 UTC strings (`"2026-10-20T10:12:00Z"`). Durations are integer seconds unless named `...Minutes`.
- Auth: HttpOnly session cookie `tiphys_session` (set by `/auth/callback`). The browser never sees Keycloak tokens. Or an **API token** (see [API tokens](#api-tokens)): `Authorization: Bearer tph_…`, accepted only on the token routes listed there.
- CSRF: every non-GET request (and WebSocket upgrade) must send `X-CSRF-Token: <csrfToken from GET /me>`; requests with an API token need none. Rate limit: 30 non-stream actions per user (or token) per minute → `429`.
- Errors: HTTP status + body `{"error": {"code": string, "message": string, "details"?: object}}`.
  - `401 unauthenticated` → frontend redirects to `/auth/login?next=<path>`, or to the login page `/login?next=<path>` when `GET /auth/options` says `localLogin`.
  - `403 denied` → authorization decision; `details` is a `DecisionInfo` (below), so the UI can show the reason, `reopensAt` and `closesAt`.
  - `403 forbidden_role` → role does not allow the endpoint. `403 token_not_allowed` → an API token on a route outside the token routes; `403 missing_permission` (`details.permission`) → the token lacks the permission. `403 break_glass_disabled` → break-glass is turned off in the settings. `409 break_glass_approval_required` → `POST /break-glass` in mode `approval`: request it instead. `409 auto_sync_enabled` → a rollback of an app that syncs automatically (Argo CD refuses it). `404 not_found`. `409 conflict` (`409 last_admin` when a change would leave no active admin). `422 invalid` (`details.fields?: Record<string,string>`). `429 rate_limited`. `502 cluster_error` (cluster unreachable/forbidden). `502 argo_error` (Argo CD unreachable or refused a sync). `503 recording_unavailable` (exec refused because MinIO is down). `503 copy_storage_unavailable` (a file transfer refused because its copy cannot be stored). `503 spool_unavailable` (the portal cannot write its spool directory, `/tmp`). `413 file_too_large` (a file over the transfer limit). `422 file_failed` (the container refused a file transfer; `message` is its own).
- Health: `GET /healthz`, `GET /readyz` (no auth). Metrics are on a separate port.
- Lists are returned as plain arrays unless stated (audit uses a cursor).

```ts
type Action = 'view' | 'logs' | 'exec' | 'file-download' | 'file-upload' | 'restart' | 'run-job' | 'sync' | 'rollback'; // sync, rollback: a whole Argo CD application; workload access maps hold the other seven. exec does not include the file actions. Every action includes view; time windows refuse view (422)
type Role = 'user' | 'auditor' | 'admin';
type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet' | 'Rollout' | 'CronJob';
type DenyReason =
  | 'protected_namespace' | 'user_disabled' | 'role' | 'no_grant' | 'grant_expired'
  | 'outside_window' | 'holiday' | 'argo_stale'
  | 'app_scope'; // sync or rollback of an app with cluster-scoped resources (other than its own Namespace objects and kinds in settings.argoSyncClusterKinds): admins only

interface DecisionInfo {
  allowed: boolean;
  reason: DenyReason | 'allowed' | 'admin';
  environment: string;
  grantIds: number[];
  breakGlassId: number | null;
  reopensAt: string | null;   // set when denied by time
  closesAt: string | null;    // earliest of window close, holiday start, grant expiry, break-glass end
}
// What the user may do with a workload, per action.
type AccessMap = Record<Action, DecisionInfo>;
```

## Auth

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/auth/login?next=/path` | Redirects to Keycloak (code flow + PKCE). `next` must be a same-origin path. |
| GET | `/auth/callback` | Keycloak redirect target; sets the session cookie; redirects to `next` (default `/`). |
| GET | `/auth/options` | No login. `{ localLogin: boolean }`: whether the login page shows the local password form (`LOCAL_USERS_ENABLED`). |
| POST | `/auth/local-login` | Only with `LOCAL_USERS_ENABLED` (404 otherwise). No CSRF token; `Origin` must be the portal's (`403 bad_origin`). `{ username, password, next? }` → sets the session cookie, `200 {"redirect": "<next or />"}`. `401 invalid_credentials` for an unknown user, a Keycloak user or a wrong password (indistinguishable); `403 user_disabled` only after the password matched; `429 rate_limited` above 20 attempts per IP or 5 per username per minute. The session lasts at most 8 h. |
| POST | `/auth/logout` | CSRF. Ends the session; responds `200 {"redirect": "<Keycloak logout URL, or />"}` (`/login` for a local user) and the frontend navigates there. |
| GET | `/api/v1/me` | Current user. 401 if not logged in. |

```ts
interface Me {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  teams: { id: number; name: string }[];
  managedTeams: { id: number; name: string }[]; // teams whose members the user may change (My teams); empty for local users
  csrfToken: string;
  breakGlass: BreakGlass | null;     // active or scheduled one, if any
  breakGlassRequest: BreakGlassRequest | null; // own pending request (mode approval), if any; the UI polls /me while it is set
  settings: { breakGlassMode: 'off' | 'self' | 'approval'; breakGlassDefaultMinutes: number; breakGlassMaxMinutes: number; execIdleTimeoutMinutes: number; execMaxSessionMinutes: number; transferMaxMB: number; clusterRegistration: boolean; debugEnabled: boolean; argoUrl: string /* Argo CD in the browser (ARGO_PUBLIC_URL), for app links */; localUsers: boolean /* LOCAL_USERS_ENABLED */ };
  argo: { fetchedAt: string | null; ageSeconds: number | null; stale: boolean };  // stale => project-scoped grants do not match
}

interface BreakGlass {
  id: number; userId: number; username: string; reason: string;
  startedAt: string; expiresAt: string; endedAt: string | null; endedBy: string | null;
  active: boolean;
  scheduled: boolean; // not started yet (startedAt ahead), not cancelled
}
```

## Catalog and workloads (roles `user` and `auditor` per their grants; admins see everything non-protected)

Path segment `{kind}` is lowercase plural: `deployments | statefulsets | daemonsets | rollouts | cronjobs`. `{c}` is the cluster name, `{ns}` the namespace.

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/apps` | `AppSummary[]` — Argo applications on the usable clusters whose namespace the user holds a grant for. |
| GET | `/namespaces` | `NamespaceSummary[]` — for "By namespace" grouping: namespaces read from the usable clusters and those the user's grants name on registered clusters, limited to those the user holds a grant for (admins: all non-protected). `apps`/`argoProjects` annotate them; Argo never adds a namespace. |
| GET | `/clusters/{c}/namespaces/{ns}/workloads` | `WorkloadSummary[]` the user can use (live from Kubernetes). |
| GET | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}` | `WorkloadDetail` |
| GET | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods` | `Pod[]` (needs `view`) |
| GET | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/volumes` | `VolumeClaim[]` (needs `view`): the PVCs the template or the pods name, generic ephemeral volumes' and, for a StatefulSet, every claim of its claim templates (also without a pod), sorted by name with ordinals in order. 409 `volumes_unavailable` on a cluster whose connector chart cannot read PVCs. |
| GET | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/events` | `K8sEvent[]` (needs `logs`) |
| GET | `/clusters/{c}/namespaces/{ns}/events` | `K8sEvent[]`: the newest 200 events of every object in the namespace, newest first. Needs `logs` on the whole namespace (a namespace or Argo project grant; a grant on single workloads gives 403, use the workload's `/events`). |
| GET | `/clusters/{c}/namespaces/{ns}/pods` | `OtherPod[]`: the pods whose owner chain leads to no workload (an operator's pods such as CloudNativePG instances, bare pods, pods of a Job no CronJob owns), sorted by owner, then name. `interface OtherPod extends Pod { owner: { group: string; kind: string; name: string } \| null }` (`owner` is the pod's controller). Needs a grant in the namespace (403 otherwise, like `.../workloads`); without `logs` on the whole namespace the list is empty, since a grant on single workloads cannot cover these pods. |
| GET | `/clusters/{c}/namespaces/{ns}/pods/{pod}/logs/download?…` | Like a workload pod's log download, for an `OtherPod`. Needs `logs` on the whole namespace; a workload's pod gives 403 `pod_in_workload` (read it as the workload's). Audited with the pod and no workload. |
| GET | `/clusters/{c}/namespaces/{ns}/volumes` | `NamespaceClaim[]`: every PVC of the namespace with what uses it, sorted by name with ordinals in order, plus `Missing` ones pods name. Needs `view` on the whole namespace (a grant on single workloads gives 403). `interface NamespaceClaim extends VolumeClaim { owners: { workload: { kind: WorkloadKind; name: string } \| null; other: { group: string; kind: string; name: string } \| null; pods: string[] }[] }`: the workloads whose pods mount it or (StatefulSet) whose claim templates made it, and for pods of no workload their controller (`other`), or neither for a bare pod; `pods` are its pods mounting the claim (empty for a StatefulSet's unmounted claim); `owners` is empty when nothing uses it. 409 `volumes_unavailable` like a workload's `/volumes`. |
| GET | `/clusters/{c}/namespaces/{ns}/traffic` | `TrafficGraph`: how traffic from outside reaches the namespace's pods, like Argo CD's network view. Needs `view` on the whole namespace, so a grant on single workloads is not enough. `interface TrafficGraph { nodes: TrafficNode[]; edges: TrafficEdge[] }`, `interface TrafficNode { id: string; kind: string; namespace: string; name: string; details: string[]; ready: number; total: number; problem: string }` (`id` is `Kind/namespace/name`; `kind` is `Address` (no namespace), `Gateway`, `Waypoint` (an Istio ambient waypoint), `Ingress`, `HTTPRoute`, `GRPCRoute`, `Service`, a workload kind, `ReplicaSet`, `Job` or `Pod`; `ready`/`total` count running pods behind a Service or workload; `problem` is empty unless traffic may not get through; every Service of the namespace is a node; what no `Address`, `Gateway`, `Ingress` or Service whose details say `LoadBalancer` or `NodePort` leads to is reachable only inside the cluster), `interface TrafficEdge { from: string; to: string; labels: string[] }` (labels: host and path, route matches, listener). |
| GET | `/clusters/{c}/namespaces/{ns}/access?kind=&name=` | `AccessGrant[]` ("Who has access" for developers): unexpired grants reaching the namespace, or the workload when `kind` (e.g. `Deployment`) and `name` are given. Same check as listing the namespace / opening the workload; 403 otherwise. `interface AccessGrant { id: number; holder: { kind: 'team' \| 'user'; id: number; name: string; members: string[] }; scope: ScopeView; actions: Action[]; expiresAt: string \| null }` (no note or author; `members` are a team's enabled members). Admins and auditors use `/admin/grants/covering`. |
| GET | `/clusters/{c}/namespaces/{ns}/apps` | `NamespaceApp[]` — Argo CD applications deploying to the namespace (destination or any resource there), from the Argo cache (≤60 s old). Same check as listing the namespace; 403 otherwise. |
| GET | `/clusters/{c}/namespaces/{ns}/cronjobs` | `CronJobSummary[]` incl. recent jobs (user needs `run-job` or `logs` on at least one CronJob; list is filtered to allowed ones) |
| POST | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/restart` | 202 `{ operationId }` (needs `restart`; not for CronJob) |
| DELETE | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods/{pod}` | 204. Deletes one pod of the workload for its controller to replace (needs `restart`; 422 for CronJob). 403 `pod_not_in_workload`; 409 `conflict` when the pod was replaced in between; 409 `pod_delete_unavailable` on a cluster without the chart's `tiphys-pod-delete-only` policy. Audited as `pod.delete` (started, then the outcome) with the pod. |
| POST | `/clusters/{c}/namespaces/{ns}/cronjobs/{name}/run` | 202 `{ operationId, jobName }` (needs `run-job`); 409 `already_running` when `concurrencyPolicy: Forbid` and a job is active |
| POST | `/clusters/{c}/namespaces/{ns}/apps/{appNamespace}/{name}/sync` | Body `SyncAppInput` (optional; left out, a plain sync of the target revision with the app's own sync options and retry) → 202 `{ operationId }`. Syncs an Argo CD application that deploys to the namespace (404 otherwise) with the options of Argo CD's sync dialog; the user is named in the operation's info. Needs `sync` on **every** namespace the app deploys to (destination and resources) and a fresh Argo cache; an app with other cluster-scoped resources needs an admin (`app_scope`), unless their kinds are in `settings.argoSyncClusterKinds`; the `argo.sync` details then name them (`clusterResources`). A `revision` other than the target also needs `rollback`, both decided on the app plus the namespaces and cluster-scoped resources of the revision's manifests (as for a rollback plan); 409 `auto_sync_enabled` for it on an app that syncs automatically unless `dryRun`, 422 for a multi-source app. 422 for a sync option other than those of `SyncAppInput` and the app's own, two prune propagation policies, a resource not in the plan, a retry limit outside 0–10 or a backoff over 1h. 403 names the denying namespace in the audit event. 409 `already_running` when Argo CD has another operation running; 502 `argo_error` when Argo CD fails or refuses (e.g. Replace turned off on its API server, or `override` missing for another revision when `application.sync.requireOverridePrivilegeForRevisionSync` is on). Audited as `argo.sync` (started with `prune`, `dryRun`, `applyOnly`, `force`, `revision`/`targetRevision`, `syncOptions`, `retry`, `resources` and `toPrune` (≤ 200), then the outcome). |
| GET | `/clusters/{c}/namespaces/{ns}/apps/{appNamespace}/{name}/sync-plan?revision=` | `ArgoSyncPlan`: what a sync would do. Needs `sync` on the app as it is now (a denial is audited). For the target revision (no or the same `revision`) the app's managed resources with their diffs, like `diff`, audited as `argo.diff` before Argo CD is asked; for another revision the revision's manifests against what the app manages now, without diffs, and the decision `POST .../sync` would make (not audited). 422 for a malformed revision or a multi-source app with one; 502 `argo_error` / `cluster_error`. |
| GET | `/clusters/{c}/namespaces/{ns}/apps/{appNamespace}/{name}/status` | `ArgoAppStatus`: health and sync (with messages), `status.conditions`, the resources Argo CD does not assess as Healthy (`unhealthy`, each with its health message) and the last operation with its per-resource results, read from Argo CD on each call. Same check as listing the namespace's apps (checked before the app is looked up, so 404 reveals nothing); 502 `argo_error`. |
| GET | `/clusters/{c}/namespaces/{ns}/apps/{appNamespace}/{name}/history` | `ArgoDeploy[]`: the last 10 deploys of `status.history`, newest first, each with its commit (author, message) when Argo CD can describe the revision (Git, single source), `portalUser`/`portalAction` (`argo.sync` or `argo.rollback`) when the audit shows it was started through the portal (matched by the operation's `startedAt`; Argo CD's `initiatedBy` is then the token's account), and `rollbackBlocked`: `current`, `auto_sync`, `multi_source`, `source_changed` (the deploy's source differs from the app's current one but for `targetRevision`) or null. Same check as `status`. |
| GET | `/clusters/{c}/namespaces/{ns}/apps/{appNamespace}/{name}/history/{id}/rollback` | `ArgoRollbackPlan`: what rolling back to deploy `id` would do. Reads the manifests of the app's current source at the deploy's revision from Argo CD (`applications, get`) and places them with the cluster's discovery (as `tiphys:user`): a namespaced object without a namespace goes to the destination, a kind the cluster does not serve counts as cluster-scoped. Needs `rollback` on the app as it is now (a denial is audited); the plan's own decision is not audited. 409 `auto_sync_enabled`; 422 for a deploy not in the history, the current one, a multi-source app or a changed source; 502 `argo_error` / `cluster_error`. |
| POST | `/clusters/{c}/namespaces/{ns}/apps/{appNamespace}/{name}/history/{id}/rollback` | Body `{ prune?: boolean; dryRun?: boolean }` (optional) → 202 `{ operationId }`. Rolls the app back to deploy `id`, like Rollback in Argo CD; with `prune` what the plan `kept` is deleted (but for what is annotated `Prune=false`). Allowed only when the plan's decision is (`rollback` on every namespace of the app and of the revision, a fresh Argo cache, `app_scope` for cluster-scoped resources of either). Argo CD's rollback request carries no info, so the user is named only in the audit: `argo.rollback` (started, with `historyId`, `revision`, `prune`, `dryRun`, `toPrune`, `namespaces`, `clusterResources`; then the outcome with `operationStartedAt`). Same errors as the plan, plus 409 `already_running`. Progress on `/operations/{id}/stream` like a sync. The app is then OutOfSync with Git until the next sync. |
| GET | `/clusters/{c}/namespaces/{ns}/apps/{appNamespace}/{name}/diff` | `ArgoDiff`: what a sync would change, from Argo CD's managed resources (normalized live vs predicted state): `changed`, `missing` (only in Git) or `extra` (only in the cluster; pruned only by a sync that prunes), each with a unified YAML diff without `status`, managed fields and server-set metadata; hooks left out; Secrets listed with `hidden: true` and no content. At most 200 resources and 2,000 lines per diff. It shows manifests, so it needs what a sync needs (`sync` on every namespace of the app) and is audited as `argo.diff` before Argo CD is asked. |
| GET | `/operations/{id}/stream` | Server-Sent Events for restart / run / sync progress (see below). Only the operation's owner or an admin. |
| GET | `/live?ns={cluster}/{namespace}&ns=...` | Server-Sent Events: what changes in 1–10 namespaces (see below). `422` for a bad or missing `ns`, `429 rate_limited` over 8 open streams per user. |
| GET | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods/{pod}/logs/download?container=&previous=&tailLines=&sinceSeconds=&timestamps=` | `text/plain` attachment, capped at 50 MB. Header `X-Tiphys-Truncated: true` when capped. Needs `logs`. |
| GET | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods/{pod}/file?container=&path=` | One file of a regular container as an `application/octet-stream` attachment named after the path, with `Content-Length` and `X-Tiphys-Sha256`. Needs `file-download`. The portal reads the whole file and stores its copy before sending (see spec, File transfer). `container` is required; `path` absolute and clean (422 `invalid`). 413 `file_too_large` over `transferMaxMB`; 422 `file_failed` when the container refuses (`message`: e.g. `cat: /x: No such file or directory`); 503 `copy_storage_unavailable`; 429 `rate_limited` over 2 transfers per user or 8 in the portal. Audited as `file.download` (started with `path`, `transferId`; then the outcome with `bytes`, `sha256`, `objectKey`). |
| POST | `/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods/{pod}/file?container=&path=&overwrite=` | The raw request body (`application/octet-stream`) written to one file of a regular container → `{ bytes: number; sha256: string }`. Needs `file-upload`. Without `overwrite=true` an existing file is refused (422 `file_failed`). Other errors and the audit (`file.upload`, plus `overwrite`) as for the download; the copy is stored before the container is written, so even a refused upload keeps it. |
| GET | `/catalog/argo-projects` | `string[]` (any logged-in user, for pickers and the request form). |
| GET | `/catalog/clusters` | `{ name, environment }[]`. Protected clusters (`tiphys/protected`) are listed for admins only. |
| GET | `/catalog/clusters/{c}/namespaces` | `string[]` — namespaces read from the cluster itself, protected ones removed; empty when the cluster cannot be read, and for non-admins on a protected cluster. Cached for 30 s. |
| GET | `/catalog/clusters/{c}/namespaces/{ns}/workloads` | `{ kind, name }[]` (live; protected namespaces refused; `404` for non-admins on a protected cluster). |

```ts
interface AppSummary {
  name: string;               // Argo application
  project: string;
  cluster: string;
  namespace: string;          // destination namespace
  environment: string;
  health: 'Healthy' | 'Progressing' | 'Degraded' | 'Suspended' | 'Missing' | 'Unknown';
  sync: 'Synced' | 'OutOfSync' | 'Unknown';
  workloadCount: number | null;   // null until loaded
  access: Action[];               // actions the user may currently do on this app's namespace (union)
}

interface NamespaceApp {
  name: string; project: string;
  appNamespace: string;               // namespace of the Application object (Argo link: {argoUrl}/applications/{appNamespace}/{name})
  health: string; sync: string;       // 'Unknown' when Argo reports none
  lastSyncAt: string | null;          // status.operationState.finishedAt; null if never synced or a sync is running
  lastSyncPhase: 'Running' | 'Succeeded' | 'Failed' | 'Error' | 'Terminating' | null;
  access: { sync: DecisionInfo; rollback: DecisionInfo }; // the whole app: allowed only if allowed on every namespace it deploys to; a rollback to a deploy is decided again with that deploy's resources (ArgoRollbackPlan)
  syncNamespace: string;              // the namespace the sync decision is about (the one that denied, else the destination)
  adminOnlyResources: string[];       // cluster-scoped resources ("Kind.group/name", core kinds "Kind/name"; other than its own Namespaces and allowed kinds) that leave the sync to admins; empty unless access.sync.reason is app_scope
  autoSync: boolean;                  // spec.syncPolicy.automated: Argo CD refuses a rollback
  multiSource: boolean;               // spec.sources: rolled back in Argo CD only
}

interface ArgoResourceRef { group: string; kind: string; namespace: string; name: string } // namespace '' when cluster-scoped

interface ArgoRollbackPlan {
  id: number; revision: string;       // the deploy
  decision: DecisionInfo;             // rollback on what the app manages now plus what the revision deploys
  decisionNamespace: string;          // the namespace the decision is about (the one that denied, else the destination)
  adminOnlyResources: string[];       // like NamespaceApp.adminOnlyResources, for both; empty unless decision.reason is app_scope
  added: ArgoResourceRef[];           // in the revision, not managed now (hooks included)
  kept: ArgoResourceRef[];            // managed now, not in the revision: they stay, unless the rollback prunes
  truncated: boolean;                 // more than 200 in either list
}

interface ArgoRetry { limit: number; backoff: { duration: string; factor: number; maxDuration: string } | null } // durations like "5s"

interface SyncAppInput {              // every field optional
  revision?: string;                  // another than the target needs rollback too (see POST .../sync)
  prune?: boolean; dryRun?: boolean;
  applyOnly?: boolean;                // the apply strategy: hooks are skipped
  force?: boolean;
  syncOptions?: string[];             // replaces the app's own: Validate=false, CreateNamespace=true, PruneLast=true, ApplyOutOfSyncOnly=true,
                                      // RespectIgnoreDifferences=true, ServerSideApply=true, Replace=true, FailOnSharedResource=true,
                                      // PrunePropagationPolicy=foreground|background|orphan, and any option the app sets itself
  retry?: ArgoRetry;                  // replaces the app's own; limit 0 for none
  resources?: ArgoResourceRef[];      // only these (from the plan), at most 500
}

interface ArgoSyncPlan {
  revision: string | null;            // null for the target revision
  targetRevision: string;             // spec.source.targetRevision ("HEAD" when unset; "" for multi-source)
  autoSync: boolean;
  decision: DecisionInfo;             // the target: sync on the app; another revision: sync and rollback on the app plus what it deploys
  decisionAction: 'sync' | 'rollback';// what the decision is about
  decisionNamespace: string;
  adminOnlyResources: string[];       // empty unless decision.reason is app_scope
  resources: (ArgoResourceRef & {
    state: 'changed' | 'missing' | 'extra' | 'synced' | 'present'; // present: managed now and in the other revision (changes unknown)
    diff: string; hidden: boolean; truncated: boolean;             // as in ArgoDiff; diffs only for the target revision
    prunable: boolean;                // extra and not annotated Prune=false: a pruning sync deletes it
  })[];                               // what changes first, hooks left out, at most 200
  truncated: boolean;
  defaults: { syncOptions: string[]; retry: ArgoRetry | null }; // the app's spec.syncPolicy
}

interface NamespaceSummary {
  cluster: string; namespace: string; environment: string;
  apps: string[]; argoProjects: string[];
  access: Action[];
}

interface WorkloadSummary {
  kind: WorkloadKind; name: string; namespace: string; cluster: string; environment: string;
  desired: number; ready: number;       // for CronJob both 0
  suspended?: boolean; schedule?: string;
  access: AccessMap;
}

interface WorkloadDetail extends WorkloadSummary {
  argoApp: string | null;
  strategy: string; updated: number; available: number;
  images: string[]; createdAt: string; lastRolloutAt: string | null;
  podDelete: boolean;  // the cluster's privilege check found tiphys-pod-delete-only and the kind is not CronJob: offer Delete pod
  volumeClaims: boolean; // the pod template mounts PVCs or the StatefulSet has claim templates: the pods show their PVCs
  namespaceView: boolean; // view on the whole namespace: link PVCs to the namespace's Volumes tab
}

interface Pod {
  name: string; phase: string; ready: string /* "2/2" */; restarts: number; node: string; createdAt: string;
  lastTermination: string | null; lastTerminatedAt: string | null;
  job: string | null;   // the controlling Job, for a CronJob's pods
  containers: {
    name: string; image: string; ready: boolean; state: string; stateReason: string; restartCount: number;
    lastState: string | null; lastReason: string | null; lastExitCode: number | null;
    exitCode: number | null;  // of the current state when terminated (a finished Job pod)
    lastStartedAt: string | null; lastFinishedAt: string | null; memoryLimit: string | null; init: boolean;
  }[];
  volumes: { name: string; claim: string; readOnly: boolean }[];  // PVC-backed; a generic ephemeral volume's claim is <pod>-<volume>
}

interface VolumeClaim {
  name: string;
  phase: string;  // Bound | Pending | Lost | Terminating; Missing: a pod or the template names a PVC that does not exist
  requested: string | null; capacity: string | null /* until bound */; accessModes: string[] /* ReadWriteOnce, ... */;
  storageClass: string | null; volumeMode: string | null; resizing: boolean;
  mountedBy: { pod: string; volume: string; readOnly: boolean }[];  // empty for a StatefulSet's claim left by a scale-down
  createdAt: string | null;
}

interface K8sEvent {
  type: 'Normal' | 'Warning'; reason: string; message: string; object: string;
  count: number; firstSeen: string; lastSeen: string;
}

interface CronJobSummary extends WorkloadSummary {
  lastScheduleAt: string | null; lastSuccessfulAt: string | null;
  nextScheduleAt: string | null;  // null when suspended or the schedule or time zone cannot be read
  timeZone: string | null;        // spec.timeZone; null = the controller's, and nextScheduleAt is computed in UTC
  successfulJobsHistoryLimit: number; failedJobsHistoryLimit: number;  // Kubernetes defaults 3 and 1
  lastResult: 'succeeded' | 'failed' | 'running' | null;
  activeJobs: number; concurrencyPolicy: string;
  recentJobs: JobSummary[];       // newest first: every Job the cluster still keeps, at most 50
}
interface JobSummary {
  name: string; cronJob: string; triggeredBy: string | null; manual: boolean;
  status: 'running' | 'succeeded' | 'failed'; active: number; succeeded: number;
  failed: number;       // failed attempts (pods)
  completions: number;
  startedAt: string | null; finishedAt: string | null;
  reason: string | null; message: string | null;  // of the Failed condition, e.g. BackoffLimitExceeded
  podNames: string[];   // the pods the Job controls, newest first (the latest attempt first)
}
```

### Operation stream (SSE)

`GET /operations/{id}/stream` → `text/event-stream`, events with JSON `data`:

- `event: progress` — restart: `{ desired, updated, ready, available }`; run-job: a `JobSummary`; sync and rollback: `{ phase, message, synced, failed, total }` (`phase` is `Pending` until Argo CD starts the operation, then its `operationState.phase`; counts are the sync result's resources).
- `event: done` — `{ outcome: 'succeeded' | 'failed' | 'timed_out', message: string }`. The server then closes the stream.

### Live changes (SSE)

`GET /live?ns=<cluster>/<namespace>` (repeated, 1–10) → `text/event-stream`. One stream per browser tab follows the namespaces the open page shows; the pages refetch their data when something changes, and notable changes become toasts. The server watches pods and events in each namespace as `tiphys:user` and attributes them to their workload through the owner chain; the changes of pods no workload owns (`OtherPod`) and their events come with an empty `kind` and `name`, other events are dropped. Events from before the stream are not sent.

- `retry: 3000`, then `event: ready` — `{ namespaces: { cluster, namespace, error? }[] }`. `error` (`denied` | `invalid` | `not_found` | `cluster_error`) means that namespace is not followed (it needs a grant there, like `.../workloads`; a denial is audited). After a reconnect the client should refetch, since changes may have been missed.
- `event: change` — a `LiveChange`, decided on its own against the current policy: with `logs` on the workload everything is sent; with only other actions on it, `workload` and the rollout changes (the counts the workload list shows) are sent and every other change becomes `{ type: 'workload' }` without details; without a grant on the workload nothing. An `OtherPod`'s changes need `logs` on the whole namespace.
- `event: end` — `{ reason: EndReason }` before the server closes the stream. It does so after 10 minutes (`max_duration`; the browser reconnects, which checks the login again), when the login session ends or the user is disabled.
- A `: ping` comment every 25 s keeps proxies from closing the stream.

```ts
interface LiveChange {
  cluster: string; namespace: string;
  kind: WorkloadKind | ''; name: string;   // the workload it belongs to; empty for an OtherPod
  type: 'pod_added' | 'pod_removed' | 'pod_updated'   // phase, readiness, terminating
      | 'pod_restarted'                               // a container restarted
      | 'workload'                                    // something changed; status when the counts were read
      | 'rollout_started' | 'rollout_complete' | 'rollout_failed'
      | 'event';                                      // a warning, or a CronJob's Job starting (SuccessfulCreate) or finishing
  pod?: string; phase?: string;                       // pod changes
  container?: string; reason?: string; exitCode?: number;  // pod_restarted: how the container last ended
  status?: { desired: number; updated: number; ready: number; available: number; complete: boolean; failed: boolean; message: string };
  event?: K8sEvent;                                   // event; a repeating event is sent at most every 30 s
}
```

A rollout is a new revision of the workload (Deployment revision, StatefulSet update revision, DaemonSet generation, Rollout pod hash or restart), seen when its pods change; it is followed until it completes or fails (at most 15 minutes). Scaling is a `workload` change.

## WebSockets (logs, exec, watch)

Authenticated by the session cookie; the server checks `Origin` equals the portal's origin and the `csrf` query parameter equals the CSRF token (browsers cannot set headers on WebSockets): `?csrf=<csrfToken>`. Paths:

- Logs: `GET /api/v1/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods/{pod}/logs/stream?container=&previous=&follow=true&tailLines=100&sinceSeconds=&timestamps=`; an `OtherPod`'s: `GET /api/v1/clusters/{c}/namespaces/{ns}/pods/{pod}/logs/stream?…` (needs `logs` on the whole namespace)
- Exec: `GET /api/v1/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods/{pod}/exec?container=&shell=/bin/sh&cols=80&rows=24` — `shell` is `/bin/sh` (default) or `/bin/bash`, which falls back to `/bin/sh` in containers without bash (the UI's default).
- Debug: `GET /api/v1/clusters/{c}/namespaces/{ns}/workloads/{kind}/{name}/pods/{pod}/debug?container=&shell=/bin/sh&cols=80&rows=24` — exec in a new debug container (`DEBUG_IMAGE`) that shares `container`'s processes and the pod's network. Needs the `exec` action and is an exec session in every other way (recorded, re-evaluated, same limits). Registered only when `me.settings.debugEnabled`. The upgrade waits until the container runs (up to 45 s).
- Live watch (admin/auditor, read-only): `GET /api/v1/sessions/{id}/watch`

Framing: **binary frames carry raw bytes** (server→client: log chunk / terminal output; client→server on exec: stdin). **Text frames carry JSON control messages.**

Server → client control messages:

```ts
type ServerControl =
  | { type: 'ready'; sessionId?: string; startedAt: string; closesAt: string | null; idleTimeoutSeconds?: number; maxDurationSeconds?: number; environment: string; breakGlassId: number | null }
  | { type: 'warning'; code: 'closing_soon'; closesAt: string; reason: string /* outside_window | holiday | grant_expired | break_glass_ended | max_duration | idle_timeout | portal_restart */; message: string }
  | { type: 'warning_cleared'; reason: 'idle_timeout' }    // exec: input withdrew the idle warning
  | { type: 'closes_at'; closesAt: string | null }       // re-evaluation moved the deadline
  | { type: 'truncated' }                                 // log tail dropped data
  | { type: 'end'; reason: EndReason; message: string };  // followed by a normal close
type EndReason =
  | 'client_closed' | 'process_exited' | 'idle_timeout' | 'max_duration' | 'outside_window' | 'holiday'
  | 'grant_revoked' | 'grant_expired' | 'user_disabled' | 'role_changed' | 'terminated_by_admin'
  | 'break_glass_ended' | 'recording_failed' | 'cluster_error' | 'portal_restart' | 'abandoned' | 'denied';
```

Client → server control messages (exec only): `{ type: 'resize', cols: number, rows: number }`, `{ type: 'ping' }`. Origin, CSRF and login failures are rejected **before the upgrade** as normal HTTP errors. Everything else that stops a stream from opening (denied by `Decide`, protected namespace, recording storage unavailable, pod not in workload, cluster error) is returned **after** the upgrade, because browsers cannot read the status or body of a rejected WebSocket handshake: the server sends one `end` message and closes with code 1008. The `end` message then carries `reason` (`denied`, `recording_failed` or `cluster_error`), `code` (`denied`, `recording_unavailable`, `pod_not_in_workload`, `invalid`, `forbidden_role`, `not_found`, `cluster_error`; for debug also `debug_unavailable` — the cluster lacks the chart's debug policy — and `debug_failed` — the cluster refused or could not start the container, `message` says why), `message`, and for `denied` a `decision: DecisionInfo` with `reopensAt` / `closesAt`. Nothing was opened on the cluster and the refusal is audited.

## Access, requests, break-glass

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/my/access` | `MyAccess` (own grants and own requests; `user` and `auditor`) |
| GET | `/my/teams` | `ManagedTeamView[]`: the teams the caller manages (`[]` for most users and for local users). `interface ManagedTeamView { id: number; name: string; description: string; members: { id: number; username: string; displayName: string }[]; grants: { id: number; scope: ScopeView; actions: Action[]; expiresAt: string \| null; expired: boolean }[]; requests: AccessRequest[] }` (the team's grants, what a new member receives, with no note or author; and the team's access requests by any of its managers, newest first). |
| GET | `/my/teams/candidates` | `{ id, username, displayName }[]`: enabled Keycloak users a manager may add. 403 `forbidden_role` unless the caller manages a team. |
| POST | `/my/teams/{id}/members` | `{ userId }` → 204. Manager of that team only (403 `forbidden_role` otherwise, also for an unknown team; admins may too). 422 for an unknown, disabled or local user (an admin adds local users). Adding a member again changes nothing. Audited as `admin.change` (`entity: team`, `operation: add_member`, `after: { userId, username }`) by the manager; admins are notified. |
| DELETE | `/my/teams/{id}/members/{userId}` | → 204. Same rule; any member may be removed, also one an admin added. Audited as `remove_member` (`before`). Removing a non-member changes nothing. |
| GET | `/access-requests` | Own requests for `user`; all (optionally `?status=pending`) for `admin`/`auditor`. |
| POST | `/access-requests` | `user` or `auditor`. `CreateAccessRequest` → `AccessRequest`. `422` for a protected namespace or a protected cluster. With `teamId` the request is for that team: 403 `forbidden_role` unless the caller manages it (local users never do); the audit details and notifications name the team. |
| POST | `/access-requests/{id}/approve` | admin. Body `{ note?: string, durationHours?: number \| null, actions?: Action[], separate?: boolean }` (override of the requested duration; `actions` replaces the requested ones, fewer or more, as long as they fit the scope — e.g. no `sync` on a `workloads` scope; the `access_request.decide` audit details carry `requestedActions` and `actions`). In the same transaction it adds the actions to the requester's own unexpired grant on exactly the same scope (workloads as a set) that ends no later than the approved access — the longest of them; that grant then takes the new expiry — or, when there is none or `separate` is true, creates a grant. `resultingGrantId` is that grant; the audit details carry `merged` and, when merged, the grant's `before`/`after` actions and expiry. A user's request never changes a team grant. A team's request (`team` set) works the same on the **team's** grants: it adds to the team's own grant on the same scope or creates a team grant, never one of the requester's (audit details carry `teamId` and `team`). Returns `AccessRequest`. |
| POST | `/access-requests/{id}/reject` | admin. Body `{ note?: string }` |
| POST | `/access-requests/batch` | `user` or `auditor`. Body `{ cluster: string; namespaces: string[]; actions: Action[]; durationHours?: number \| null; reason: string; teamId?: number }` → `AccessRequest[]` (201): one `namespace` request per namespace (duplicates dropped, 2–20), sharing a `batchId`, created in one transaction — all or, with 422 naming it (`namespaces` or `cluster`), none for a protected namespace or cluster or an invalid name. `teamId` as for a single request. Each request is audited as `access_request.create` (details carry `batchId`, `batchSize`); one notification announces the batch. |
| POST | `/access-requests/batch/{batchId}/decide` | admin. Body `{ approve?: number[]; note?: string; durationHours?: number \| null; actions?: Action[]; separate?: boolean }` → `AccessRequest[]`: the requests in `approve` are approved like `/approve` with these options (each merges into its own same-scope grant), every other one is rejected; `note` goes on all. One transaction: 409 `conflict` naming a request that is no longer pending (nothing changes), 422 for an id outside the batch or actions that do not fit. Audited per request (`access_request.decide`, details carry `batchId`); one notification goes to the requester. `/approve` and `/reject` refuse a request of a batch with 409. |
| POST | `/break-glass` | role `user` or `auditor`. Body `{ reason: string /* ≥ 20 chars */, durationMinutes?: number, startsAt?: string /* ISO; omitted: now */ }` → `BreakGlass`. With `startsAt` it is scheduled: it applies from then (up to a minute ahead or five minutes past counts as now; more than five minutes past or beyond 7 days → 422 on `startsAt`). `409` while the user has one active or scheduled (one at a time). Audited as `break_glass.start` with `startsAt` in the details. |
| POST | `/break-glass/{id}/end` | owner or admin. Before a scheduled one starts it cancels it (`break_glass.end` details carry `beforeStart: true`). `409` once it is over. |
| GET | `/break-glass` | admin/auditor: recent ones (`BreakGlass[]`, newest first). |
| POST | `/break-glass/requests` | role `user` or `auditor`, mode `approval` (`403 break_glass_disabled` when off, `409` in mode `self`). Body as `POST /break-glass` (`startsAt`: the requested start, same limits) → `201 BreakGlassRequest`. `409` with a pending request or an active or scheduled break-glass. |
| GET | `/break-glass/requests?status=` | admin/auditor: up to 200, newest first. A pending request past its expiry reads as `expired`. |
| POST | `/break-glass/requests/{id}/approve` | admin. Body `{ note?: string, durationMinutes?: number /* omitted or 0: as requested; 1..max */ }`. Starts the break-glass now, or at the request's `startsAt` if that is later; `409` if no longer pending or the requester already has one active or scheduled, `403 break_glass_disabled` when off. → `BreakGlassRequest` |
| POST | `/break-glass/requests/{id}/reject` | admin. Body `{ note?: string }` → `BreakGlassRequest` |
| POST | `/break-glass/requests/{id}/cancel` | the requester only → `BreakGlassRequest` |

```ts
interface BreakGlassRequest {
  id: number; userId: number; username: string; reason: string;
  durationMinutes: number;             // requested
  startsAt: string | null;             // requested start; null: when approved
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';
  decidedBy: string | null;            // 'system' when expired
  decidedAt: string | null; decisionNote: string | null;
  approvedMinutes: number | null;      // approved: the duration the admin approved
  breakGlassId: number | null;         // approved: the break-glass it started
  createdAt: string;
  expiresAt: string;                   // when it expires if still pending (createdAt, or startsAt if later, + the setting)
}

interface MyAccess {
  grants: {
    id: number; holder: { kind: 'team' | 'user'; name: string };
    scope: ScopeView; actions: Action[]; expiresAt: string | null; note: string; expired: boolean;
  }[];
  teams: { id: number; name: string }[];
  breakGlass: BreakGlass | null;
  requests: AccessRequest[];
}

interface ScopeView {
  kind: 'argo_project' | 'namespace' | 'workloads' | 'cluster' | 'environment';
  argoProject?: string; cluster?: string; namespace?: string;
  workloads?: { kind: WorkloadKind; name: string }[];
  environment?: string;            // environment scope
}
// cluster (cluster only) and environment (environment only) are admin grants; a request with them is 422.

interface CreateAccessRequest {
  scope: ScopeView; actions: Action[];
  durationHours: number | null;   // null = permanent
  reason: string;
  teamId?: number;                 // for a team the caller manages: approval grants the team
}
interface AccessRequest {
  id: number; userId: number; username: string; scope: ScopeView; actions: Action[];
  durationHours: number | null; reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  decidedBy: string | null; decidedAt: string | null; decisionNote: string | null;
  resultingGrantId: number | null; createdAt: string;
  team: { id: number; name: string } | null; // a manager's request for their team (userId is the manager)
  batchId: string | null; // requests filed together (POST /access-requests/batch); decided as a whole
}
```

## Sessions, recordings, audit (admin and auditor; users get 403)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/sessions?user=&cluster=&namespace=&environment=&status=active\|ended&breakGlass=true&from=&to=&limit=&before=` | `ExecSessionView[]` newest first (`before` = ISO start time for paging). `status=active` lists only the sessions this portal process holds (`active: true`); rows still open in the database but held by no process (shown "Not live") appear only without it |
| GET | `/sessions/{id}` | `ExecSessionView & { commands: { at: string; offsetSeconds: number; text: string }[] }` — command list is best-effort |
| GET | `/sessions/{id}/recording` | asciicast v2 (`application/x-asciicast`), assembled from the segments. Writing this read is itself audited. |
| POST | `/sessions/{id}/terminate` | admin. 204. Stream ends within 5 s. |
| GET | `/audit?from=&to=&user=&eventType=&action=&result=&cluster=&namespace=&environment=&breakGlassId=&breakGlass=true&sessionId=&entity=&entityId=&operation=&q=&limit=50&cursor=` | `{ items: AuditEvent[]; nextCursor: string \| null }`. `breakGlass=true` keeps only events under some break-glass (`breakGlassId` names one). `entity`/`entityId`/`operation` match an admin change's `details.entity`/`details.id`/`details.operation` (e.g. `entity=team&entityId=12`, the Teams page's change history; `entity=grant&operation=delete`, the Audit log's Action filter). |
| GET | `/audit/export.csv?...same filters...` | CSV, max 10,000 rows |
| GET | `/audit/{id}/file` | The stored copy of the file a `file.download` or `file.upload` event names (its `details.objectKey`), as an attachment. 404 for any other event. Audited as `file.copy` (`eventId`, `transferUser`, `path`). |

```ts
interface ExecSessionView {
  id: string; userId: number; username: string;
  cluster: string; namespace: string; workloadKind: WorkloadKind | null; workloadName: string | null;
  pod: string; container: string; shell: string; environment: string;
  debugContainer: string | null; // debug session: the ephemeral container it added; container is its target
  breakGlassId: number | null;
  startedAt: string; endedAt: string | null; durationSeconds: number | null;
  endReason: EndReason | null; recordingBytes: number; active: boolean;
}

interface AuditEvent {
  id: number; at: string; userId: number | null; username: string;
  eventType: string; action: Action | null;
  cluster: string | null; namespace: string | null; workloadKind: string | null; workloadName: string | null;
  pod: string | null; container: string | null; environment: string | null;
  result: 'allowed' | 'denied' | 'succeeded' | 'failed';
  reason: string | null; breakGlassId: number | null; sessionId: string | null;
  details: Record<string, unknown> | null; sourceIp: string | null; userAgent: string | null;
}
```

## Admin (role `admin`; `GET` also allowed for `auditor` = read-only configuration)

Every mutation writes an audit event with before/after in `details`. 409 on the "last admin" rule.

```ts
interface UserView {
  id: number; username: string; displayName: string; role: Role; disabled: boolean;
  keycloakBound: boolean; local: boolean /* portal password, never Keycloak */; lastLoginAt: string | null; teams: { id: number; name: string }[];
  activeSessions: number;
}
interface TeamView { id: number; name: string; description: string; members: { id: number; username: string; displayName: string }[]; managers: { id: number; username: string; displayName: string }[] }
interface GrantView {
  id: number; holder: { kind: 'team' | 'user'; id: number; name: string };
  scope: ScopeView; actions: Action[]; expiresAt: string | null; note: string; expired: boolean;
  createdBy: string; createdAt: string; environment: string | null;
}
interface GrantInput { holder: { kind: 'team' | 'user'; id: number }; scope: ScopeView; actions: Action[]; expiresAt: string | null; note: string }
interface TimeWindowView {
  id: number; name: string; scopeKind: 'global' | 'environment' | 'cluster' | 'argo_project' | 'team'; scopeValue: string | null;
  actions: Action[]; daysOfWeek: number[] /* 0 = Sunday */; startTime: string /* HH:MM */; endTime: string /* <= startTime crosses midnight; == startTime is 24h */;
  timezone: string; effect: 'allow_inside' | 'deny_inside'; enabled: boolean;
}
interface HolidayView { id: number; date: string /* YYYY-MM-DD */; title: string; environments: string[] /* empty = all */ }
interface ClusterView {
  name: string; environment: string | null; reachable: boolean; kubernetesVersion: string | null;
  privilegeCheckOk: boolean; privilegeViolations: string[]; admissionMode: 'vap' | 'kyverno' | 'none';
  lastCheckAt: string | null; usable: boolean;
  credentialLoaded: boolean;   // false: the annotated Secret is missing or was rejected; the cluster stays listed
  environmentFromSecret: boolean; // the Secret's tiphys/environment annotation sets environment; PUT .../clusters/{name} is 409 then
  protected: boolean;          // the Secret's tiphys/protected annotation: hidden from access requests, grants still work
}
interface SettingsView {
  execMaxSessionMinutes: number; execIdleTimeoutMinutes: number;
  transferMaxMB: number;              // 1–1024: the largest file a download or upload moves. Optional on PUT: left out, it is kept.
  breakGlassMode: 'off' | 'self' | 'approval'; // off: nobody can start break-glass, active ones stop overriding time rules; approval: requested, then approved by an admin
  breakGlassDefaultMinutes: number; breakGlassMaxMinutes: number;
  breakGlassRequestMaxAgeMinutes: number;      // a pending break-glass request expires after this
  retentionAuditDays: number; retentionRecordingsDays: number;
  rocket: { webhookUrl: string; channel: string; events: Record<'break_glass_started' | 'break_glass_requested' | 'request_created' | 'request_decided' | 'exec_in_prod' | 'file_upload_in_prod' | 'admin_changes', boolean> };
  lokiRetentionInfo: string | null;   // informational only
  argoSyncClusterKinds: string[];     // cluster-scoped kinds ("Kind.group", ≤50) that do not leave an app's sync to admins; core kinds, rbac/admissionregistration/apiextensions/apiregistration groups, StorageClass and PriorityClass are refused (422). Optional on PUT: left out, it is kept.
}
type ApiPermission =
  | 'time_windows:read' | 'time_windows:create' | 'time_windows:update' | 'time_windows:delete'
  | 'holidays:read' | 'holidays:create' | 'holidays:update' | 'holidays:delete'
  | 'settings:read' | 'settings.break_glass:write' | 'settings.exec:write' | 'settings.retention:write' | 'settings.notifications:write';
interface ApiTokenView {
  id: number; name: string; description: string; prefix: string /* "tph_" + 8 characters, to recognize it */;
  permissions: ApiPermission[]; createdBy: string; createdAt: string; expiresAt: string | null /* null: never */;
  lastUsedAt: string | null /* updated at most once a minute */; revokedAt: string | null; revokedBy: string;
  status: 'active' | 'expired' | 'revoked';
  token?: string; // only in the POST response
}
interface ApiTokenInput { name: string; description?: string; permissions: ApiPermission[]; expiresAt?: string | null }
interface DecisionExplain extends DecisionInfo { cluster: string; namespace: string; workload: string | null; action: Action; evaluatedAt: string; userRole: Role; teams: string[]; matchedGrants: GrantView[] }
```

| Method | Path | Notes |
| --- | --- | --- |
| GET / POST | `/admin/users` | POST `{ username, displayName?, role, password? }` pre-creates a user; with `password` (needs `LOCAL_USERS_ENABLED`, at least 12 characters, at most 72 bytes; `422` on `password` otherwise) it creates a local user |
| PUT | `/admin/users/{id}/password` | `{ password }` sets a local user's password (`422` for a Keycloak user) and ends their sessions and streams. Audited without the password. |
| PATCH | `/admin/users/{id}` | `{ role?, disabled?, displayName? }`. Disabling ends sessions and streams within 5 s. |
| GET / POST | `/admin/teams` | POST `{ name, description }` |
| PATCH / DELETE | `/admin/teams/{id}` | PATCH `{ name?, description? }` |
| PUT | `/admin/teams/{id}/members` | `{ userIds: number[] }` |
| PUT | `/admin/teams/{id}/managers` | `{ userIds: number[] }` → 204. Replaces the team's managers (they need not be members); 422 for a local user. Audited as `set_managers`. |
| GET / POST | `/admin/grants` | GET filters: `holderKind, holderId, scopeKind, cluster, argoProject, action, expiring=true, expired=true`. `GrantView.environment` is the namespace's environment for namespace/workloads grants, the scope's for environment grants, else null. |
| POST | `/admin/grants/batch` | `GrantInput & { namespaces: string[] }` with `scope: { kind: 'namespace', cluster }` → `GrantView[]` (201): the same grant on each namespace (duplicates dropped, 2–50), one grant each, created in one transaction — all or, with 422 `namespaces` naming it, none for a protected or invalid namespace. Existing grants are left alone (like `POST /admin/grants`). Each is audited as `admin.change` (`entity: grant`, `operation: create`, `id`, details `batchId`, `batchSize`); one notification. |
| GET | `/admin/grants/covering` | `?cluster=&namespace=&kind=&name=` → `GrantView[]`: grants whose scope reaches the namespace or workload (namespace, Argo project, cluster, environment, workloads grants), expired ones included. Without `kind`/`name` a workloads grant in the namespace counts. 422 without cluster/namespace. |
| PUT / DELETE | `/admin/grants/{id}` | PUT takes `GrantInput` |
| POST | `/admin/access-check` | `{ userId, cluster, namespace, workload?: {kind,name}, action, at?: string }` → `DecisionExplain` (the "access checker") |
| GET / POST | `/admin/time-windows` | |
| PUT / DELETE | `/admin/time-windows/{id}` | |
| PATCH | `/admin/time-windows/{id}` | Changes only the fields sent (any of `TimeWindowView` but `id`; a list such as `actions` is replaced whole), e.g. `{ "enabled": false }` → `TimeWindowView`. The result is validated like a PUT. Unknown fields and an empty body are refused (422). Audited as an update with before and after. |
| GET / POST | `/admin/holidays` | |
| PUT / DELETE | `/admin/holidays/{id}` | |
| PATCH | `/admin/holidays/{id}` | Like the time window PATCH, e.g. `{ "title": "New Year" }` → `HolidayView`. |
| GET | `/admin/clusters` | `ClusterView[]` |
| POST | `/admin/clusters` | Only when `CLUSTER_REGISTRATION_FROM_UI` is on (`me.settings.clusterRegistration`; otherwise 404). `{ name, environment?, kubeconfig: string }` — validates (version + privilege check), creates the cluster and writes the kubeconfig to `CREDENTIAL_DIR` (this mode needs `CREDENTIAL_STORE=dir`; the portal never writes Secrets). Returns `ClusterView`; 422 with `details.violations` if over-privileged. The token is never returned. Clusters are always also registered by Secrets annotated `tiphys/cluster: <name>` in the portal's namespace, which the portal watches; a new Secret appears in `GET /admin/clusters` within seconds. |
| PUT | `/admin/clusters/{name}` | `{ environment }`. `409 conflict` when the cluster's Secret sets it (`tiphys/environment` annotation). |
| POST | `/admin/clusters/{name}/credential` | Only when `CLUSTER_REGISTRATION_FROM_UI` is on. `{ kubeconfig }` — replace credential (rotation). Otherwise rotate by updating the Secret. |
| POST | `/admin/clusters/{name}/check` | run the health + privilege check now → `ClusterView` |
| DELETE | `/admin/clusters/{name}` | Removes the cluster from the portal. With UI registration on it also deletes the credential file in `CREDENTIAL_DIR`. Otherwise `409 conflict` while the Secret still exists (delete the Secret or its annotation first). |
| GET / POST | `/admin/environment-overrides` | `{ id, kind: 'argo_project'\|'namespace', cluster?, argoProject?, namespace?, environment }` |
| DELETE | `/admin/environment-overrides/{id}` | |
| GET / POST | `/admin/protected-namespaces` | `string[]`; POST `{ namespace }` |
| DELETE | `/admin/protected-namespaces/{namespace}` | |
| GET | `/admin/argo` | `{ fetchedAt, ageSeconds, stale, appCount, projectCount, lastError }` |
| POST | `/admin/argo/refresh` | refresh now |
| GET / PUT | `/admin/settings` | `SettingsView` |
| PATCH | `/admin/settings` | Changes only the fields sent (`SettingsView` without `lokiRetentionInfo` and `argoSyncClusterKinds`, every field optional, `rocket.*` too; `rocket.events` changes only the events listed) → `SettingsView`. Unknown fields are refused (422), as is an empty body. For API tokens, see below. |
| POST | `/admin/settings/rocket/test` | sends a test message |
| GET / POST | `/admin/api-tokens` | `ApiTokenView[]`, newest first, revoked ones included. POST (admin session only, never a token) `ApiTokenInput` → 201 `ApiTokenView` with `token`, the only time the value is shown. 422 on `name` (required, ≤ 64 characters, unique among tokens not revoked), `permissions` (at least one, from the catalog) or `expiresAt` (future). Audited as `admin.change` (`entity: api_token`, `operation: create`), without the value. |
| POST | `/admin/api-tokens/{id}/revoke` | 204; the token fails at once. 409 if already revoked. Tokens cannot be edited: revoke and create another. |
| GET | `/admin/overview` | `{ activeExecSessions, openLogStreams, pendingRequests, pendingBreakGlassRequests, activeBreakGlasses, clustersUnreachable }` for badges (`pendingRequests` counts a batch once) |

## API tokens

Service accounts that change configuration from scripts and pipelines. An admin creates one on the Settings page (or `POST /admin/api-tokens`) with a set of permissions and an optional expiry; the value (`tph_` + 43 characters) is shown once and only its SHA-256 is stored. A token is not a user: it has no role, uses no grants, and reaches only these routes (any other → `403 token_not_allowed`):

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/admin/time-windows` | `time_windows:read` |
| POST | `/admin/time-windows` | `time_windows:create` |
| PUT / PATCH | `/admin/time-windows/{id}` | `time_windows:update` (PATCH needs no read: it sends only the fields that change) |
| DELETE | `/admin/time-windows/{id}` | `time_windows:delete` |
| GET | `/admin/holidays` | `holidays:read` |
| POST / PUT, PATCH / DELETE | `/admin/holidays`, `/admin/holidays/{id}` | `holidays:create` / `:update` / `:delete` |
| GET | `/admin/settings` | `settings:read` (the webhook URL is masked) |
| PATCH | `/admin/settings` | the write permission of every section the body touches: `settings.break_glass:write` (`breakGlassMode`, `breakGlassDefaultMinutes`, `breakGlassMaxMinutes`, `breakGlassRequestMaxAgeMinutes`), `settings.exec:write` (`execMaxSessionMinutes`, `execIdleTimeoutMinutes`, `transferMaxMB`), `settings.retention:write` (`retention*Days`), `settings.notifications:write` (`rocket`) |

A token without the permission gets `403 missing_permission`; a revoked, expired or unknown token `401`. Its changes are audited as `admin.change` with username `token:<name>`, no user ID and `details.tokenId`.

```sh
curl -X PATCH -H "Authorization: Bearer $TIPHYS_TOKEN" -H 'Content-Type: application/json' \
  -d '{"breakGlassMode":"approval"}' https://tiphys.example.com/api/v1/admin/settings

# disable time window 39
curl -X PATCH -H "Authorization: Bearer $TIPHYS_TOKEN" -H 'Content-Type: application/json' \
  -d '{"enabled":false}' https://tiphys.example.com/api/v1/admin/time-windows/39
```
