// Mirrors docs/api.md. Keep in sync with the backend contract.

/**
 * `sync` and `rollback` act on a whole Argo CD application; the others on a
 * workload. `file-download` and `file-upload` copy one file out of or into a
 * container; `exec` does not include them.
 */
export type Action = 'view' | 'logs' | 'exec' | 'file-download' | 'file-upload' | 'restart' | 'run-job' | 'sync' | 'rollback';
export type AppAction = Extract<Action, 'sync' | 'rollback'>;
export type WorkloadAction = Exclude<Action, AppAction>;
export type Role = 'user' | 'auditor' | 'admin';
export type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet' | 'Rollout' | 'CronJob';
export type DenyReason =
  | 'protected_namespace'
  | 'user_disabled'
  | 'role'
  | 'no_grant'
  | 'grant_expired'
  | 'outside_window'
  | 'holiday'
  | 'argo_stale'
  | 'app_scope';

export interface DecisionInfo {
  allowed: boolean;
  reason: DenyReason | 'allowed' | 'admin';
  environment: string;
  grantIds: number[];
  breakGlassId: number | null;
  reopensAt: string | null;
  closesAt: string | null;
}
export type AccessMap = Record<WorkloadAction, DecisionInfo>;

// ---- errors
export interface ApiErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

// ---- auth
export interface Me {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  teams: { id: number; name: string }[];
  /** Teams whose members the user may add and remove (My teams); an admin picks each team's managers. */
  managedTeams: { id: number; name: string }[];
  csrfToken: string;
  breakGlass: BreakGlass | null;
  /** The caller's pending break-glass request (mode `approval`). */
  breakGlassRequest: BreakGlassRequest | null;
  settings: {
    /** `off`: the UI hides break-glass; `approval`: it is requested and an admin approves it. */
    breakGlassMode: BreakGlassMode;
    breakGlassDefaultMinutes: number;
    breakGlassMaxMinutes: number;
    execIdleTimeoutMinutes: number;
    execMaxSessionMinutes: number;
    /** The largest file a download or upload may move. */
    transferMaxMB: number;
    /** True when clusters can be added from the UI (CLUSTER_REGISTRATION_FROM_UI on the server). */
    clusterRegistration: boolean;
    /** True when the portal offers debug containers (DEBUG_IMAGE on the server). */
    debugEnabled: boolean;
    /** Argo CD's address in the browser, for links to applications. */
    argoUrl: string;
    /** True when admins may create users with a portal password (LOCAL_USERS_ENABLED on the server). */
    localUsers: boolean;
  };
  argo: { fetchedAt: string | null; ageSeconds: number | null; stale: boolean };
}

/** How break-glass starts: not at all, by the user, or after an admin approves a request. */
export type BreakGlassMode = 'off' | 'self' | 'approval';

export interface BreakGlassRequest {
  id: number;
  userId: number;
  username: string;
  reason: string;
  durationMinutes: number;
  /** Requested start (ISO); null: when approved. It starts at approval if that is later. */
  startsAt: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  /** Set when approved: the duration the admin approved (may differ from the request). */
  approvedMinutes: number | null;
  breakGlassId: number | null;
  createdAt: string;
  /** When a pending request expires undecided (counted from startsAt when that is later than createdAt). */
  expiresAt: string;
}

export interface BreakGlass {
  id: number;
  userId: number;
  username: string;
  reason: string;
  startedAt: string;
  expiresAt: string;
  endedAt: string | null;
  endedBy: string | null;
  active: boolean;
  /** Not started yet: startedAt lies ahead. */
  scheduled: boolean;
}

// ---- catalog / workloads
export interface AppSummary {
  name: string;
  project: string;
  cluster: string;
  namespace: string;
  environment: string;
  health: 'Healthy' | 'Progressing' | 'Degraded' | 'Suspended' | 'Missing' | 'Unknown';
  sync: 'Synced' | 'OutOfSync' | 'Unknown';
  workloadCount: number | null;
  access: Action[];
}

