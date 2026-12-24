import {
  createId,
  deriveSpanId,
  formatTraceparent,
  ID_PREFIXES,
  isTerminalTaskStatus,
  resolveTraceRoot,
  type AgentOutcome,
  type EventEnvelope,
  type TaskSpec,
  type TaskStatus,
  type TraceCallRecord,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  AGENT_REVIEW_ARTIFACT_KIND,
  AGENT_RUNS_ARTIFACT_KIND,
  buildStepInput,
  parseReviewDisposition,
  type AgentReviewRecord,
  type AgentRunsRecord,
  type AgentRunRecord,
  type PlanContext,
  type PlanStepAgentInput,
  type UpstreamStepResult,
  type AgentRole,
  createHeuristicPlanner,
  type PlanGraph,
  type PlanStep,
  type TaskPlanner,
} from '@ai-toolkit/platform-agent-planner';
import {
  createAgentRuntime,
  type AgentRuntime,
  type AgentRuntimeEvent,
  type RoutedAssignment,
} from '@ai-toolkit/platform-agent-runtime';
import {
  createModelRouter,
  type ModelRouter,
  type RouteRequest,
} from '@ai-toolkit/platform-model-router';
import type { ModelPort } from '@ai-toolkit/platform-model-adapters';
import {
  createPolicyBroker,
  createToolRegistry,
  type ToolRegistry,
} from '@ai-toolkit/platform-tool-registry';
import {
  createGitWorktreeBackend,
  type WorkspaceBackend,
  type WorkspacePort,
} from '@ai-toolkit/platform-sandbox';
import { createWorkspaceTools } from '@ai-toolkit/platform-workspace-tools';
import type { ControlPlane } from '@ai-toolkit/control-plane';
import type { VerificationService } from '@ai-toolkit/verification-service';
import type {
  WorkflowDefinitionImpl,
  WorkflowEngine,
  WorkflowManifest,
  WorkflowRun,
} from '@ai-toolkit/platform-workflow';
import {
  buildTaskExecutionManifest,
  groupPlanLevels,
  type PlanLevelExecutorHandle,
} from './plan-level-handler';

export interface WorkerLease {
  leaseId: string;
  fencingToken: number;
  taskId: string;
  expiresAt: string;
}

export interface LeaseManager {
  acquire(taskId: string, ttlMs?: number): Promise<WorkerLease>;
  heartbeat(lease: WorkerLease, ttlMs?: number): Promise<WorkerLease>;
  /** Throws if the lease is stale (fencing token superseded or expired). */
  assertCurrent(lease: WorkerLease): Promise<void>;
  release(lease: WorkerLease): Promise<void>;
}

/** In-memory lease manager with monotonically increasing fencing tokens. */
export function createLeaseManager(
  now: () => Date = () => new Date(),
): LeaseManager {
  const leases = new Map<string, WorkerLease & { fencingToken: number }>();
  const tokens = new Map<string, number>();
  return {
    async acquire(taskId, ttlMs = 60_000) {
      const fencingToken = (tokens.get(taskId) ?? 0) + 1;
      tokens.set(taskId, fencingToken);
      const lease: WorkerLease = {
        leaseId: createId('lease'),
        fencingToken,
        taskId,
        expiresAt: new Date(now().getTime() + ttlMs).toISOString(),
      };
      leases.set(taskId, lease);
      return lease;
    },
    async heartbeat(lease, ttlMs = 60_000) {
      const current = leases.get(lease.taskId);
      if (!current || current.fencingToken !== lease.fencingToken) {
        throw new Error(`stale lease for task ${lease.taskId}`);
      }
      current.expiresAt = new Date(now().getTime() + ttlMs).toISOString();
      return { ...current };
    },
    async assertCurrent(lease) {
      const current = leases.get(lease.taskId);
      if (!current || current.fencingToken !== lease.fencingToken) {
        throw new Error(`stale fencing token for task ${lease.taskId}`);
      }
      if (new Date(current.expiresAt).getTime() < now().getTime()) {
        throw new Error(`lease expired for task ${lease.taskId}`);
      }
    },
    async release(lease) {
      const current = leases.get(lease.taskId);
      if (current && current.fencingToken === lease.fencingToken) {
        leases.delete(lease.taskId);
      }
    },
  };
}

/**
 * Structural port over the durable Postgres workflow engine
 * (`@ai-toolkit/durable-workflow-engine`). Defined here so the worker does
 * not depend on the service package; the composition root injects the real
 * engine when `DATABASE_URL` is set.
 */
export interface DurableWorkflowEngine {
  start(
    manifest: WorkflowManifest,
    input: unknown,
    opts: { taskId: string; runId?: string },
  ): Promise<WorkflowRun>;
  drive(runId: string): Promise<WorkflowRun>;
  get(runId: string): Promise<WorkflowRun | undefined>;
  requestCancel(runId: string): Promise<void>;
}

/**
 * Memo store for completed agent assignments (`agent_runs.idempotency_key`).
 * When provided, re-executed plan steps replay stored outcomes instead of
 * re-calling the model.
 */
export interface AgentRunMemo {
  findCompleted(idempotencyKey: string): Promise<unknown>;
  recordCompleted(
    idempotencyKey: string,
    outcome: unknown,
    meta?: { taskStepId?: string; role?: string; modelRef?: string },
  ): Promise<void>;
}

