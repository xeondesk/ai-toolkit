import {
  ARTIFACT_SCHEMA_VERSION,
  childTraceContext,
  createId,
  createTraceContext,
  EVENT_SCHEMA_VERSION,
  formatTraceparent,
  ID_PREFIXES,
  isTerminalTaskStatus,
  resolveTraceRoot,
  type ApprovalRequest,
  type ApprovalRequestDecision,
  type ApprovalRequestStatus,
  type ArtifactKind,
  type DomainEventType,
  type EventEnvelope,
  type PublicationApproval,
  type SubmitTaskRequest,
  type TaskArtifact,
  type TaskSpec,
  type TaskStatus,
  type TaskTrace,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  ConcurrencyConflictError,
  createTask,
  transitionTask,
  ValidationError,
} from '@ai-toolkit/platform-domain';
import {
  AGENT_REVIEW_ARTIFACT_KIND,
  AGENT_RUNS_ARTIFACT_KIND,
  REVIEWER_ROLES,
  WRITER_STEP_KINDS,
  createHeuristicPlanner,
  type AgentReviewRecord,
  type AgentRunsRecord,
  type PlanGraph,
  type TaskPlanner,
} from '@ai-toolkit/platform-agent-planner';
import {
  createMemoryStore,
  createRecommendationStore,
  type EngineeringRecommendation,
  type MemoryEntry,
  type MemoryStore,
  type RecommendationStore,
} from '@ai-toolkit/platform-intelligence';
import type { StoredApproval, StoredTask, TaskStore } from './task-store';
import {
  computeProjectMetrics,
  type ProjectProductivityReport,
} from './metrics';
import {
  createInMemoryWorkerRegistry,
  type WorkerRecord,
  type WorkerRegistration,
  type WorkerRegistry,
} from './worker-registry';
import {
  computeArchitectureImpact,
  createInMemoryArchitectureGraphStore,
  type ArchitectureGraphSaveInput,
  type ArchitectureGraphStore,
  type ArchitectureGraphSummary,
  type ArchitectureImpactReport,
  type StoredArchitectureGraph,
} from './architecture-graphs';
import {
  matchWorkers as matchWorkersForCapabilities,
  summarizeWorkerPools,
  type WorkerPoolSummary,
} from './worker-pools';
import {
  PROJECT_POLICY_SCHEMA_VERSION,
  ProjectPolicyViolationError,
  createInMemoryProjectPolicyStore,
  normalizeProjectId,
  normalizeProjectPolicyInput,
  type ProjectPolicy,
  type ProjectPolicyStore,
} from './project-policies';
import {
  computeProjectUsage,
  resolveUsageWindow,
  type ProjectUsageReport,
  type ResolvedUsageWindow,
  type UsageWindowOptions,
} from './usage';
import { computeTaskTrace } from './task-trace';

/** Request handed to the injected publisher port. Structurally identical to
 *  the publisher service's `PublishRequest`. */
export interface PublishPortRequest {
  task: TaskSpec;
  manifest: VerificationManifest;
  repositoryPath: string;
  candidatePatch: string;
  approval?: PublicationApproval;
}

export interface PublishPortPr {
  prId: string;
  url?: string;
  number?: number;
  headBranch: string;
  baseBranch: string;
  title: string;
  draft: true;
  createdAt: string;
}

export type PublishPortResult =
  | { ok: true; pr: PublishPortPr; auditEventId: string }
  | { ok: false; reason: string; detail?: string };

/**
 * Publication boundary (blueprint `07` §7): the control plane never talks to
 * git providers directly. Composition roots inject the publisher service
 * (which re-validates signature, candidate identity, freshness, approval
 * binding and replay protection) behind this port.
 */
export interface PublishPort {
  publish(request: PublishPortRequest): Promise<PublishPortResult>;
}

export interface RecordArtifactInput {
  /** Caller-assigned id (e.g. the candidate artifact id already bound into a
   *  signed manifest). Generated when omitted. */
  artifactId?: string;
  kind: ArtifactKind;
  content?: string;
  uri?: string;
  sha256?: string;
  metadata?: Record<string, unknown>;
}

/** Approval grant request; the server assigns `approvalId`/`grantedAt` when
 *  the caller does not supply them. */
export type ApprovalGrantInput = Omit<
  PublicationApproval,
  'approvalId' | 'grantedAt'
> & {
  approvalId?: string;
  grantedAt?: string;
};

export interface ApprovalRequestFilter {
  taskId?: string;
  status?: ApprovalRequestStatus;
}

export interface ControlPlaneOptions {
  store: TaskStore;
  planner?: TaskPlanner;
  /**
   * Publisher port + repository path resolver. Both are required for
   * `publish()`; without them the endpoint reports unavailable (fail closed).
   */
  publisher?: PublishPort;
  repositoryPathFor?: (task: TaskSpec) => string | undefined;
  /** Producer identity stamped on emitted domain events. */
  producer?: { service: string; identity: string };
  now?: () => Date;
  /**
   * Default validity window applied to approvals granted through
   * `decideApprovalRequest` when the decision does not supply `expiresAt`.
   */
  approvalValidityMs?: number;
  /**
   * Phase 7 intelligence stores. Defaults to in-memory implementations;
   * composition roots inject `createPostgresIntelligenceStores` results when
   * DATABASE_URL is set.
   */
  intelligence?: {
    recommendations?: RecommendationStore;
    memories?: MemoryStore;
  };
  /**
   * Generic producer-side outbox for non-task aggregate envelopes
   * (`createPostgresOutbox`). When set, lifecycle signals that originate
   * outside the task aggregate — verification completion and publication
   * outcomes — are additionally appended under their own aggregate type/id
   * so consumers can subscribe per-aggregate. The task-aggregate event
   * remains the authoritative durable record; aggregate fan-out is
   * best-effort and never fails the operation.
   */
  outbox?: {
    append(events: EventEnvelope[]): Promise<void>;
  };
  /**
   * Phase 5 worker registry. Defaults to an in-memory implementation;
   * composition roots inject `createPostgresWorkerRegistry` when
   * DATABASE_URL is set so inventory is shared across processes.
   */
  workerRegistry?: WorkerRegistry;
  /**
   * Phase 6 architecture explorer store. Defaults to an in-memory
   * implementation; composition roots inject
   * `createPostgresArchitectureGraphStore` when DATABASE_URL is set so
   * scanner-published graphs are visible to the API/console.
   */
  architectureGraphs?: ArchitectureGraphStore;
  /**
   * Phase 6 project policy store. Defaults to an in-memory implementation;
   * composition roots inject `createPostgresProjectPolicyStore` when
   * DATABASE_URL is set so policies are shared across processes.
   */
  policies?: ProjectPolicyStore;
}