/** An Argo CD application deploying to a namespace (its destination or any of its resources). */
export interface NamespaceApp {
  name: string;
  project: string;
  appNamespace: string;
  health: string;
  sync: string;
  /** End of the last sync operation; null if none finished (never synced, or running). */
  lastSyncAt: string | null;
  lastSyncPhase: 'Running' | 'Succeeded' | 'Failed' | 'Error' | 'Terminating' | null;
  /**
   * Whether the viewer may sync / roll back the whole app (every namespace it
   * deploys to). A rollback to a deploy is decided again with that deploy's
   * resources (`ArgoRollbackPlan`).
   */
  access: { sync: DecisionInfo; rollback: DecisionInfo };
  /** The namespace the sync decision is about: the one that denied, or the destination. */
  syncNamespace: string;
  /** Cluster-scoped resources ("Kind/name") that leave the sync to admins; empty unless the reason is app_scope. */
  adminOnlyResources: string[];
  /** Argo CD refuses to roll back apps that sync automatically. */
  autoSync: boolean;
  /** Multi-source apps are rolled back in Argo CD only. */
  multiSource: boolean;
}

/** An Argo CD application's conditions and last operation (GET .../apps/{appNs}/{name}/status). */
export interface ArgoAppStatus {
  health: string;
  healthMessage: string;
  syncStatus: string;
  syncRevision: string;
  conditions: { type: string; message: string; at: string | null }[];
  lastOperation: {
    phase: string;
    message: string;
    startedAt: string;
    finishedAt: string | null;
    initiatedBy: string;
    automated: boolean;
    revision: string;
    resources: {
      group: string; kind: string; namespace: string; name: string;
      status: string; message: string; hookType: string; hookPhase: string; syncPhase: string;
    }[];
  } | null;
  /** The app's resources whose health is not Healthy, with Argo CD's reason. */
  unhealthy: (ArgoResourceRef & { health: string; message: string })[];
}

/** A deploy of an Argo CD application, newest first (GET .../history). */
export interface ArgoDeploy {
  id: number;
  revision: string;
  /** Multi-source apps have one per source and no `revision`. */
  revisions: string[];
  deployedAt: string;
  initiatedBy: string;
  automated: boolean;
  source: string;
  current: boolean;
  commit: { author: string; date: string | null; message: string; tags: string[] } | null;
  /** Who started it through the portal (Argo CD's `initiatedBy` is then the token's account); null otherwise. */
  portalUser: string | null;
  portalAction: 'argo.sync' | 'argo.rollback' | null;
  /** Why the app cannot be rolled back to it here; null when it can (subject to the plan's decision). */
  rollbackBlocked: 'current' | 'auto_sync' | 'multi_source' | 'source_changed' | null;
}

export interface ArgoResourceRef { group: string; kind: string; namespace: string; name: string }

/** What a rollback to a deploy would do (GET .../history/{id}/rollback, needs rollback on the app). */
export interface ArgoRollbackPlan {
  id: number;
  revision: string;
  /** Covers what the app manages now and what the revision deploys. */
  decision: DecisionInfo;
  /** The namespace the decision is about (the one that denied, else the destination). */
  decisionNamespace: string;
  /** Cluster-scoped resources that leave the rollback to admins; empty unless the reason is app_scope. */
  adminOnlyResources: string[];
  /** In the revision, not managed now. */
  added: ArgoResourceRef[];
  /** Managed now, not in the revision: they stay, unless the rollback prunes. */
  kept: ArgoResourceRef[];
  truncated: boolean;
}

/** What a sync would change (GET .../diff, needs sync on the app). */
export interface ArgoDiff {
  resources: {
    group: string; kind: string; namespace: string; name: string;
    /** changed: differs; missing: only in Git; extra: only in the cluster (pruned only by a sync that prunes). */
    state: 'changed' | 'missing' | 'extra';
    /** Unified diff of the YAML, live → desired. */
    diff: string;
    /** A Secret: its content is never shown. */
    hidden: boolean;
    truncated: boolean;
  }[];
  truncated: boolean;
}

/** Argo CD's retry strategy of a sync; durations like "5s". */
export interface ArgoRetry {
  limit: number;
  backoff: { duration: string; factor: number; maxDuration: string } | null;
}

/**
 * A resource of a sync plan. changed, missing (the sync creates it), extra
 * (only in the cluster: a pruning sync deletes it when `prunable`), synced, or
 * present (managed now and in the chosen revision; whether it changes is not known).
 */