export interface WorkerDeps {
  controlPlane: ControlPlane;
  engine: WorkflowEngine;
  /** Durable Postgres engine; when set, plans execute as pinned manifests
   *  (survives worker crashes) instead of in-memory closures. */
  durableEngine?: DurableWorkflowEngine;
  /** Required when `durableEngine` is set: the versioned
   *  `plan_level_executor` handler handle whose `handler` must be registered
   *  in the engine's StepHandlerRegistry. */
  planLevelExecutor?: PlanLevelExecutorHandle;
  /** Agent-run memoization store (e.g. Postgres agent_runs). */
  agentRunMemo?: AgentRunMemo;
  /** Model ports keyed by modelRef; router picks among registered descriptors. */
  models: Record<string, ModelPort>;
  router?: ModelRouter;
  /**
   * Per-role routing hints merged over the base route request
   * (`['text','tools']`) when no `PlanStep.modelRef` pin is set — e.g.
   * `{ 'independent-reviewer': { minQualityTier: 3 } }`.
   */
  roleRouteHints?: Partial<Record<AgentRole, RouteRequest>>;
  tools?: ToolRegistry;
  agentRuntime?: AgentRuntime;
  planner?: TaskPlanner;
  /** Workspace backend; defaults to local git worktrees (dev). Use the
   *  container backend for untrusted execution (decision D3). */
  workspaceBackend?: WorkspaceBackend;
  /** Local filesystem path to the task's repository checkout. */
  repositoryPathFor?: (task: TaskSpec) => string | undefined;
  /** Independent verification service; required to reach 'verified'. */
  verification?: VerificationService;
  leases?: LeaseManager;
  workspaceTools?: boolean;
  /** Max automated repair cycles after a `needs_changes` verdict (default 2,
   *  i.e. two repairs plus the initial execution). */
  maxRepairCycles?: number;
  /** Consecutive repair cycles allowed to produce an identical candidate
   *  tree before the task fails as no-progress (default 1). */
  maxNoProgressRepairs?: number;
  /** Deterministic crash-injection hook (tests/dev only). Invoked at fixed
   *  points during task execution; implementations may throw, kill the
   *  process, or record the point. Never set in production paths. */
  crashHook?: (
    point: WorkerCrashPoint,
    detail?: Record<string, unknown>,
  ) => void;
  now?: () => Date;
}

/** Points where `WorkerDeps.crashHook` may fire during `runTask`. */
export type WorkerCrashPoint =
  | 'before_agent_run'
  | 'after_agent_run'
  | 'before_verify'
  | 'model_call'
  | 'tool_request'
  | 'tool_result'
  | 'budget_exceeded'
  | 'cancelled';

/** Repair-loop counters persisted inside transition event payloads so a
 *  resumed task restores the exact bounded-repair state (OPEN-ISSUES #1). */
interface RepairSnapshot {
  cycle: number;
  noProgressStreak: number;
  lastCandidateTreeSha?: string;
}

function repairSnapshotOf(payload: unknown): RepairSnapshot | undefined {
  const repair = (payload as { repair?: RepairSnapshot } | undefined)?.repair;
  if (
    repair &&
    typeof repair === 'object' &&
    typeof repair.cycle === 'number' &&
    typeof repair.noProgressStreak === 'number'
  ) {
    return {
      cycle: repair.cycle,
      noProgressStreak: repair.noProgressStreak,
      lastCandidateTreeSha:
        typeof repair.lastCandidateTreeSha === 'string'
          ? repair.lastCandidateTreeSha
          : undefined,
    };
  }
  return undefined;
}

/** Newest persisted repair snapshot in the task's event log, if any. */
function latestRepairState(
  events: EventEnvelope[],
): RepairSnapshot | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const repair = repairSnapshotOf(events[i].payload);
    if (repair) return repair;
  }
  return undefined;
}

export interface TaskRunResult {
  taskId: string;
  status: string;
  planId?: string;
  agentOutcomes: Array<{ stepId: string; outcome: AgentOutcome<unknown> }>;
  artifactIds: string[];
  manifestId?: string;
  verificationStatus?: string;
}

/**
 * Task execution worker (Phase 2+3 slice): lease → plan → per-step agent
 * runs inside an isolated workspace → candidate identity → independent
 * verification → verified/needs_changes/failed. Publication is Phase 4.
 */