export interface ControlPlane {
  submitTask(request: SubmitTaskRequest): Promise<StoredTask>;
  createPlan(taskId: string): Promise<PlanGraph>;
  getPlan(taskId: string): Promise<PlanGraph | undefined>;
  getTask(taskId: string): Promise<StoredTask | undefined>;
  listTasks(projectId: string): Promise<StoredTask[]>;
  cancelTask(taskId: string): Promise<StoredTask>;
  /** Persists an evidence artifact (candidate patch, manifest, plan output). */
  recordArtifact(
    taskId: string,
    input: RecordArtifactInput,
  ): Promise<TaskArtifact>;
  listArtifacts(taskId: string): Promise<TaskArtifact[]>;
  getArtifact(
    taskId: string,
    artifactId: string,
  ): Promise<TaskArtifact | undefined>;
  /**
   * Grants a publication approval bound to the task's verified candidate.
   * Only allowed once a verified candidate exists (`verified` or
   * `awaiting_publication_authorization`).
   */
  grantApproval(
    taskId: string,
    approval: ApprovalGrantInput,
  ): Promise<StoredApproval>;
  /**
   * Requests draft-PR publication of the verified candidate. Drives the task
   * `verified → awaiting_publication_authorization → publishing → completed`
   * on success; a publisher rejection leaves the task in
   * `awaiting_publication_authorization` so it can be retried or re-approved.
   */
  publish(
    taskId: string,
    options?: { approvalId?: string },
  ): Promise<PublishPortResult>;
  /**
   * Creates (or returns the existing pending) durable approval request bound
   * to the task's latest verified manifest. Idempotent per candidate —
   * repeated calls for the same manifest return the same request.
   */
  requestApproval(
    taskId: string,
    input?: { requestedBy?: string; expiresAt?: string },
  ): Promise<ApprovalRequest>;
  listApprovalRequests(
    filter?: ApprovalRequestFilter,
  ): Promise<ApprovalRequest[]>;
  /**
   * Fetches a request, lazily transitioning `pending` requests past
   * `expiresAt` to `expired` (emitting `approval.expired`). Returns
   * `undefined` for unknown ids.
   */
  getApprovalRequest(requestId: string): Promise<ApprovalRequest | undefined>;
  /**
   * Approves or rejects a pending request. Approval re-validates the request's
   * bound candidate against the *current* verified manifest (stale requests
   * fail closed), then grants a fully bound single-use `PublicationApproval`.
   */
  decideApprovalRequest(
    requestId: string,
    decision: ApprovalRequestDecision,
  ): Promise<ApprovalRequest>;
  /**
   * Generic status transition used by workers/orchestrators. Emits the
   * canonical domain event when one exists for the target status.
   */
  transition(
    taskId: string,
    to: TaskStatus,
    payload?: Record<string, unknown>,
  ): Promise<StoredTask>;
  /**
   * Phase 7 intelligence: upsert derived recommendations (dedupe-keyed,
   * dispositions preserved), list/query them, and record explicit
   * dismiss/act decisions.
   */
  upsertRecommendations(
    input: Array<
      Omit<EngineeringRecommendation, 'createdAt' | 'updatedAt'> & {
        createdAt?: string;
      }
    >,
  ): Promise<EngineeringRecommendation[]>;
  listRecommendations(filter?: {
    repositoryId?: string;
    projectId?: string;
    status?: EngineeringRecommendation['status'];
    kind?: EngineeringRecommendation['kind'];
  }): Promise<EngineeringRecommendation[]>;
  decideRecommendation(
    recommendationId: string,
    decision: {
      status: Exclude<EngineeringRecommendation['status'], 'open'>;
      decidedBy: string;
      reason?: string;
    },
  ): Promise<EngineeringRecommendation | undefined>;
  /** Project memories with provenance + revalidation policy. */
  addMemory(input: {
    projectId: string;
    kind: MemoryEntry['kind'];
    content: string;
    provenance: MemoryEntry['provenance'];
    revalidation: MemoryEntry['revalidation'];
  }): Promise<MemoryEntry>;
  listMemories(
    projectId: string,
    filter?: { status?: MemoryEntry['status'] },
  ): Promise<MemoryEntry[]>;
  revalidateMemory(
    memoryId: string,
    revision: string,
  ): Promise<MemoryEntry | undefined>;
  retractMemory(
    memoryId: string,
    reason?: string,
  ): Promise<MemoryEntry | undefined>;
  /**
   * Phase 7 productivity metrics for a project, computed from the durable
   * domain-event log (see `metrics.ts` for methodology).
   */
  getProjectMetrics(projectId: string): Promise<ProjectProductivityReport>;
  /**
   * Phase 5 worker registry: identity/capability registration + heartbeats
   * with derived health (`online` | `stale` | `draining`).
   */
  registerWorker(input: WorkerRegistration): Promise<WorkerRecord>;
  heartbeatWorker(workerId: string, ttlMs?: number): Promise<WorkerRecord>;
  drainWorker(workerId: string): Promise<WorkerRecord | undefined>;
  listWorkers(options?: { now?: Date }): Promise<WorkerRecord[]>;
  /** Phase 5 pools: grouped worker inventory + capability-aware matching. */
  listWorkerPools(options?: { now?: Date }): Promise<WorkerPoolSummary[]>;
  matchWorkers(input: {
    requiredCapabilities?: string[];
    now?: Date;
  }): Promise<WorkerRecord[]>;
  /**
   * Phase 6 project policies: tenant-scoped guardrails enforced on task
   * submission (budgets, network policy, required capabilities, concurrency,
   * quotas) and publication (forced approval). Workers also consult
   * `getProjectPolicy(projectId).allowedProviders` for model routing.
   */
  getProjectPolicy(projectId: string): Promise<ProjectPolicy | undefined>;
  putProjectPolicy(projectId: string, input: unknown): Promise<ProjectPolicy>;
  deleteProjectPolicy(projectId: string): Promise<boolean>;
  listProjectPolicies(): Promise<ProjectPolicy[]>;
  /** Phase 6 usage reporting for a project (events + artifacts derived). */
  getProjectUsage(
    projectId: string,
    options?: UsageWindowOptions,
  ): Promise<ProjectUsageReport>;
  /**
   * Canonical task trace (task → plan → step → agent-run → model/tool call,
   * plus verification and publication spans), tenant scoped: returns
   * `undefined` when the task does not exist or belongs to another project.
   */
  getTaskTrace(
    projectId: string,
    taskId: string,
  ): Promise<TaskTrace | undefined>;
  /**
   * Phase 6 architecture explorer: persist the latest graph for a project's
   * repository (newer scan replaces the prior graph), list stored graphs,
   * and answer change-impact queries against a revision-pinned graph.
   */
  recordArchitectureGraph(
    input: ArchitectureGraphSaveInput,
  ): Promise<ArchitectureGraphSummary>;
  listArchitectureGraphs(
    projectId?: string,
  ): Promise<ArchitectureGraphSummary[]>;
  getArchitectureGraph(input: {
    projectId: string;
    repositoryId: string;
  }): Promise<StoredArchitectureGraph | undefined>;
  computeArchitectureImpact(input: {
    projectId: string;
    repositoryId: string;
    paths: string[];
  }): Promise<ArchitectureImpactReport | undefined>;
}