export interface ArgoPlanResource extends ArgoResourceRef {
  state: 'changed' | 'missing' | 'extra' | 'synced' | 'present';
  /** Unified diff of the YAML, live → desired; only for the target revision. */
  diff: string;
  hidden: boolean;
  truncated: boolean;
  /** False when annotated Prune=false. */
  prunable: boolean;
}

/** What a sync would do (GET .../sync-plan?revision=, needs sync on the app). */
export interface ArgoSyncPlan {
  /** The revision asked for; null for the target revision. */
  revision: string | null;
  targetRevision: string;
  autoSync: boolean;
  /** For another revision: sync and rollback on the app with what the revision deploys. */
  decision: DecisionInfo;
  /** The action the decision is about (rollback when that is what a sync to another revision lacks). */
  decisionAction: 'sync' | 'rollback';
  decisionNamespace: string;
  adminOnlyResources: string[];
  /** What changes first; at most 200. */
  resources: ArgoPlanResource[];
  truncated: boolean;
  /** The app's own sync options and retry, which a sync starts from. */
  defaults: { syncOptions: string[]; retry: ArgoRetry | null };
}

/** The body of POST .../sync; empty for a plain sync of the target revision. */
export interface SyncAppInput {
  revision?: string;
  prune?: boolean;
  dryRun?: boolean;
  /** The apply strategy, which skips hooks. */
  applyOnly?: boolean;
  force?: boolean;
  /** Replaces the app's own; left out, they apply. */
  syncOptions?: string[];
  /** Replaces the app's own (limit 0 for none); left out, it applies. */
  retry?: ArgoRetry;
  /** Only these; left out, all. */
  resources?: ArgoResourceRef[];
}

/** The body of POST .../history/{id}/rollback. */
export interface RollbackAppInput {
  prune?: boolean;
  dryRun?: boolean;
}

/** Progress events of an Argo CD sync operation. */
export interface ArgoSyncProgress {
  phase: string;
  message: string;
  synced: number;
  failed: number;
  total: number;
}

export interface NamespaceSummary {
  cluster: string;
  namespace: string;
  environment: string;
  apps: string[];
  argoProjects: string[];
  access: Action[];
}

export interface WorkloadSummary {
  kind: WorkloadKind;
  name: string;
  namespace: string;
  cluster: string;
  environment: string;
  desired: number;
  ready: number;
  suspended?: boolean;
  schedule?: string;
  access: AccessMap;
}

export interface WorkloadDetail extends WorkloadSummary {
  argoApp: string | null;
  strategy: string;
  updated: number;
  available: number;
  images: string[];
  createdAt: string;
  lastRolloutAt: string | null;
  /** The cluster has the tiphys-pod-delete-only policy and the kind has replaceable pods. */
  podDelete: boolean;
  /** The pod template mounts PVCs, or the StatefulSet has claim templates: the pods show their PVCs. */
  volumeClaims: boolean;
  /** view on the whole namespace: its Volumes and Traffic tabs can be opened. */
  namespaceView: boolean;
}

export interface PodContainer {
  name: string;
  image: string;
  ready: boolean;
  state: string;
  stateReason: string;
  restartCount: number;
  lastState: string | null;
  lastReason: string | null;
  lastExitCode: number | null;
  /** Of the current state when terminated, e.g. a finished Job pod. */
  exitCode: number | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  memoryLimit: string | null;
  init: boolean;
}

export interface Pod {
  name: string;
  phase: string;
  ready: string;
  restarts: number;
  node: string;
  createdAt: string;
  lastTermination: string | null;
  lastTerminatedAt: string | null;
  /** The Job controlling the pod, for a CronJob's pods. */
  job: string | null;
  containers: PodContainer[];
  /** PVC-backed volumes (a generic ephemeral volume's claim is `<pod>-<volume>`). */
  volumes: PodVolume[];
}

export interface PodVolume {
  name: string;
  claim: string;
  readOnly: boolean;
}