export function createWorkflowWorker(deps: WorkerDeps) {
  const now = deps.now ?? (() => new Date());
  const router = deps.router ?? createModelRouter();
  const tools = deps.tools ?? createToolRegistry();
  const planner = deps.planner ?? createHeuristicPlanner();
  const leases = deps.leases ?? createLeaseManager(now);
  const workspaceBackend = deps.workspaceBackend ?? createGitWorktreeBackend();

  /** Resolves the ModelPort for one plan step: an explicit
   *  `PlanStep.modelRef` pin wins; otherwise the router picks among
   *  registered descriptors using the base request plus any per-role
   *  hints from `WorkerDeps.roleRouteHints`. A project policy
   *  `allowedProviders` allowlist is a hard privacy constraint: pinned
   *  models outside it are rejected and router requests are intersected
   *  with it (fail closed when nothing remains). */
  function modelForStep(
    step: PlanStep,
    allowedProviders?: string[],
  ): {
    model: ModelPort;
    modelRef: string;
  } {
    const hint = deps.roleRouteHints?.[step.role];
    const policyAllowed = allowedProviders?.map(p => p.toLowerCase());
    const providerOf = (ref: string) => (ref.split(':')[0] ?? '').toLowerCase();
    if (
      policyAllowed &&
      step.modelRef &&
      !policyAllowed.includes(providerOf(step.modelRef))
    ) {
      throw new Error(
        `model ${step.modelRef} provider is not allowed by project policy`,
      );
    }
    let effectiveAllowed: string[] | undefined;
    if (policyAllowed) {
      effectiveAllowed = hint?.allowedProviders
        ? hint.allowedProviders.filter(p =>
            policyAllowed.includes(p.toLowerCase()),
          )
        : allowedProviders;
    } else {
      effectiveAllowed = hint?.allowedProviders;
    }
    const modelRef =
      step.modelRef ??
      router.route({
        requiredCapabilities: ['text', 'tools'],
        ...(hint ?? {}),
        ...(effectiveAllowed ? { allowedProviders: effectiveAllowed } : {}),
      }).modelRef;
    const model = deps.models[modelRef];
    if (!model) throw new Error(`no ModelPort registered for ${modelRef}`);
    return { model, modelRef };
  }

  function makeRuntime(
    model: ModelPort,
    workspaceRoot: string,
    registry: ToolRegistry,
    onRuntimeEvent?: (event: AgentRuntimeEvent) => void,
  ): AgentRuntime {
    if (deps.agentRuntime) return deps.agentRuntime;
    const broker = createPolicyBroker({ workspaceRoot });
    return createAgentRuntime({
      model,
      resolveTool: id => registry.get(id),
      broker,
      buildPrompt: assignment => [
        {
          role: 'system',
          content: `You are agent "${assignment.role}" working on task ${assignment.taskId}, step ${assignment.stepId}. Complete the instructions using only the allowed capabilities. Workspace root: ${workspaceRoot}`,
        },
        { role: 'user', content: JSON.stringify(assignment.input) },
      ],
      onEvent: event => {
        // Capture model/tool call spans for the canonical task trace.
        onRuntimeEvent?.(event);
        // Forward agent-runtime lifecycle events to the crash-injection
        // hook so tests can kill the worker deterministically mid-run
        // (e.g. on the first `model_call`, before any tool executes).
        if (event.type !== 'model_result') {
          deps.crashHook?.(event.type, {
            taskId: 'assignment' in event ? event.assignment.taskId : undefined,
            stepId: 'assignment' in event ? event.assignment.stepId : undefined,
          });
        }
      },
    });
  }

  async function runTask(
    taskId: string,
    signal: AbortSignal,
  ): Promise<TaskRunResult> {
    const stored = await deps.controlPlane.getTask(taskId);
    if (!stored) throw new Error(`task ${taskId} not found`);
    const task = stored.task;
    // Task root trace context from the submitted event (deterministic legacy
    // fallback for tasks created before trace propagation).
    const rootTrace = resolveTraceRoot(stored.events, task.taskId);
    // Per-run call spans captured from the agent runtime and recorded into
    // the `agent-runs` evidence artifact for the canonical task trace.
    const callSpansByRun = new Map<string, TraceCallRecord[]>();
    const callSpanById = new Map<string, TraceCallRecord>();
    const callSpanByInvocation = new Map<string, TraceCallRecord>();
    const runSpanByAgentRun = new Map<string, string>();
    let activePlanId: string | undefined;
    const recordCallSpan = (event: AgentRuntimeEvent): void => {
      switch (event.type) {
        case 'model_call': {
          const agentRunId = event.assignment.agentRunId;
          const record: TraceCallRecord = {
            kind: 'model-call',
            spanId:
              event.spanId ??
              deriveSpanId('model-call', agentRunId, event.startedAt),
            parentSpanId: runSpanByAgentRun.get(agentRunId),
            name: `model ${event.request.modelRef}`,
            status: 'started',
            startedAt: event.startedAt,
            attributes: { modelRef: event.request.modelRef },
          };
          const bucket = callSpansByRun.get(agentRunId);
          if (bucket) bucket.push(record);
          else callSpansByRun.set(agentRunId, [record]);
          callSpanById.set(record.spanId, record);
          break;
        }
        case 'model_result': {
          const record = event.spanId
            ? callSpanById.get(event.spanId)
            : undefined;
          if (!record) break;
          record.status =
            event.finishReason === 'stop' || event.finishReason === 'tool_calls'
              ? 'ok'
              : event.finishReason;
          record.endedAt = event.endedAt;
          record.durationMs = event.durationMs;
          record.attributes = {
            ...(record.attributes ?? {}),
            finishReason: event.finishReason,
            ...(event.inputTokens !== undefined
              ? { inputTokens: event.inputTokens }
              : {}),
            ...(event.outputTokens !== undefined
              ? { outputTokens: event.outputTokens }
              : {}),
            ...(event.costMicros !== undefined
              ? { costMicros: event.costMicros }
              : {}),
          };
          break;
        }
        case 'tool_request': {
          const agentRunId = event.request.agentRunId;
          const record: TraceCallRecord = {
            kind: 'tool-call',
            spanId:
              event.spanId ??
              deriveSpanId('tool-call', event.request.invocationId),
            parentSpanId: runSpanByAgentRun.get(agentRunId),
            name: event.request.capabilityId,
            status:
              event.decision === 'allow'
                ? 'started'
                : event.decision === 'deny'
                  ? 'denied'
                  : 'approval_required',
            startedAt: event.startedAt,
            ...(event.decision === 'allow'
              ? {}
              : { endedAt: event.startedAt, durationMs: 0 }),
            attributes: {
              capabilityId: event.request.capabilityId,
              capabilityVersion: event.request.capabilityVersion,
              decision: event.decision,
              invocationId: event.request.invocationId,
            },
          };
          const bucket = callSpansByRun.get(agentRunId);
          if (bucket) bucket.push(record);
          else callSpansByRun.set(agentRunId, [record]);
          callSpanById.set(record.spanId, record);
          callSpanByInvocation.set(event.request.invocationId, record);
          break;
        }
        case 'tool_result': {
          const record = callSpanByInvocation.get(event.invocationId);
          if (!record) break;
          if (record.status === 'started') {
            record.status = event.ok ? 'ok' : 'error';
          }
          record.endedAt = event.endedAt;
          record.durationMs = event.durationMs;
          break;
        }
        default:
          break;
      }
    };
    // Project policy provider allowlist (privacy boundary): applied to model
    // routing for every step of this task. Missing policy = unrestricted.
    const projectPolicy = await deps.controlPlane
      .getProjectPolicy(task.projectId)
      .catch(() => undefined);
    const policyProviders = projectPolicy?.allowedProviders;

    // Crash-resume: a task found in an intermediate state continues from
    // that phase instead of restarting. Terminal states and
    // waiting_approval are not worker-owned — return without touching them.
    const entryStatus = task.status;
    if (
      isTerminalTaskStatus(entryStatus) ||
      entryStatus === 'waiting_approval'
    ) {
      return {
        taskId,
        status: entryStatus,
        agentOutcomes: [],
        artifactIds: [],
      };
    }
    // Forward-only phase order for resumable states. `needs_changes` is
    // handled explicitly (it must pass through `planning` again).
    const PHASE_ORDER: Partial<Record<TaskStatus, number>> = {
      submitted: 0,
      validating: 1,
      queued: 2,
      planning: 3,
      running: 4,
      verifying: 5,
    };
    let phase = PHASE_ORDER[entryStatus] ?? 0;
    const advance = async (
      to: TaskStatus,
      payload?: Record<string, unknown>,
    ) => {
      const order = PHASE_ORDER[to];
      if (order !== undefined && order <= phase) return;
      await transition(to, payload);
      if (order !== undefined) phase = order;
    };
    const result: TaskRunResult = {
      taskId,
      status: entryStatus,
      agentOutcomes: [],
      artifactIds: [],
    };

    // Restore the bounded-repair counters from the task's persisted event
    // log so a resumed task cannot exceed maxRepairCycles / maxNoProgressRepairs
    // (OPEN-ISSUES #1 residual). Fresh tasks have no repair payloads → zeros.
    const restoredRepair = latestRepairState(stored.events);
    let repairCycle = restoredRepair?.cycle ?? 0;
    let noProgressStreak = restoredRepair?.noProgressStreak ?? 0;
    let previousTreeSha = restoredRepair?.lastCandidateTreeSha;
    // Failed checks from the most recent verification — fed into repair
    // replans via PlanContext (recovered from artifacts on resume).
    let lastFailedChecks: string[] = [];
    const repairSnapshot = (): RepairSnapshot => ({
      cycle: repairCycle,
      noProgressStreak,
      lastCandidateTreeSha: previousTreeSha,
    });

    const transition = async (
      to: Parameters<ControlPlane['transition']>[1],
      payload?: Record<string, unknown>,
    ) => {
      await deps.controlPlane.transition(taskId, to, payload);
    };

    const lease = await leases.acquire(taskId);
    const heartbeat = setInterval(() => {
      // lease lost; the fencing check at result-application time will catch it
      void leases.heartbeat(lease).catch(() => undefined);
    }, 15_000);
    heartbeat.unref?.();

    let workspace: WorkspacePort | undefined;
    try {
      await leases.assertCurrent(lease);
      // `needs_changes` resumes through `planning` (the only legal exit).
      if (entryStatus === 'needs_changes') {
        await transition('planning', {
          reason: 'resumed after verification requested changes',
          repair: repairSnapshot(),
        });
        phase = PHASE_ORDER.planning!;
      }
      await advance('validating', {
        by: 'workflow-worker',
        leaseId: lease.leaseId,
      });
      await advance('queued');
      await advance('planning');

      // Materialize the isolated workspace at the pinned base SHA. On
      // resume, attach to the surviving worktree so uncommitted candidate
      // edits are preserved; a missing workspace is recreated fresh.
      const repoPath = deps.repositoryPathFor?.(task);
      if (repoPath) {
        workspace = await workspaceBackend.create({
          workspaceId: task.taskId,
          repositoryPath: repoPath,
          baseSha: task.repository.baseSha,
          reuseExisting: true,
        });
      }

      const registry = createToolRegistry();
      for (const t of tools.list()) {
        const full = tools.get(t.id);
        if (full) registry.register(full);
      }
      if (workspace && deps.workspaceTools !== false) {
        for (const t of createWorkspaceTools(workspace)) registry.register(t);
      }
      const workspaceRoot = workspace?.root ?? '.';
      // One runtime per resolved modelRef — steps may route to different
      // models (per-role hints or PlanStep.modelRef pins).
      const runtimes = new Map<string, AgentRuntime>();
      const runtimeFor = (model: ModelPort, modelRef: string): AgentRuntime => {
        let rt = runtimes.get(modelRef);
        if (!rt) {
          rt = makeRuntime(model, workspaceRoot, registry, recordCallSpan);
          runtimes.set(modelRef, rt);
        }
        return rt;
      };

      /** Overall task deadline from constraints.deadlineSeconds (if set). */
      const taskDeadlineMs = task.constraints?.deadlineSeconds
        ? new Date(task.createdAt).getTime() +
          task.constraints.deadlineSeconds * 1000
        : undefined;
      const taskDeadlineExceeded = () =>
        taskDeadlineMs !== undefined && now().getTime() > taskDeadlineMs;

      // Completed step outcomes keyed by stepId — feeds typed `upstream`
      // inputs for downstream steps and the agent-runs/review evidence
      // artifacts. Cleared on every plan execution (each repair cycle).
      const completedSteps = new Map<
        string,
        {
          step: PlanStep;
          agentRunId?: string;
          modelRef?: string;
          outcome: AgentOutcome<unknown>;
          runTrace?: {
            traceparent: string;
            startedAt: string;
            endedAt: string;
            durationMs: number;
            spans: TraceCallRecord[];
          };
        }
      >();

      /** Upstream dependency outcomes for a step's typed agent input. */
      const upstreamFor = (step: PlanStep): UpstreamStepResult[] =>
        step.dependsOn.flatMap(dep => {
          const done = completedSteps.get(dep);
          if (!done) return [];
          const out = done.outcome;
          return [
            {
              stepId: dep,
              kind: done.step.kind,
              role: done.step.role,
              status: out.status,
              output:
                out.status === 'completed' && typeof out.output === 'string'
                  ? out.output
                  : undefined,
            },
          ];
        });

      /** Runs one agent assignment for a plan step. When `memoKey` is set
       *  and an AgentRunMemo store is configured, a previously completed
       *  outcome is replayed instead of re-calling the model. */
      const runStep = async (
        step: PlanStep,
        ctx: { signal: AbortSignal; memoKey?: string },
      ): Promise<void> => {
        await leases.assertCurrent(lease);
        if (taskDeadlineExceeded()) {
          throw new Error('task deadline exceeded');
        }
        if (ctx.memoKey && deps.agentRunMemo) {
          const memoized = await deps.agentRunMemo.findCompleted(ctx.memoKey);
          if (memoized !== undefined) {
            const outcome = memoized as AgentOutcome<unknown>;
            completedSteps.set(step.stepId, { step, outcome });
            result.agentOutcomes.push({ stepId: step.stepId, outcome });
            return;
          }
        }
        // Per-step budget overrides merge over the defaults; task-level
        // deadline and cost caps still bind (a step cannot exceed them).
        const stepBudget = step.budget ?? {};
        const deadlineCandidates = [
          now().getTime() + 120_000,
          stepBudget.deadlineAt ? Date.parse(stepBudget.deadlineAt) : undefined,
          taskDeadlineMs,
        ].filter((v): v is number => v !== undefined);
        const deadline = new Date(
          Math.min(...deadlineCandidates),
        ).toISOString();
        const costCaps = [
          task.constraints?.maxCostMicros,
          stepBudget.maxCostMicros,
        ].filter((v): v is number => v !== undefined);
        const input: PlanStepAgentInput = buildStepInput(
          task,
          step,
          upstreamFor(step),
          { leaseId: lease.leaseId, fencingToken: lease.fencingToken },
        );
        const { model: stepModel, modelRef: stepModelRef } = modelForStep(
          step,
          policyProviders,
        );
        // Canonical agent-run span: child of the task root trace; the control
        // plane derives the same span id from (planId, repairCycle, stepId).
        const agentRunId = createId('agent');
        const runPlanId = activePlanId ?? 'plan';
        const runSpanId = deriveSpanId(
          'agent-run',
          runPlanId,
          repairCycle,
          step.stepId,
        );
        const runTraceparent = formatTraceparent({
          traceId: rootTrace.traceId,
          spanId: runSpanId,
          traceFlags: rootTrace.traceFlags,
        });
        runSpanByAgentRun.set(agentRunId, runSpanId);
        const assignment: RoutedAssignment<PlanStepAgentInput> = {
          taskId: task.taskId,
          taskRunId: createId('run'),
          stepId: step.stepId,
          agentRunId,
          role: step.role,
          assignmentVersion: 1,
          input,
          repository: workspace
            ? {
                repositoryId: task.repository.repositoryId,
                baseSha: task.repository.baseSha,
                treeSha: '',
                snapshotUri: workspace.root,
              }
            : undefined,
          allowedCapabilities: step.allowedCapabilities,
          budget: {
            deadlineAt: deadline,
            maxModelCalls: stepBudget.maxModelCalls ?? 10,
            maxToolCalls: stepBudget.maxToolCalls ?? 20,
            maxTokens: stepBudget.maxTokens ?? 200_000,
            maxCostMicros: costCaps.length ? Math.min(...costCaps) : undefined,
          },
          contextArtifactIds: [],
          modelRef: stepModelRef,
          traceparent: runTraceparent,
        };
        deps.crashHook?.('before_agent_run', {
          taskId: task.taskId,
          stepId: step.stepId,
        });
        const runStartedMs = now().getTime();
        const runStartedAt = new Date(runStartedMs).toISOString();
        const outcome = await runtimeFor(stepModel, stepModelRef).run(
          assignment,
          ctx.signal,
        );
        const runEndedMs = now().getTime();
        const runEndedAt = new Date(runEndedMs).toISOString();
        deps.crashHook?.('after_agent_run', {
          taskId: task.taskId,
          stepId: step.stepId,
          status: outcome.status,
        });
        if (ctx.memoKey && deps.agentRunMemo) {
          await deps.agentRunMemo.recordCompleted(ctx.memoKey, outcome, {
            role: step.role,
            modelRef: stepModelRef,
          });
        }
        completedSteps.set(step.stepId, {
          step,
          agentRunId: assignment.agentRunId,
          modelRef: stepModelRef,
          outcome,
          runTrace: {
            traceparent: runTraceparent,
            startedAt: runStartedAt,
            endedAt: runEndedAt,
            durationMs: Math.max(0, runEndedMs - runStartedMs),
            spans: callSpansByRun.get(assignment.agentRunId) ?? [],
          },
        });
        result.agentOutcomes.push({ stepId: step.stepId, outcome });
        if (outcome.status === 'cancelled') throw new Error('cancelled');
        if (outcome.status === 'failed' || outcome.status === 'blocked') {
          throw new Error(
            `step ${step.stepId} (${step.role}) ${outcome.status}: ${'reason' in outcome ? outcome.reason : outcome.code}`,
          );
        }
      };

      /** Runs one plan level's steps (unsafe serially, safe concurrently). */
      const runLevel = async (
        levelSteps: PlanStep[],
        ctx: { signal: AbortSignal; memoPrefix?: string },
      ): Promise<void> => {
        // Read-only (parallelSafe) steps may run concurrently; anything
        // else runs serially to avoid shared-workspace conflicts.
        const unsafe = levelSteps.filter(s => s.parallelSafe !== true);
        const safe = levelSteps.filter(s => s.parallelSafe === true);
        const keyFor = (s: PlanStep) =>
          ctx.memoPrefix ? `${ctx.memoPrefix}:${s.stepId}` : undefined;
        for (const s of unsafe) {
          await runStep(s, { signal: ctx.signal, memoKey: keyFor(s) });
        }
        await Promise.all(
          safe.map(s => runStep(s, { signal: ctx.signal, memoKey: keyFor(s) })),
        );
      };

      /** Durable path: pinned manifest on the Postgres engine — the run
       *  survives worker crashes and re-executes memoized steps only. */
      const executePlanDurable = async (
        plan: PlanGraph,
      ): Promise<{
        verdict: 'completed' | 'failed' | 'cancelled';
        error?: string;
      }> => {
        const durable = deps.durableEngine!;
        const executor = deps.planLevelExecutor;
        if (!executor) {
          throw new Error(
            'durableEngine requires planLevelExecutor (createPlanLevelExecutorHandler)',
          );
        }
        const manifest = buildTaskExecutionManifest(plan);
        const wfRun = await durable.start(manifest, plan, { taskId });
        executor.setExecutor(
          wfRun.runId,
          async (levelIndex, levelSteps, wctx) => {
            await runLevel(levelSteps, {
              signal: wctx.signal,
              // Stable across durable runs of the same plan so a resumed
              // task replays completed agent outcomes instead of
              // re-calling models (crash-resume, OPEN-ISSUES #1).
              memoPrefix: `${taskId}:${plan.planId}:level_${levelIndex}`,
            });
          },
        );
        const onAbort = () => {
          void durable.requestCancel(wfRun.runId).catch(() => undefined);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          const final = await durable.drive(wfRun.runId);
          if (signal.aborted || final.status === 'cancelled') {
            return { verdict: 'cancelled' };
          }
          return final.status === 'completed'
            ? { verdict: 'completed' }
            : {
                verdict: 'failed',
                error:
                  final.error?.message ??
                  `plan execution ended ${final.status}`,
              };
        } finally {
          signal.removeEventListener('abort', onAbort);
          executor.clearExecutor(wfRun.runId);
        }
      };

      /** Replays completed step outcomes from the agent-run memo store.
       *  Used on resume-at-`verifying` where this process never ran the
       *  plan, so review evidence can still be recorded for the candidate. */
      const replayPlanOutcomes = async (
        planGraph: PlanGraph,
      ): Promise<Array<{ stepId: string; outcome: AgentOutcome<unknown> }>> => {
        if (!deps.agentRunMemo) return [];
        const levels = groupPlanLevels(planGraph);
        const levelOf = new Map(
          levels.flatMap((lvl, i) => lvl.map(s => [s.stepId, i] as const)),
        );
        const out: Array<{ stepId: string; outcome: AgentOutcome<unknown> }> =
          [];
        for (const step of planGraph.steps) {
          const levelIndex = levelOf.get(step.stepId);
          if (levelIndex === undefined) continue;
          const memoized = await deps.agentRunMemo.findCompleted(
            `${taskId}:${planGraph.planId}:level_${levelIndex}:${step.stepId}`,
          );
          if (memoized !== undefined) {
            out.push({
              stepId: step.stepId,
              outcome: memoized as AgentOutcome<unknown>,
            });
          }
        }
        return out;
      };

      /** Records multi-agent execution evidence bound to the exact
       *  candidate: an `agent-runs` summary plus one `agent-review`
       *  artifact per review step with its parsed disposition. The publish
       *  gate requires approving review evidence for this tree sha. */
      const recordAgentEvidence = async (
        planGraph: PlanGraph,
        candidateTreeSha: string,
        manifestId: string,
      ): Promise<void> => {
        let outcomes = result.agentOutcomes;
        if (outcomes.length === 0) {
          outcomes = await replayPlanOutcomes(planGraph);
        }
        if (outcomes.length === 0) return;
        const stepById = new Map(planGraph.steps.map(s => [s.stepId, s]));
        const runs: AgentRunRecord[] = [];
        for (const o of outcomes) {
          const step = stepById.get(o.stepId);
          if (!step) continue;
          const done = completedSteps.get(o.stepId);
          const usage =
            o.outcome.status === 'completed' ? o.outcome.usage : undefined;
          runs.push({
            stepId: step.stepId,
            kind: step.kind,
            role: step.role,
            agentRunId: done?.agentRunId,
            modelRef: done?.modelRef,
            status: o.outcome.status,
            ...(usage ? { usage } : {}),
            ...(done?.runTrace
              ? {
                  traceparent: done.runTrace.traceparent,
                  startedAt: done.runTrace.startedAt,
                  endedAt: done.runTrace.endedAt,
                  durationMs: done.runTrace.durationMs,
                  ...(done.runTrace.spans.length > 0
                    ? { spans: done.runTrace.spans }
                    : {}),
                }
              : {}),
          });
          if (step.kind !== 'review') continue;
          const raw =
            o.outcome.status === 'completed' &&
            typeof o.outcome.output === 'string'
              ? o.outcome.output
              : '';
          const disposition = parseReviewDisposition(raw) ?? {
            verdict: 'unparseable' as const,
            summary: raw.slice(0, 2000),
          };
          const review: AgentReviewRecord = {
            stepId: step.stepId,
            role: step.role,
            agentRunId: done?.agentRunId,
            disposition,
            recordedAt: now().toISOString(),
          };
          await deps.controlPlane.recordArtifact(task.taskId, {
            kind: AGENT_REVIEW_ARTIFACT_KIND,
            content: JSON.stringify(review),
            metadata: {
              candidateTreeSha,
              manifestId,
              stepId: step.stepId,
              role: step.role,
            },
          });
        }
        const record: AgentRunsRecord = {
          planId: planGraph.planId,
          repairCycle,
          runs,
        };
        await deps.controlPlane.recordArtifact(task.taskId, {
          kind: AGENT_RUNS_ARTIFACT_KIND,
          content: JSON.stringify(record),
          metadata: { candidateTreeSha, manifestId },
        });
      };

      /** Builds the PlanContext for a repair-cycle replan: reviewer
       *  findings parsed from the just-executed plan's review steps (or
       *  memo-replayed on resume) plus the failed verification checks.
       *  On resume the failed checks are recovered from the latest stored
       *  manifest artifact. */
      const repairContext = async (
        planGraph: PlanGraph | undefined,
      ): Promise<PlanContext> => {
        const findings: string[] = [];
        if (planGraph) {
          let outcomes = result.agentOutcomes;
          if (outcomes.length === 0) {
            outcomes = await replayPlanOutcomes(planGraph);
          }
          const stepById = new Map(planGraph.steps.map(s => [s.stepId, s]));
          for (const o of outcomes) {
            const step = stepById.get(o.stepId);
            if (step?.kind !== 'review') continue;
            const text =
              o.outcome.status === 'completed' &&
              typeof o.outcome.output === 'string'
                ? o.outcome.output
                : '';
            const d = parseReviewDisposition(text);
            if (!d) continue;
            if (d.verdict === 'request_changes') {
              findings.push(
                `${step.role} requested changes: ${d.summary || 'no summary'}`,
              );
            }
            for (const f of d.findings) {
              findings.push(
                `${step.role} ${f.severity} finding${f.path ? ` (${f.path})` : ''}: ${f.message}`,
              );
            }
          }
        }
        let failedChecks = lastFailedChecks;
        if (failedChecks.length === 0) {
          const artifacts = await deps.controlPlane
            .listArtifacts(taskId)
            .catch(() => []);
          for (let i = artifacts.length - 1; i >= 0; i--) {
            const a = artifacts[i]!;
            if (a.kind !== 'verification-manifest' || !a.content) continue;
            try {
              const m = JSON.parse(a.content) as VerificationManifest;
              if (m.verification?.status === 'verified') break;
              failedChecks = (m.checks ?? [])
                .filter(c => c.status !== 'passed')
                .map(c => `${c.id}:${c.status}`);
              break;
            } catch {
              // malformed artifact — keep looking
            }
          }
        }
        return {
          repairCycle,
          reviewFindings: findings.slice(0, 20),
          failedChecks,
        };
      };

      /** Executes a plan through the workflow engine; resolves to a verdict. */
      const executePlan = async (
        plan: PlanGraph,
      ): Promise<{
        verdict: 'completed' | 'failed' | 'cancelled';
        error?: string;
      }> => {
        completedSteps.clear();
        activePlanId = plan.planId;
        if (deps.durableEngine) return executePlanDurable(plan);
        const levels = groupPlanLevels(plan);
        const def: WorkflowDefinitionImpl<PlanGraph, PlanGraph> = {
          workflowId: 'task_execution_v1',
          steps: levels.map((levelSteps, i) => ({
            stepId: `level_${i}`,
            run: async (planGraph, ctx) => {
              await runLevel(levelSteps, { signal: ctx.signal });
              return planGraph;
            },
          })),
        };
        const wfRun = await deps.engine.start(def, plan);
        let final = deps.engine.get(wfRun.runId);
        for (
          let i = 0;
          i < 600 &&
          final &&
          !['completed', 'failed', 'cancelled'].includes(final.status);
          i++
        ) {
          await new Promise(r => setTimeout(r, 50));
          final = deps.engine.get(wfRun.runId);
        }
        if (signal.aborted) {
          await deps.engine.cancel(wfRun.runId);
          return { verdict: 'cancelled' };
        }
        return final?.status === 'completed'
          ? { verdict: 'completed' }
          : {
              verdict: 'failed',
              error: final?.error?.message ?? 'plan execution failed',
            };
      };

      /** Independent verification of the current workspace candidate.
       *  `integrity_failure` is a trust violation — terminal, never repaired.
       *  `needs_changes` means the verification service found repairable
       *  issues and the bounded repair loop may address them. */
      const verifyCandidate = async (): Promise<{
        verdict: 'verified' | 'needs_changes' | 'failed' | 'integrity_failure';
        manifestId?: string;
        candidateTreeSha?: string;
        failedChecks: string[];
      }> => {
        if (!workspace || !deps.verification) {
          // No workspace/verifier: agent self-report is not verification.
          const allCompleted = result.agentOutcomes.every(
            o => o.outcome.status === 'completed',
          );
          await advance('verifying', {
            artifactIds: result.artifactIds,
            reason: 'no verification service configured',
          });
          return {
            verdict: allCompleted ? 'needs_changes' : 'failed',
            failedChecks: [],
          };
        }
        const identity = await workspace.candidateIdentity();
        const artifactId = createId(ID_PREFIXES.artifact);
        result.artifactIds = [artifactId];
        await advance('verifying', {
          artifactIds: result.artifactIds,
          candidateTreeSha: identity.treeSha,
          patchSha256: identity.patchSha256,
        });
        // Fencing: results are only applied by the current lease holder.
        await leases.assertCurrent(lease);
        deps.crashHook?.('before_verify', { taskId: task.taskId });
        const manifest = await deps.verification.verify({
          task,
          workspace,
          candidate: {
            patchSha256: identity.patchSha256,
            treeSha: identity.treeSha,
            changedPaths: identity.changedPaths,
            artifactId,
          },
        });
        result.manifestId = manifest.manifestId;
        result.verificationStatus = manifest.verification.status;
        // Persist the immutable evidence pair: the candidate patch under the
        // artifact id bound into the signed manifest, and the manifest itself.
        // Publication later resolves both from the task's artifact store.
        await deps.controlPlane.recordArtifact(task.taskId, {
          artifactId,
          kind: 'candidate-patch',
          content: identity.patch,
          sha256: identity.patchSha256,
          metadata: {
            treeSha: identity.treeSha,
            changedPaths: identity.changedPaths,
          },
        });
        await deps.controlPlane.recordArtifact(task.taskId, {
          kind: 'verification-manifest',
          content: JSON.stringify(manifest),
          metadata: {
            manifestId: manifest.manifestId,
            verificationStatus: manifest.verification.status,
          },
        });
        // Multi-agent evidence bound to this exact candidate — the publish
        // gate requires approving review artifacts for the same tree sha.
        if (plan) {
          await recordAgentEvidence(
            plan,
            identity.treeSha,
            manifest.manifestId,
          );
        }
        const integrityFailed = manifest.checks.some(
          c =>
            (c.id === 'candidate-integrity' || c.id === 'allowed-paths') &&
            c.status === 'failed',
        );
        const verdict =
          manifest.verification.status === 'verified'
            ? 'verified'
            : integrityFailed
              ? 'integrity_failure'
              : 'needs_changes';
        return {
          verdict,
          manifestId: manifest.manifestId,
          candidateTreeSha: manifest.repository.candidateTreeSha,
          failedChecks: manifest.checks
            .filter(c => c.status !== 'passed')
            .map(c => `${c.id}:${c.status}`),
        };
      };

      // Bounded repair loop (blueprint `07` §9): each cycle re-plans, re-runs
      // and re-verifies; a new candidate is produced every cycle. Repairs
      // that yield an identical candidate tree count as no-progress.
      const maxRepairs = deps.maxRepairCycles ?? 2;
      const maxNoProgress = deps.maxNoProgressRepairs ?? 1;
      // A task resumed at `verifying` already executed its plan — verify the
      // surviving candidate instead of re-running the plan. Later repair
      // cycles always execute.
      let skipExecution = entryStatus === 'verifying';
      let plan =
        (await deps.controlPlane.getPlan(taskId)) ??
        (skipExecution ? undefined : await planner.plan(task));
      result.planId = plan?.planId;

      while (true) {
        if (taskDeadlineExceeded()) {
          await transition('failed', { reason: 'task deadline exceeded' });
          result.status = 'failed';
          return result;
        }
        await advance('running', {
          planId: plan?.planId,
          repairCycle,
          noProgressStreak,
          lastCandidateTreeSha: previousTreeSha,
          repair: repairSnapshot(),
          workspaceBackend: workspace?.backend,
        });
        const exec = skipExecution
          ? { verdict: 'completed' as const }
          : await executePlan(plan!);
        skipExecution = false;
        if (exec.verdict === 'cancelled' || signal.aborted) {
          await transition('cancelled');
          result.status = 'cancelled';
          return result;
        }
        if (exec.verdict === 'failed') {
          await transition('failed', {
            reason: exec.error ?? 'plan execution failed',
          });
          result.status = 'failed';
          return result;
        }

        const { verdict, manifestId, candidateTreeSha, failedChecks } =
          await verifyCandidate();
        lastFailedChecks = failedChecks;
        const priorTreeSha = previousTreeSha;
        if (candidateTreeSha) {
          noProgressStreak =
            candidateTreeSha === priorTreeSha ? noProgressStreak + 1 : 0;
          previousTreeSha = candidateTreeSha;
        }
        if (verdict === 'verified') {
          await transition('verified', { manifestId });
          result.status = 'verified';
          return result;
        }
        // A repair follows only for `needs_changes` within both bounds.
        // Count it *before* recording the verdict so the persisted repair
        // snapshot already reflects the cycle about to run — a crash between
        // this transition and `planning` then restores the exact count.
        const willRepair =
          verdict === 'needs_changes' &&
          repairCycle < maxRepairs &&
          noProgressStreak <= maxNoProgress;
        if (willRepair) repairCycle++;
        await transition(verdict === 'integrity_failure' ? 'failed' : verdict, {
          manifestId,
          reason:
            verdict === 'integrity_failure'
              ? 'integrity_failure: trust violation detected by verifier'
              : undefined,
          repairCycle,
          candidateTreeSha,
          previousCandidateTreeSha: priorTreeSha,
          noProgressStreak,
          repair: repairSnapshot(),
        });
        result.status = verdict;
        if (
          verdict === 'failed' ||
          verdict === 'integrity_failure' ||
          !willRepair
        ) {
          if (verdict === 'needs_changes' && noProgressStreak > maxNoProgress) {
            await transition('failed', {
              reason: `no progress: ${noProgressStreak} consecutive repairs produced identical candidate ${candidateTreeSha}`,
              repairCycle,
              repair: repairSnapshot(),
            });
            result.status = 'failed';
          }
          return result;
        }
        // needs_changes → bounded repair cycle.
        await transition('planning', {
          repairCycle,
          candidateTreeSha,
          previousCandidateTreeSha: priorTreeSha,
          noProgressStreak,
          repair: repairSnapshot(),
          reason: 'verification requested changes',
        });
        phase = PHASE_ORDER.planning!;
        plan = await planner.plan(task, await repairContext(plan));
        result.planId = plan.planId;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        // Only mark the task failed while this worker still holds the
        // lease — a superseded (zombie) worker must not fail a task that a
        // new lease holder is actively driving.
        await leases.assertCurrent(lease);
        await transition('failed', { reason: message });
      } catch {
        // stale lease or best-effort status update failed
      }
      result.status = 'failed';
      return result;
    } finally {
      clearInterval(heartbeat);
      try {
        await leases.release(lease);
      } catch {
        // ignore
      }
      if (workspace) {
        await workspace.destroy().catch(() => undefined);
      }
    }
  }

  return { runTask, leases };
}

export type WorkflowWorker = ReturnType<typeof createWorkflowWorker>;