const STATUS_EVENT: Partial<Record<TaskStatus, DomainEventType>> = {
  submitted: 'task.submitted',
  validating: 'task.validated',
  planning: 'task.planned',
  running: 'task.started',
  needs_changes: 'task.changes_requested',
  cancelled: 'task.cancelled',
  failed: 'task.failed',
};

function eventTypeFor(status: TaskStatus): DomainEventType | undefined {
  return STATUS_EVENT[status];
}

/** Task states in which a verified candidate may be published. */
const PUBLISHABLE_STATES: readonly TaskStatus[] = [
  'verified',
  'awaiting_publication_authorization',
];

function isVerifiedManifestCandidate(
  value: unknown,
): value is VerificationManifest {
  const m = value as VerificationManifest;
  return (
    !!m &&
    typeof m.manifestId === 'string' &&
    m.verification?.status === 'verified' &&
    typeof m.repository?.candidateTreeSha === 'string' &&
    typeof m.candidate?.artifactId === 'string' &&
    typeof m.candidate?.patchSha256 === 'string'
  );
}

export function createControlPlane(options: ControlPlaneOptions): ControlPlane {
  const { store } = options;
  const planner = options.planner ?? createHeuristicPlanner();
  const producer = options.producer ?? {
    service: 'control-plane',
    identity: 'local',
  };
  const clock = options.now ?? (() => new Date());
  const recommendationStore =
    options.intelligence?.recommendations ?? createRecommendationStore();
  const memoryStore = options.intelligence?.memories ?? createMemoryStore();
  const workerRegistry =
    options.workerRegistry ?? createInMemoryWorkerRegistry({ now: clock });
  const architectureGraphs =
    options.architectureGraphs ??
    createInMemoryArchitectureGraphStore({ now: clock });
  const policyStore =
    options.policies ?? createInMemoryProjectPolicyStore({ now: clock });

  async function computeUsageForProject(
    projectId: string,
    policy: ProjectPolicy | undefined,
    windowOptions: UsageWindowOptions = {},
  ): Promise<{ report: ProjectUsageReport; window: ResolvedUsageWindow }> {
    const now = clock();
    const window = resolveUsageWindow(policy, windowOptions, now);
    const tasks = await store.listByProject(projectId);
    const artifactsByTask = new Map<string, TaskArtifact[]>();
    await Promise.all(
      tasks.map(async task => {
        artifactsByTask.set(
          task.task.taskId,
          await store.listArtifacts(task.task.taskId),
        );
      }),
    );
    const report = computeProjectUsage({
      projectId,
      tasks,
      artifactsByTask,
      now,
      window,
      policy,
    });
    return { report, window };
  }

  /**
   * Applies the persisted project policy to a submission (fail closed):
   * rejects disallowed network policies, caps budgets, merges required worker
   * capabilities, forces publication approval, enforces concurrency and
   * usage quotas.
   */
  async function applyPolicyToSubmit(
    request: SubmitTaskRequest,
  ): Promise<SubmitTaskRequest> {
    const policy = await policyStore.get(request.projectId);
    if (!policy) return request;

    const networkPolicy =
      request.constraints?.networkPolicy ?? 'deny_by_default';
    if (
      policy.allowedNetworkPolicies &&
      !policy.allowedNetworkPolicies.includes(networkPolicy)
    ) {
      throw new ProjectPolicyViolationError(
        `network policy "${networkPolicy}" is not allowed by project policy for ${request.projectId}`,
        'policy_violation',
        { allowedNetworkPolicies: policy.allowedNetworkPolicies },
      );
    }

    let constraints = request.constraints
      ? { ...request.constraints }
      : undefined;
    if (policy.maxTaskCostMicros !== undefined) {
      if (
        constraints?.maxCostMicros !== undefined &&
        constraints.maxCostMicros > policy.maxTaskCostMicros
      ) {
        throw new ProjectPolicyViolationError(
          `task maxCostMicros ${constraints.maxCostMicros} exceeds project policy cap ${policy.maxTaskCostMicros}`,
          'policy_violation',
          { maxTaskCostMicros: policy.maxTaskCostMicros },
        );
      }
      constraints = {
        ...constraints,
        maxCostMicros: constraints?.maxCostMicros ?? policy.maxTaskCostMicros,
      };
    }
    if (policy.maxTaskDeadlineSeconds !== undefined) {
      if (
        constraints?.deadlineSeconds !== undefined &&
        constraints.deadlineSeconds > policy.maxTaskDeadlineSeconds
      ) {
        throw new ProjectPolicyViolationError(
          `task deadlineSeconds ${constraints.deadlineSeconds} exceeds project policy cap ${policy.maxTaskDeadlineSeconds}`,
          'policy_violation',
          { maxTaskDeadlineSeconds: policy.maxTaskDeadlineSeconds },
        );
      }
      constraints = {
        ...constraints,
        deadlineSeconds:
          constraints?.deadlineSeconds ?? policy.maxTaskDeadlineSeconds,
      };
    }

    const requiredCapabilities = [
      ...new Set([
        ...(request.requiredCapabilities ?? []),
        ...(policy.requiredWorkerCapabilities ?? []),
      ]),
    ];
    const baseApproval = request.approvalPolicy ?? {
      mode: 'manual' as const,
      publicationRequiresApproval: true,
    };
    const approvalPolicy = policy.requirePublicationApproval
      ? { ...baseApproval, publicationRequiresApproval: true }
      : baseApproval;

    if (policy.maxConcurrentTasks !== undefined) {
      const active = (await store.listByProject(request.projectId)).filter(
        stored => !isTerminalTaskStatus(stored.task.status),
      ).length;
      if (active >= policy.maxConcurrentTasks) {
        throw new ProjectPolicyViolationError(
          `project concurrency limit reached (${active}/${policy.maxConcurrentTasks} active tasks)`,
          'policy_violation',
          { maxConcurrentTasks: policy.maxConcurrentTasks, active },
        );
      }
    }

    if (policy.quota) {
      const { report, window } = await computeUsageForProject(
        request.projectId,
        policy,
      );
      if (report.quota && report.quota.exceeded.length > 0) {
        throw new ProjectPolicyViolationError(
          `project usage quota exhausted (${report.quota.exceeded.join(', ')})`,
          'quota_exceeded',
          {
            exceeded: report.quota.exceeded,
            limits: report.quota.limits,
            used: report.quota.used,
            window: report.quota.window,
            since: window.since,
          },
        );
      }
    }

    return {
      ...request,
      ...(constraints ? { constraints } : {}),
      requiredCapabilities,
      approvalPolicy,
    };
  }

  /** Event span: every task event is a child span of the task root span. */
  function eventTraceSpan(record: StoredTask): {
    traceId: string;
    spanId: string;
    parentSpanId: string;
  } {
    const root = resolveTraceRoot(record.events, record.task.taskId);
    const child = childTraceContext(formatTraceparent(root));
    return {
      traceId: root.traceId,
      spanId: child.spanId,
      parentSpanId: root.spanId,
    };
  }

  function envelope(
    record: StoredTask,
    eventType: DomainEventType,
    payload: Record<string, unknown>,
    explicitSpan?: { traceId: string; spanId: string; parentSpanId?: string },
  ): EventEnvelope {
    const task = record.task;
    const span = explicitSpan ?? eventTraceSpan(record);
    return {
      eventId: createId(ID_PREFIXES.event),
      eventType,
      schemaVersion: EVENT_SCHEMA_VERSION,
      occurredAt: clock().toISOString(),
      projectId: task.projectId,
      aggregateType: 'task',
      aggregateId: task.taskId,
      correlationId: task.taskId,
      traceId: span.traceId,
      spanId: span.spanId,
      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      producer,
      payload: { status: task.status, version: task.version, ...payload },
    };
  }

  async function emitEvent(
    record: StoredTask,
    eventType: DomainEventType,
    payload: Record<string, unknown>,
  ): Promise<EventEnvelope> {
    const event = envelope(record, eventType, payload);
    await store.appendEvents(record.task.taskId, [event]);
    record.events = [...record.events, event];
    return event;
  }

  /**
   * Appends a non-task aggregate envelope (verification, draft-pr,
   * publication) to the generic outbox, causally linked to the task event
   * that triggered it. Best-effort: the task-aggregate event is already
   * durable, so a fan-out failure must not fail the operation.
   */
  async function emitAggregateEnvelope(
    record: StoredTask,
    aggregateType: string,
    aggregateId: string,
    eventType: DomainEventType,
    payload: Record<string, unknown>,
    causationId?: string,
  ): Promise<void> {
    if (!options.outbox) return;
    const task = record.task;
    const event: EventEnvelope = {
      eventId: createId(ID_PREFIXES.event),
      eventType,
      schemaVersion: EVENT_SCHEMA_VERSION,
      occurredAt: clock().toISOString(),
      projectId: task.projectId,
      aggregateType,
      aggregateId,
      correlationId: task.taskId,
      causationId,
      ...eventTraceSpan(record),
      producer,
      payload,
    };
    try {
      await options.outbox.append([event]);
    } catch {
      // Fan-out is auxiliary; the task-aggregate event remains authoritative.
    }
  }

  async function persistTransition(
    stored: StoredTask,
    next: TaskSpec,
  ): Promise<StoredTask> {
    const eventType = eventTypeFor(next.status);
    const events: EventEnvelope[] = [];
    const updated: StoredTask = { task: next, events: stored.events };
    if (eventType) {
      const event = envelope(updated, eventType, {});
      events.push(event);
      updated.events = [...stored.events, event];
    }
    const saved = store.saveWithEvents
      ? await store.saveWithEvents(next, stored.task.version, events)
      : await store.save(next, stored.task.version);
    if (!saved) {
      throw new ConcurrencyConflictError(
        next.taskId,
        stored.task.version,
        next.version,
      );
    }
    if (!store.saveWithEvents && events.length > 0) {
      await store.appendEvents(next.taskId, events);
    }
    return updated;
  }

  /** Latest stored manifest whose verification status is `verified`. */
  async function latestVerifiedManifest(
    taskId: string,
  ): Promise<
    { artifact: TaskArtifact; manifest: VerificationManifest } | undefined
  > {
    const artifacts = await store.listArtifacts(taskId);
    for (let i = artifacts.length - 1; i >= 0; i--) {
      const artifact = artifacts[i];
      if (artifact.kind !== 'verification-manifest' || !artifact.content) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(artifact.content);
        if (isVerifiedManifestCandidate(parsed)) {
          return { artifact, manifest: parsed };
        }
      } catch {
        // Malformed artifact content is skipped, not fatal.
      }
    }
    return undefined;
  }

  const approvalValidityMs = options.approvalValidityMs ?? 24 * 60 * 60 * 1000;

  function requestExpired(request: ApprovalRequest): boolean {
    return (
      request.status === 'pending' &&
      !!request.expiresAt &&
      new Date(request.expiresAt).getTime() <= clock().getTime()
    );
  }

  /** Lazily expires a pending request past its deadline; emits the event. */
  async function expireRequestIfNeeded(
    request: ApprovalRequest,
    stored: StoredTask | undefined,
  ): Promise<ApprovalRequest> {
    if (!requestExpired(request)) return request;
    const expired: ApprovalRequest = {
      ...request,
      status: 'expired',
      decidedAt: clock().toISOString(),
      decisionReason: 'request expired before a decision',
    };
    await store.saveApprovalRequest(expired);
    if (stored) {
      await emitEvent(stored, 'approval.expired', {
        requestId: request.requestId,
        taskId: request.taskId,
      });
    }
    return expired;
  }

  /**
   * Returns the pending request already bound to this manifest, or creates
   * and persists a new one. Idempotent per (task, action, manifest, candidate).
   */
  async function ensurePendingApprovalRequest(
    stored: StoredTask,
    manifest: VerificationManifest,
    input: { requestedBy?: string; expiresAt?: string } = {},
  ): Promise<ApprovalRequest> {
    const pending = await store.listApprovalRequests({
      taskId: stored.task.taskId,
      status: 'pending',
    });
    for (const candidate of pending) {
      const fresh = await expireRequestIfNeeded(candidate, stored);
      if (
        fresh.status === 'pending' &&
        fresh.action === 'publication' &&
        fresh.manifestId === manifest.manifestId &&
        fresh.candidateTreeSha === manifest.repository.candidateTreeSha
      ) {
        return fresh;
      }
    }

    const request: ApprovalRequest = {
      requestId: createId(ID_PREFIXES.approvalRequest),
      taskId: stored.task.taskId,
      action: 'publication',
      status: 'pending',
      repositoryId: manifest.repository.repositoryId,
      baseSha: manifest.repository.baseSha,
      candidateTreeSha: manifest.repository.candidateTreeSha,
      targetBranch: manifest.publication.targetBranch,
      manifestId: manifest.manifestId,
      requestedBy: input.requestedBy,
      requestedAt: clock().toISOString(),
      expiresAt: input.expiresAt,
    };
    await store.saveApprovalRequest(request);
    await emitEvent(stored, 'approval.requested', {
      requestId: request.requestId,
      manifestId: manifest.manifestId,
      candidateTreeSha: request.candidateTreeSha,
      requestedBy: request.requestedBy,
    });
    return request;
  }

  /** Saves a granted approval and emits `approval.granted` on the task. */
  async function saveApprovalGrant(
    stored: StoredTask,
    approval: StoredApproval,
    requestId?: string,
  ): Promise<void> {
    await store.saveApproval(approval);
    await emitEvent(stored, 'approval.granted', {
      approvalId: approval.approvalId,
      ...(requestId ? { requestId } : {}),
      candidateTreeSha: approval.candidateTreeSha,
      grantedBy: approval.grantedBy,
    });
  }

  function parseReviewRecord(
    artifact: TaskArtifact,
  ): AgentReviewRecord | undefined {
    if (!artifact.content) return undefined;
    try {
      const parsed = JSON.parse(artifact.content) as AgentReviewRecord;
      if (
        typeof parsed.stepId !== 'string' ||
        typeof parsed.role !== 'string' ||
        typeof parsed.disposition?.verdict !== 'string'
      ) {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  function parseRunsRecord(
    artifact: TaskArtifact,
  ): AgentRunsRecord | undefined {
    if (!artifact.content) return undefined;
    try {
      const parsed = JSON.parse(artifact.content) as AgentRunsRecord;
      if (!Array.isArray(parsed.runs)) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  /**
   * Independent-review gate (roadmap Phase 4): when the task's plan
   * contained review steps, publication requires review evidence artifacts
   * bound to the *exact* candidate tree — at least one approving
   * disposition from a reviewer role, no `request_changes`, and no
   * self-review (a review run that also performed writer-kind work).
   * Evidence for any other candidate is ignored; missing evidence fails
   * closed.
   */
  async function assertIndependentReviewEvidence(
    taskId: string,
    manifest: VerificationManifest,
  ): Promise<void> {
    const candidateTreeSha = manifest.repository.candidateTreeSha;
    const artifacts = await store.listArtifacts(taskId);
    const reviews = artifacts
      .filter(
        a =>
          a.kind === AGENT_REVIEW_ARTIFACT_KIND &&
          a.metadata?.candidateTreeSha === candidateTreeSha,
      )
      .map(parseReviewRecord)
      .filter((r): r is AgentReviewRecord => r !== undefined);
    const runsArtifact = [...artifacts]
      .reverse()
      .find(
        a =>
          a.kind === AGENT_RUNS_ARTIFACT_KIND &&
          a.metadata?.candidateTreeSha === candidateTreeSha,
      );
    const runs = runsArtifact ? parseRunsRecord(runsArtifact) : undefined;

    if (reviews.length === 0) {
      throw new IndependentReviewError(
        taskId,
        'plan includes review steps but no review evidence is bound to this candidate',
      );
    }
    if (reviews.some(r => r.disposition.verdict === 'request_changes')) {
      throw new IndependentReviewError(
        taskId,
        'an independent reviewer requested changes on this candidate',
      );
    }
    const approving = reviews.filter(
      r => r.disposition.verdict === 'approve' && REVIEWER_ROLES.has(r.role),
    );
    if (approving.length === 0) {
      throw new IndependentReviewError(
        taskId,
        'no approving disposition from a reviewer role for this candidate',
      );
    }
    // Self-review guard: writer-kind steps and their agent runs must not
    // overlap with the approving review's step or agent run.
    const writerStepIds = new Set(
      (runs?.runs ?? [])
        .filter(r => WRITER_STEP_KINDS.has(r.kind))
        .map(r => r.stepId),
    );
    const writerRunIds = new Set(
      (runs?.runs ?? [])
        .filter(r => WRITER_STEP_KINDS.has(r.kind) && r.agentRunId)
        .map(r => r.agentRunId as string),
    );
    for (const review of approving) {
      if (writerStepIds.has(review.stepId)) {
        throw new IndependentReviewError(
          taskId,
          `review step ${review.stepId} also performed writer-kind work`,
        );
      }
      if (review.agentRunId && writerRunIds.has(review.agentRunId)) {
        throw new IndependentReviewError(
          taskId,
          `review agent run ${review.agentRunId} also performed writer-kind work`,
        );
      }
    }
  }

  const controlPlane: ControlPlane = {
    async submitTask(request) {
      // Apply project policy only once the request carries a usable project
      // id; malformed requests fall through to createTask's validation.
      const effective =
        typeof request?.projectId === 'string' && request.projectId.trim()
          ? await applyPolicyToSubmit(request)
          : request;
      const task = createTask(effective);
      const record: StoredTask = { task, events: [] };
      // The submitted event carries the task's root trace span; every later
      // event, agent run, model call, tool call and verification span is
      // parented under it.
      const root = createTraceContext();
      const event = envelope(
        record,
        'task.submitted',
        {},
        {
          traceId: root.traceId,
          spanId: root.spanId,
        },
      );
      if (store.insertWithEvents) {
        await store.insertWithEvents(record, [event]);
      } else {
        await store.insert(record);
        await store.appendEvents(task.taskId, [event]);
      }
      return { task, events: [event] };
    },

    async createPlan(taskId) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);

      const existing = await store.getPlan(taskId);
      if (existing) return existing;
      if (stored.task.status !== 'submitted') {
        throw new PlanCreationConflictError(taskId, stored.task.status);
      }

      return store.savePlan(await planner.plan(stored.task));
    },

    async getPlan(taskId) {
      if (!(await store.get(taskId))) throw new TaskNotFoundError(taskId);
      return store.getPlan(taskId);
    },
    getTask: taskId => store.get(taskId),
    listTasks: projectId => store.listByProject(projectId),

    async cancelTask(taskId) {
      const stored = await store.get(taskId);
      if (!stored) {
        throw new TaskNotFoundError(taskId);
      }
      const next = transitionTask(
        stored.task,
        'cancelled',
        stored.task.version,
      );
      return persistTransition(stored, next);
    },

    async recordArtifact(taskId, input) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);
      const artifact: TaskArtifact = {
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        artifactId: input.artifactId ?? createId(ID_PREFIXES.artifact),
        taskId,
        kind: input.kind,
        content: input.content,
        uri: input.uri,
        sha256: input.sha256,
        createdAt: clock().toISOString(),
        metadata: input.metadata,
      };
      await store.saveArtifact(artifact);
      await emitEvent(stored, 'artifact.created', {
        artifactId: artifact.artifactId,
        kind: artifact.kind,
      });

      // Durable lifecycle signals for the verification aggregate (outbox-backed).
      // The full manifest is stored as the artifact; the event carries ids only.
      if (artifact.kind === 'verification-manifest' && artifact.content) {
        try {
          const manifest = JSON.parse(artifact.content) as VerificationManifest;
          if (manifest?.manifestId && manifest?.verification?.status) {
            const payload = {
              manifestId: manifest.manifestId,
              verificationStatus: manifest.verification.status,
              candidateTreeSha: manifest.repository?.candidateTreeSha,
              candidateArtifactId: manifest.candidate?.artifactId,
            };
            const event = await emitEvent(
              stored,
              'verification.completed',
              payload,
            );
            await emitAggregateEnvelope(
              stored,
              'verification',
              manifest.manifestId,
              'verification.completed',
              payload,
              event.eventId,
            );
            if (manifest.verification.status === 'verified') {
              await emitEvent(stored, 'candidate.verified', {
                manifestId: manifest.manifestId,
                candidateTreeSha: manifest.repository?.candidateTreeSha,
                candidateArtifactId: manifest.candidate?.artifactId,
              });
            }
          }
        } catch {
          // Malformed manifest content must not break artifact recording.
        }
      }
      return artifact;
    },

    async listArtifacts(taskId) {
      if (!(await store.get(taskId))) throw new TaskNotFoundError(taskId);
      return store.listArtifacts(taskId);
    },

    async getArtifact(taskId, artifactId) {
      if (!(await store.get(taskId))) throw new TaskNotFoundError(taskId);
      return store.getArtifact(taskId, artifactId);
    },

    async grantApproval(taskId, approval) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);
      if (
        stored.task.status !== 'verified' &&
        stored.task.status !== 'awaiting_publication_authorization'
      ) {
        throw new ApprovalStateError(taskId, stored.task.status);
      }
      if (!approval.grantedBy?.trim()) {
        throw new ValidationError(
          'approval.grantedBy is required',
          'grantedBy',
        );
      }
      if (!approval.candidateTreeSha?.trim()) {
        throw new ValidationError(
          'approval.candidateTreeSha is required',
          'candidateTreeSha',
        );
      }
      const candidate = await latestVerifiedManifest(taskId);
      if (!candidate) {
        throw new VerifiedCandidateNotFoundError(taskId);
      }
      if (
        approval.candidateTreeSha !==
        candidate.manifest.repository.candidateTreeSha
      ) {
        throw new ApprovalStateError(
          taskId,
          stored.task.status,
          'approval candidateTreeSha does not match the verified candidate',
        );
      }
      const record: StoredApproval = {
        ...approval,
        approvalId: approval.approvalId || createId(ID_PREFIXES.approval),
        grantedAt: approval.grantedAt || clock().toISOString(),
        taskId,
      };
      await saveApprovalGrant(stored, record);
      return record;
    },

    async requestApproval(taskId, input = {}) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);
      if (
        stored.task.status !== 'verified' &&
        stored.task.status !== 'awaiting_publication_authorization'
      ) {
        throw new ApprovalStateError(taskId, stored.task.status);
      }
      const candidate = await latestVerifiedManifest(taskId);
      if (!candidate) {
        throw new VerifiedCandidateNotFoundError(taskId);
      }
      return ensurePendingApprovalRequest(stored, candidate.manifest, input);
    },

    async listApprovalRequests(filter = {}) {
      const requests = await store.listApprovalRequests(filter);
      // Lazily expire pending requests past their deadline.
      const out: ApprovalRequest[] = [];
      for (const request of requests) {
        if (request.status !== 'pending') {
          out.push(request);
          continue;
        }
        const stored = requestExpired(request)
          ? await store.get(request.taskId)
          : undefined;
        out.push(await expireRequestIfNeeded(request, stored));
      }
      return out;
    },

    async getApprovalRequest(requestId) {
      const request = await store.getApprovalRequest(requestId);
      if (!request) return undefined;
      const stored = requestExpired(request)
        ? await store.get(request.taskId)
        : undefined;
      return expireRequestIfNeeded(request, stored);
    },

    async decideApprovalRequest(requestId, decision) {
      const found = await store.getApprovalRequest(requestId);
      if (!found) throw new ApprovalRequestNotFoundError(requestId);
      const stored = await store.get(found.taskId);
      if (!stored) throw new TaskNotFoundError(found.taskId);

      const request = await expireRequestIfNeeded(found, stored);
      if (request.status !== 'pending') {
        throw new ApprovalRequestStateError(
          requestId,
          request.status,
          'only pending requests can be decided',
        );
      }
      if (!decision.decidedBy?.trim()) {
        throw new ValidationError(
          'decision.decidedBy is required',
          'decidedBy',
        );
      }

      const decidedAt = clock().toISOString();
      if (decision.decision === 'rejected') {
        const rejected: ApprovalRequest = {
          ...request,
          status: 'rejected',
          decidedBy: decision.decidedBy,
          decidedAt,
          decisionReason: decision.reason,
        };
        await store.saveApprovalRequest(rejected);
        await emitEvent(stored, 'approval.rejected', {
          requestId,
          taskId: request.taskId,
          decidedBy: decision.decidedBy,
          reason: decision.reason,
        });
        return rejected;
      }

      // approved — the request's bound candidate must still be the verified
      // candidate, and the task must still be in a grantable state.
      if (
        stored.task.status !== 'verified' &&
        stored.task.status !== 'awaiting_publication_authorization'
      ) {
        throw new ApprovalStateError(
          request.taskId,
          stored.task.status,
          'task is no longer awaiting publication authorization',
        );
      }
      const candidate = await latestVerifiedManifest(request.taskId);
      if (
        !candidate ||
        candidate.manifest.manifestId !== request.manifestId ||
        candidate.manifest.repository.candidateTreeSha !==
          request.candidateTreeSha
      ) {
        throw new ApprovalRequestStateError(
          requestId,
          request.status,
          'verified candidate changed since the request was created',
        );
      }
      const { manifest } = candidate;
      const approval: StoredApproval = {
        approvalId: createId(ID_PREFIXES.approval),
        taskId: request.taskId,
        grantedBy: decision.decidedBy,
        grantedAt: decidedAt,
        expiresAt:
          decision.expiresAt ??
          new Date(clock().getTime() + approvalValidityMs).toISOString(),
        candidateTreeSha: manifest.repository.candidateTreeSha,
        repositoryId: manifest.repository.repositoryId,
        baseSha: manifest.repository.baseSha,
        targetBranch: manifest.publication.targetBranch,
        nonce: createId('nonce'),
        scope: decision.scope,
      };
      await saveApprovalGrant(stored, approval, requestId);
      const approved: ApprovalRequest = {
        ...request,
        status: 'approved',
        decidedBy: decision.decidedBy,
        decidedAt,
        decisionReason: decision.reason,
        approvalId: approval.approvalId,
      };
      await store.saveApprovalRequest(approved);
      return approved;
    },

    async publish(taskId, publishOptions = {}) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);
      if (!PUBLISHABLE_STATES.includes(stored.task.status)) {
        throw new PublicationStateError(taskId, stored.task.status);
      }
      if (!options.publisher || !options.repositoryPathFor) {
        throw new PublicationUnavailableError(taskId);
      }

      const candidate = await latestVerifiedManifest(taskId);
      if (!candidate) {
        throw new VerifiedCandidateNotFoundError(taskId);
      }
      const { manifest } = candidate;
      const patchArtifact = await store.getArtifact(
        taskId,
        manifest.candidate.artifactId,
      );
      if (!patchArtifact?.content) {
        throw new VerifiedCandidateNotFoundError(taskId);
      }
      const repositoryPath = options.repositoryPathFor(stored.task);
      if (!repositoryPath) {
        throw new PublicationUnavailableError(taskId);
      }

      const grants = await store.listApprovals(taskId);
      const approval = publishOptions.approvalId
        ? grants.find(a => a.approvalId === publishOptions.approvalId)
        : grants[grants.length - 1];
      const policy = await policyStore.get(stored.task.projectId);
      const requiresApproval =
        policy?.requirePublicationApproval === true ||
        (stored.task.approvalPolicy?.publicationRequiresApproval ?? true);
      if (requiresApproval && !approval) {
        // Durable human intervention: leave a pending request bound to the
        // verified candidate so publication can be authorized later.
        await ensurePendingApprovalRequest(stored, manifest);
        throw new ApprovalRequiredError(taskId);
      }
      if (
        approval &&
        approval.candidateTreeSha !== manifest.repository.candidateTreeSha
      ) {
        throw new ApprovalStateError(
          taskId,
          stored.task.status,
          'approval is bound to a different candidate tree',
        );
      }

      // Independent review evidence (Phase 4): plans with review steps may
      // only publish a candidate carrying approving review artifacts bound
      // to this exact tree — agent self-report is not review evidence.
      const taskPlan = await store.getPlan(taskId);
      if (taskPlan?.steps.some(s => s.kind === 'review')) {
        await assertIndependentReviewEvidence(taskId, manifest);
      }

      // verified → awaiting_publication_authorization before invoking the
      // publisher so the task records that publication was requested.
      let current = stored;
      if (current.task.status === 'verified') {
        current = await persistTransition(
          current,
          transitionTask(
            current.task,
            'awaiting_publication_authorization',
            current.task.version,
          ),
        );
      }

      const result = await options.publisher.publish({
        task: current.task,
        manifest,
        repositoryPath,
        candidatePatch: patchArtifact.content,
        approval,
      });

      if (!result.ok) {
        const payload = {
          manifestId: manifest.manifestId,
          reason: result.reason,
          detail: result.detail,
        };
        const event = await emitEvent(current, 'publication.rejected', payload);
        await emitAggregateEnvelope(
          current,
          'publication',
          manifest.manifestId,
          'publication.rejected',
          payload,
          event.eventId,
        );
        return result;
      }

      current = await persistTransition(
        current,
        transitionTask(current.task, 'publishing', current.task.version),
      );
      current = await persistTransition(
        current,
        transitionTask(current.task, 'completed', current.task.version),
      );
      const payload = {
        pr: result.pr,
        auditEventId: result.auditEventId,
        manifestId: manifest.manifestId,
      };
      const event = await emitEvent(current, 'draft_pr.created', payload);
      await emitAggregateEnvelope(
        current,
        'draft-pr',
        result.pr.prId,
        'draft_pr.created',
        payload,
        event.eventId,
      );
      return result;
    },

    async transition(taskId, to, payload = {}) {
      const stored = await store.get(taskId);
      if (!stored) {
        throw new TaskNotFoundError(taskId);
      }
      const next = transitionTask(stored.task, to, stored.task.version);
      const updated = await persistTransition(stored, next);
      // Attach caller payload to the emitted event when a canonical type exists.
      if (payload && Object.keys(payload).length > 0) {
        const eventType = eventTypeFor(to);
        if (eventType) {
          const event = envelope(updated, eventType, payload);
          await store.appendEvents(taskId, [event]);
          updated.events = [...updated.events, event];
        }
      }
      return updated;
    },

    async upsertRecommendations(input) {
      const out: EngineeringRecommendation[] = [];
      for (const rec of input) {
        out.push(await recommendationStore.upsert(rec));
      }
      return out;
    },

    listRecommendations: filter => recommendationStore.list(filter),

    decideRecommendation: (recommendationId, decision) =>
      recommendationStore.decide(recommendationId, decision),

    addMemory: input => memoryStore.add(input),

    listMemories: (projectId, filter) => memoryStore.list(projectId, filter),

    revalidateMemory: (memoryId, revision) =>
      memoryStore.revalidate(memoryId, revision),

    retractMemory: (memoryId, reason) => memoryStore.retract(memoryId, reason),

    async getProjectMetrics(projectId) {
      const tasks = await store.listByProject(projectId);
      return computeProjectMetrics(projectId, tasks, clock().toISOString());
    },

    registerWorker: input => workerRegistry.register(input),

    heartbeatWorker: (workerId, ttlMs) =>
      workerRegistry.heartbeat(workerId, ttlMs),

    drainWorker: workerId => workerRegistry.drain(workerId),

    listWorkers: listOptions => workerRegistry.list(listOptions),

    async listWorkerPools(listOptions) {
      return summarizeWorkerPools(await workerRegistry.list(listOptions));
    },

    async matchWorkers(input) {
      const workers = await workerRegistry.list({ now: input.now });
      return matchWorkersForCapabilities(
        workers,
        input.requiredCapabilities ?? [],
      );
    },

    async getProjectPolicy(projectId) {
      return policyStore.get(normalizeProjectId(projectId));
    },

    async putProjectPolicy(projectId, input) {
      const id = normalizeProjectId(projectId);
      const normalized = normalizeProjectPolicyInput(input);
      const policy: ProjectPolicy = {
        ...normalized,
        projectId: id,
        schemaVersion: PROJECT_POLICY_SCHEMA_VERSION,
        updatedAt: clock().toISOString(),
      };
      return policyStore.save(policy);
    },

    deleteProjectPolicy: projectId =>
      policyStore.delete(normalizeProjectId(projectId)),

    listProjectPolicies: () => policyStore.list(),

    async getProjectUsage(projectId, usageOptions = {}) {
      const id = normalizeProjectId(projectId);
      const policy = await policyStore.get(id);
      const { report } = await computeUsageForProject(id, policy, usageOptions);
      return report;
    },

    async getTaskTrace(projectId, taskId) {
      const stored = await store.get(taskId);
      if (!stored || stored.task.projectId !== projectId) return undefined;
      const [plan, artifacts] = await Promise.all([
        store.getPlan(taskId),
        store.listArtifacts(taskId),
      ]);
      return computeTaskTrace({
        projectId,
        stored,
        plan,
        artifacts,
        now: clock(),
      });
    },

    recordArchitectureGraph: input => architectureGraphs.save(input),

    listArchitectureGraphs: projectId => architectureGraphs.list(projectId),

    getArchitectureGraph: input =>
      architectureGraphs.getLatest(input.projectId, input.repositoryId),

    async computeArchitectureImpact(input) {
      const stored = await architectureGraphs.getLatest(
        input.projectId,
        input.repositoryId,
      );
      if (!stored) return undefined;
      return {
        projectId: stored.projectId,
        ...computeArchitectureImpact(stored.graph, input.paths),
      };
    },
  };

  return controlPlane;
}

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Task not found: ${taskId}`);
    this.name = 'TaskNotFoundError';
  }
}

export class PlanCreationConflictError extends Error {
  constructor(taskId: string, status: TaskStatus) {
    super(`Cannot create a plan for task ${taskId} in status "${status}"`);
    this.name = 'PlanCreationConflictError';
  }
}

/** Approval granted while the task has no verified candidate to bind to. */
export class ApprovalStateError extends Error {
  constructor(taskId: string, status: TaskStatus, detail?: string) {
    super(
      `Cannot grant publication approval for task ${taskId} in status "${status}"` +
        (detail ? `: ${detail}` : ''),
    );
    this.name = 'ApprovalStateError';
  }
}

/** Publish blocked because independent-review evidence is missing,
 *  non-approving, stale, or self-issued for the candidate. */
export class IndependentReviewError extends Error {
  constructor(taskId: string, detail: string) {
    super(`Cannot publish task ${taskId}: ${detail}`);
    this.name = 'IndependentReviewError';
  }
}

/** Publish requested while the task is not in a publishable state. */
export class PublicationStateError extends Error {
  constructor(taskId: string, status: TaskStatus) {
    super(
      `Cannot publish task ${taskId} in status "${status}"; expected "verified" or "awaiting_publication_authorization"`,
    );
    this.name = 'PublicationStateError';
  }
}

/** No verified manifest/patch artifacts exist for the task. */
export class VerifiedCandidateNotFoundError extends Error {
  constructor(taskId: string) {
    super(`No verified candidate artifacts found for task ${taskId}`);
    this.name = 'VerifiedCandidateNotFoundError';
  }
}

/** Task policy requires an approval but none was supplied/resolved. */
export class ApprovalRequiredError extends Error {
  constructor(taskId: string) {
    super(`Task ${taskId} requires a publication approval`);
    this.name = 'ApprovalRequiredError';
  }
}

/** Approval request id does not exist. */
export class ApprovalRequestNotFoundError extends Error {
  constructor(requestId: string) {
    super(`Approval request not found: ${requestId}`);
    this.name = 'ApprovalRequestNotFoundError';
  }
}

/** Approval request exists but cannot be decided in its current state. */
export class ApprovalRequestStateError extends Error {
  constructor(
    requestId: string,
    status: ApprovalRequestStatus | string,
    detail?: string,
  ) {
    super(
      `Cannot decide approval request ${requestId} in status "${status}"` +
        (detail ? `: ${detail}` : ''),
    );
    this.name = 'ApprovalRequestStateError';
  }
}

/** Publisher port or repository path is not configured (fail closed). */
export class PublicationUnavailableError extends Error {
  constructor(taskId: string) {
    super(`Publication is not configured for task ${taskId}`);
    this.name = 'PublicationUnavailableError';
  }
}