/** A PVC of a workload's pods, or one a StatefulSet's claim templates made (also with no pod after a scale-down). */
export interface VolumeClaim {
  name: string;
  /** `Missing`: a pod or the template names a PVC that does not exist. */
  phase: 'Bound' | 'Pending' | 'Lost' | 'Terminating' | 'Missing' | string;
  requested: string | null;
  /** null until bound. */
  capacity: string | null;
  accessModes: string[];
  storageClass: string | null;
  volumeMode: string | null;
  resizing: boolean;
  mountedBy: { pod: string; volume: string; readOnly: boolean }[];
  /** null for a Missing claim. */
  createdAt: string | null;
}

/** A namespace's PVC with what it belongs to; owners is empty when nothing uses it. */
export interface NamespaceClaim extends VolumeClaim {
  owners: ClaimOwner[];
}

/** A workload or, for pods no workload owns, their controller (`other`); neither for a bare pod. */
export interface ClaimOwner {
  workload: { kind: WorkloadKind; name: string } | null;
  other: PodOwner | null;
  /** Its pods that mount the claim; empty for a StatefulSet's claim no pod mounts. */
  pods: string[];
}

/** A controller owner reference. */
export interface PodOwner {
  group: string;
  kind: string;
  name: string;
}

/**
 * A pod whose owner chain leads to no workload (an operator's pod such as a
 * CloudNativePG instance, a bare pod). Listed only with logs on the whole
 * namespace; owner is its controller, null when it has none.
 */
export interface OtherPod extends Pod {
  owner: PodOwner | null;
}

export interface K8sEvent {
  type: 'Normal' | 'Warning';
  reason: string;
  message: string;
  object: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

/** How traffic from outside reaches a namespace's pods (GET .../traffic). */
export interface TrafficGraph {
  nodes: TrafficNode[];
  edges: TrafficEdge[];
}

export interface TrafficNode {
  /** `Kind/namespace/name` */
  id: string;
  /** Address, Gateway, Ingress, HTTPRoute, GRPCRoute, Service, a workload kind, ReplicaSet, Job or Pod */
  kind: string;
  /** Empty for an Address. */
  namespace: string;
  name: string;
  details: string[];
  ready: number;
  total: number;
  /** Why traffic may not get through; empty when nothing was found. */
  problem: string;
}

export interface TrafficEdge {
  from: string;
  to: string;
  labels: string[];
}

export interface JobSummary {
  name: string;
  cronJob: string;
  triggeredBy: string | null;
  manual: boolean;
  status: 'running' | 'succeeded' | 'failed';
  active: number;
  succeeded: number;
  /** Failed attempts (pods). */
  failed: number;
  completions: number;
  startedAt: string | null;
  finishedAt: string | null;
  /** Of the Failed condition, e.g. BackoffLimitExceeded. */
  reason: string | null;
  message: string | null;
  /** Newest first: the latest attempt first. */
  podNames: string[];
}

export interface CronJobSummary extends WorkloadSummary {
  lastScheduleAt: string | null;
  lastSuccessfulAt: string | null;
  /** Null when suspended or the schedule cannot be read. */
  nextScheduleAt: string | null;
  /** spec.timeZone; null means the controller's, and nextScheduleAt is computed in UTC. */
  timeZone: string | null;
  successfulJobsHistoryLimit: number;
  failedJobsHistoryLimit: number;
  lastResult: 'succeeded' | 'failed' | 'running' | null;
  activeJobs: number;
  concurrencyPolicy: string;
  /** Newest first: every Job the cluster still keeps, at most 50. */
  recentJobs: JobSummary[];
}

export interface RestartProgress {
  desired: number;
  updated: number;
  ready: number;
  available: number;
}
export type OperationOutcome = 'succeeded' | 'failed' | 'timed_out';
export interface OperationDone {
  outcome: OperationOutcome;
  message: string;
}

export interface CatalogCluster {
  name: string;
  environment: string;
}
export interface CatalogWorkload {
  kind: WorkloadKind;
  name: string;
}

// ---- websockets
export type EndReason =
  | 'client_closed'
  | 'process_exited'
  | 'idle_timeout'
  | 'max_duration'
  | 'outside_window'
  | 'holiday'
  | 'grant_revoked'
  | 'grant_expired'
  | 'user_disabled'
  | 'role_changed'
  | 'terminated_by_admin'
  | 'break_glass_ended'
  | 'recording_failed'
  | 'cluster_error'
  | 'portal_restart'
  | 'abandoned'
  | 'denied';

export type ServerControl =
  | {
      type: 'ready';
      sessionId?: string;
      startedAt: string;
      closesAt: string | null;
      idleTimeoutSeconds?: number;
      maxDurationSeconds?: number;
      /** watch sockets only: size of the watched terminal */
      cols?: number;
      rows?: number;
      environment: string;
      breakGlassId: number | null;
    }
  | { type: 'warning'; code: 'closing_soon'; closesAt: string; reason: string; message: string }
  /** exec only: activity withdrew the warning with this reason (idle_timeout) */
  | { type: 'warning_cleared'; reason: string }
  | { type: 'closes_at'; closesAt: string | null }
  | { type: 'truncated' }
  | { type: 'end'; reason: EndReason; message: string };

export type ClientControl = { type: 'resize'; cols: number; rows: number } | { type: 'ping' };

// ---- access, requests, break-glass
export interface ScopeView {
  /** cluster and environment are admin grants only, never requested. */
  kind: 'argo_project' | 'namespace' | 'workloads' | 'cluster' | 'environment';
  argoProject?: string;
  cluster?: string;
  namespace?: string;
  workloads?: { kind: WorkloadKind; name: string }[];
  environment?: string;
}

export interface MyAccessGrant {
  id: number;
  holder: { kind: 'team' | 'user'; name: string };
  scope: ScopeView;
  actions: Action[];
  expiresAt: string | null;
  note: string;
  expired: boolean;
}

/** A grant as "Who has access" shows it to developers (no note, members listed). */
export interface AccessGrant {
  id: number;
  holder: { kind: 'team' | 'user'; id: number; name: string; members: string[] };
  scope: ScopeView;
  actions: Action[];
  expiresAt: string | null;
}

export interface MyAccess {
  grants: MyAccessGrant[];
  teams: { id: number; name: string }[];
  breakGlass: BreakGlass | null;
  requests: AccessRequest[];
}

export interface CreateAccessRequest {
  scope: ScopeView;
  actions: Action[];
  durationHours: number | null;
  reason: string;
  /** Ask for a team the caller manages (me.managedTeams); approval then grants the team. */
  teamId?: number;
}

/** Several namespaces of one cluster at once (2–20): one request each, sharing a batchId. */
export interface CreateAccessRequestBatch {
  cluster: string;
  namespaces: string[];
  actions: Action[];
  durationHours: number | null;
  reason: string;
  teamId?: number;
}

export interface AccessRequest {
  id: number;
  userId: number;
  username: string;
  scope: ScopeView;
  actions: Action[];
  durationHours: number | null;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  resultingGrantId: number | null;
  createdAt: string;
  /** Set when a manager asked for their team: approval grants the team, not the requester. */
  team: { id: number; name: string } | null;
  /** Requests filed together share it; an admin decides the batch as a whole. */
  batchId: string | null;
}

// ---- sessions, audit
export interface ExecSessionView {
  id: string;
  userId: number;
  username: string;
  cluster: string;
  namespace: string;
  workloadKind: WorkloadKind | null;
  workloadName: string | null;
  pod: string;
  container: string;
  shell: string;
  environment: string;
  /** Debug session: the ephemeral container it added; `container` is its target. */
  debugContainer: string | null;
  breakGlassId: number | null;
  startedAt: string;
  endedAt: string | null;
  durationSeconds: number | null;
  endReason: EndReason | null;
  recordingBytes: number;
  active: boolean;
}

export interface SessionCommand {
  at: string;
  offsetSeconds: number;
  text: string;
}
export type ExecSessionDetail = ExecSessionView & { commands: SessionCommand[] };

export interface AuditEvent {
  id: number;
  at: string;
  userId: number | null;
  username: string;
  eventType: string;
  action: Action | null;
  cluster: string | null;
  namespace: string | null;
  workloadKind: string | null;
  workloadName: string | null;
  pod: string | null;
  container: string | null;
  environment: string | null;
  result: 'allowed' | 'denied' | 'succeeded' | 'failed';
  reason: string | null;
  breakGlassId: number | null;
  sessionId: string | null;
  details: Record<string, unknown> | null;
  sourceIp: string | null;
  userAgent: string | null;
}

export interface AuditPage {
  items: AuditEvent[];
  nextCursor: string | null;
}

export interface AuditFilters {
  from?: string;
  to?: string;
  user?: string;
  eventType?: string;
  action?: string;
  result?: string;
  cluster?: string;
  namespace?: string;
  environment?: string;
  breakGlassId?: string;
  /** Only events that ran under some break-glass. */
  breakGlass?: boolean;
  sessionId?: string;
  /** Admin changes of one entity (`details.entity`, e.g. `team`), its `details.id` and `details.operation`. */
  entity?: string;
  entityId?: string;
  operation?: string;
  q?: string;
  limit?: number;
  cursor?: string;
}

export interface SessionFilters {
  user?: string;
  cluster?: string;
  namespace?: string;
  environment?: string;
  status?: 'active' | 'ended';
  breakGlass?: boolean;
  from?: string;
  to?: string;
  limit?: number;
  before?: string;
}

// ---- admin
export interface UserView {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  keycloakBound: boolean;
  /** Logs in with a portal password, never through Keycloak. */
  local: boolean;
  lastLoginAt: string | null;
  teams: { id: number; name: string }[];
  activeSessions: number;
}
export interface TeamMember {
  id: number;
  username: string;
  displayName: string;
}
export interface TeamView {
  id: number;
  name: string;
  description: string;
  members: TeamMember[];
  /** May add and remove members on My teams; need not be members. */
  managers: TeamMember[];
}
/** A team as its manager sees it on My teams: the grants are what a new member receives. */
export interface ManagedTeamView {
  id: number;
  name: string;
  description: string;
  members: TeamMember[];
  grants: { id: number; scope: ScopeView; actions: Action[]; expiresAt: string | null; expired: boolean }[];
  /** The team's access requests, by any of its managers, newest first. */
  requests: AccessRequest[];
}
export interface GrantView {
  id: number;
  holder: { kind: 'team' | 'user'; id: number; name: string };
  scope: ScopeView;
  actions: Action[];
  expiresAt: string | null;
  note: string;
  expired: boolean;
  createdBy: string;
  createdAt: string;
  environment: string | null;
}
export interface GrantInput {
  holder: { kind: 'team' | 'user'; id: number };
  scope: ScopeView;
  actions: Action[];
  expiresAt: string | null;
  note: string;
}
export interface GrantFilters {
  holderKind?: 'team' | 'user';
  holderId?: number;
  scopeKind?: ScopeView['kind'];
  cluster?: string;
  argoProject?: string;
  action?: Action;
  expiring?: boolean;
  expired?: boolean;
}
export interface TimeWindowView {
  id: number;
  name: string;
  scopeKind: 'global' | 'environment' | 'cluster' | 'argo_project' | 'team';
  scopeValue: string | null;
  actions: Action[];
  daysOfWeek: number[];
  startTime: string;
  endTime: string;
  timezone: string;
  effect: 'allow_inside' | 'deny_inside';
  enabled: boolean;
}
export type TimeWindowInput = Omit<TimeWindowView, 'id'>;
export interface HolidayView {
  id: number;
  date: string;
  title: string;
  environments: string[];
}
export type HolidayInput = Omit<HolidayView, 'id'>;
export interface ClusterView {
  name: string;
  environment: string | null;
  reachable: boolean;
  kubernetesVersion: string | null;
  privilegeCheckOk: boolean;
  privilegeViolations: string[];
  admissionMode: 'vap' | 'kyverno' | 'none';
  lastCheckAt: string | null;
  usable: boolean;
  /** False when the cluster's annotated Secret is missing or was rejected. */
  credentialLoaded: boolean;
  /** The Secret's tiphys/environment annotation sets the environment; not editable here. */
  environmentFromSecret: boolean;
  /** The Secret's tiphys/protected annotation hides the cluster from access requests; grants on it still work. */
  protected: boolean;
}
export interface EnvironmentOverride {
  id: number;
  kind: 'argo_project' | 'namespace';
  cluster?: string;
  argoProject?: string;
  namespace?: string;
  environment: string;
}
export type EnvironmentOverrideInput = Omit<EnvironmentOverride, 'id'>;
export type RocketEvent =
  | 'break_glass_started'
  | 'break_glass_requested'
  | 'request_created'
  | 'request_decided'
  | 'exec_in_prod'
  | 'file_upload_in_prod'
  | 'admin_changes';
export interface SettingsView {
  execMaxSessionMinutes: number;
  execIdleTimeoutMinutes: number;
  /** The largest file a download or upload may move (at most 1024). */
  transferMaxMB: number;
  breakGlassDefaultMinutes: number;
  breakGlassMaxMinutes: number;
  /** Off, started by users, or requested and approved by an admin. Logs never need break-glass either way. */
  breakGlassMode: BreakGlassMode;
  /** How long a break-glass request may wait for a decision before it expires. */
  breakGlassRequestMaxAgeMinutes: number;
  retentionAuditDays: number;
  retentionRecordingsDays: number;
  rocket: { webhookUrl: string; channel: string; events: Record<RocketEvent, boolean> };
  lokiRetentionInfo: string | null;
  /** Cluster-scoped kinds ("Kind.group") whose resources do not leave syncing an Argo CD app to admins. */
  argoSyncClusterKinds: string[];
}
/** What an API token may do (domain.AllPermissions). Tokens only change configuration. */
export type ApiPermission =
  | 'time_windows:read'
  | 'time_windows:create'
  | 'time_windows:update'
  | 'time_windows:delete'
  | 'holidays:read'
  | 'holidays:create'
  | 'holidays:update'
  | 'holidays:delete'
  | 'settings:read'
  | 'settings.break_glass:write'
  | 'settings.exec:write'
  | 'settings.retention:write'
  | 'settings.notifications:write';
export interface ApiTokenView {
  id: number;
  name: string;
  description: string;
  /** The start of the value, to recognize it. */
  prefix: string;
  permissions: ApiPermission[];
  createdBy: string;
  createdAt: string;
  /** null: never expires. */
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string;
  status: 'active' | 'expired' | 'revoked';
  /** The value, only in the response that created the token. */
  token?: string;
}
export interface ApiTokenInput {
  name: string;
  description: string;
  permissions: ApiPermission[];
  expiresAt: string | null;
}
export interface DecisionExplain extends DecisionInfo {
  cluster: string;
  namespace: string;
  workload: string | null;
  action: Action;
  evaluatedAt: string;
  userRole: Role;
  teams: string[];
  matchedGrants: GrantView[];
}
export interface AccessCheckInput {
  userId: number;
  cluster: string;
  namespace: string;
  workload?: { kind: WorkloadKind; name: string };
  action: Action;
  at?: string;
}
export interface ArgoStatus {
  fetchedAt: string | null;
  ageSeconds: number | null;
  stale: boolean;
  appCount: number;
  projectCount: number;
  lastError: string | null;
}
export interface AdminOverview {
  activeExecSessions: number;
  openLogStreams: number;
  pendingRequests: number;
  pendingBreakGlassRequests: number;
  activeBreakGlasses: number;
  clustersUnreachable: number;
}

/** GET /live (Server-Sent Events): what changed in a followed namespace. */
export type LiveChangeType =
  | 'pod_added' | 'pod_removed' | 'pod_updated' | 'pod_restarted'
  | 'workload' | 'rollout_started' | 'rollout_complete' | 'rollout_failed'
  | 'event';
export interface LiveStatus {
  desired: number;
  updated: number;
  ready: number;
  available: number;
  complete: boolean;
  failed: boolean;
  message: string;
}
export interface LiveChange {
  cluster: string;
  namespace: string;
  /** Empty (with name) for a pod no workload owns (OtherPod) and its events. */
  kind: WorkloadKind | '';
  name: string;
  type: LiveChangeType;
  pod?: string;
  phase?: string;
  container?: string;
  reason?: string;
  exitCode?: number;
  status?: LiveStatus;
  event?: K8sEvent;
}
export interface LiveReady {
  namespaces: { cluster: string; namespace: string; error?: 'denied' | 'invalid' | 'not_found' | 'cluster_error' }[];
}
