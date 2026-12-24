import {
  isTerminalTaskStatus,
  type AgentUsage,
  type EventEnvelope,
  type TaskArtifact,
  type TaskStatus,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import type {
  AgentRunRecord,
  AgentRunsRecord,
} from '@ai-toolkit/platform-agent-planner';
import type { StoredTask } from './task-store';
import type {
  ProjectPolicy,
  ProjectQuotaPolicy,
  QuotaWindow,
} from './project-policies';

/**
 * Phase 6 usage reporting — tenant-scoped compute/model/storage usage derived
 * from the durable task event log + evidence artifacts. No new usage table is
 * needed: counts are reproducible from the same records audited via
 * `/v1/audit` and the artifact store.
 */
export const USAGE_METHODOLOGY =
  'Usage derives from durable task events and artifacts for tasks created ' +
  'inside the reporting window. Compute time is event wall-clock (first→last ' +
  'event for terminal tasks, first event→report time for active tasks; ' +
  'includes queue/idle time). Model calls, tool calls, tokens and cost come ' +
  'from agent-runs evidence artifacts; runs recorded before usage evidence ' +
  'existed count as runs only. Verification checks sum across stored ' +
  'verification manifests. Quota comparisons are at-or-over limit ' +
  '(used >= limit); day/month quota windows are rolling 24h/30d unless an ' +
  'explicit since is supplied.';

export interface UsageBucket {
  agentRuns: number;
  runsWithUsage: number;
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costMicros: number;
}

export interface TaskUsageRow {
  taskId: string;
  status: TaskStatus;
  createdAt: string;
  active: boolean;
  durationMs?: number;
  agentRuns: number;
  runsWithUsage: number;
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  verificationRuns: number;
  verificationPasses: number;
  checks: Record<string, number>;
  artifacts: number;
  artifactBytes: number;
  draftPrCreated: boolean;
}

export interface QuotaEvaluation {
  window: QuotaWindow;
  since?: string;
  limits: {
    maxTasks?: number;
    maxComputeMinutes?: number;
    maxTokens?: number;
    maxModelSpendMicros?: number;
  };
  used: {
    tasks: number;
    computeMinutes: number;
    computeMs: number;
    totalTokens: number;
    modelSpendMicros: number;
  };
  /** Limit names that are exhausted (used >= limit). */
  exceeded: string[];
}

export interface ProjectUsageReport {
  projectId: string;
  generatedAt: string;
  window: { since?: string; until: string };
  methodology: string;
  tasks: {
    total: number;
    active: number;
    terminal: number;
    byStatus: Record<string, number>;
  };
  compute: {
    totalMs: number;
    totalMinutes: number;
    terminalMs: number;
    activeMs: number;
    avgTerminalMs?: number;
  };
  models: UsageBucket & {
    byModel: Record<string, UsageBucket>;
    byRole: Record<string, UsageBucket>;
  };
  verification: {
    runs: number;
    passes: number;
    passRate?: number;
    checks: {
      total: number;
      passed: number;
      failed: number;
      skipped: number;
      error: number;
    };
  };
  publication: { draftPrsCreated: number; rejected: number };
  artifacts: {
    count: number;
    inlineBytes: number;
    byKind: Record<string, { count: number; bytes: number }>;
  };
  events: { total: number; byType: Record<string, number> };
  quota?: QuotaEvaluation;
  perTask: TaskUsageRow[];
}

export interface UsageWindowOptions {
  since?: string;
  until?: string;
}

export interface ResolvedUsageWindow {
  since?: string;
  until: string;
  quotaWindow: QuotaWindow;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MS = 30 * DAY_MS;

/** Resolves the reporting window from explicit bounds + policy quota window. */
export function resolveUsageWindow(
  policy: ProjectPolicy | undefined,
  options: UsageWindowOptions,
  now: Date,
): ResolvedUsageWindow {
  const quotaWindow: QuotaWindow = policy?.quota?.window ?? 'month';
  const untilMs = options.until ? Date.parse(options.until) : now.getTime();
  if (Number.isNaN(untilMs)) {
    throw new Error('until must be an ISO timestamp');
  }
  const until = new Date(untilMs).toISOString();
  if (options.since) {
    const sinceMs = Date.parse(options.since);
    if (Number.isNaN(sinceMs)) {
      throw new Error('since must be an ISO timestamp');
    }
    return { since: new Date(sinceMs).toISOString(), until, quotaWindow };
  }
  if (quotaWindow === 'day') {
    return {
      since: new Date(untilMs - DAY_MS).toISOString(),
      until,
      quotaWindow,
    };
  }
  if (quotaWindow === 'month') {
    return {
      since: new Date(untilMs - MONTH_MS).toISOString(),
      until,
      quotaWindow,
    };
  }
  return { until, quotaWindow };
}

function emptyBucket(): UsageBucket {
  return {
    agentRuns: 0,
    runsWithUsage: 0,
    modelCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costMicros: 0,
  };
}

function addUsage(bucket: UsageBucket, usage: AgentUsage): void {
  bucket.runsWithUsage += 1;
  bucket.modelCalls += usage.modelCalls;
  bucket.toolCalls += usage.toolCalls;
  bucket.inputTokens += usage.inputTokens;
  bucket.outputTokens += usage.outputTokens;
  bucket.totalTokens += usage.inputTokens + usage.outputTokens;
  bucket.costMicros += usage.costMicros;
}

function eventTime(e: EventEnvelope): number {
  const t = Date.parse(e.occurredAt);
  return Number.isNaN(t) ? 0 : t;
}

function roundMinutes(ms: number): number {
  return Math.round((ms / 60_000) * 1000) / 1000;
}

export function evaluateQuota(
  quota: ProjectQuotaPolicy,
  usage: {
    tasks: number;
    computeMs: number;
    totalTokens: number;
    modelSpendMicros: number;
  },
  since?: string,
): QuotaEvaluation {
  const exceeded: string[] = [];
  if (quota.maxTasks !== undefined && usage.tasks >= quota.maxTasks) {
    exceeded.push('maxTasks');
  }
  if (
    quota.maxComputeMinutes !== undefined &&
    usage.computeMs >= quota.maxComputeMinutes * 60_000
  ) {
    exceeded.push('maxComputeMinutes');
  }
  if (quota.maxTokens !== undefined && usage.totalTokens >= quota.maxTokens) {
    exceeded.push('maxTokens');
  }
  if (
    quota.maxModelSpendMicros !== undefined &&
    usage.modelSpendMicros >= quota.maxModelSpendMicros
  ) {
    exceeded.push('maxModelSpendMicros');
  }
  return {
    window: quota.window ?? 'month',
    since: (quota.window ?? 'month') === 'total' ? undefined : since,
    limits: {
      maxTasks: quota.maxTasks,
      maxComputeMinutes: quota.maxComputeMinutes,
      maxTokens: quota.maxTokens,
      maxModelSpendMicros: quota.maxModelSpendMicros,
    },
    used: {
      tasks: usage.tasks,
      computeMinutes: roundMinutes(usage.computeMs),
      computeMs: usage.computeMs,
      totalTokens: usage.totalTokens,
      modelSpendMicros: usage.modelSpendMicros,
    },
    exceeded,
  };
}

function parseAgentRuns(content: string | undefined): AgentRunRecord[] {
  if (!content) return [];
  try {
    const parsed = JSON.parse(content) as Partial<AgentRunsRecord>;
    return Array.isArray(parsed.runs) ? parsed.runs : [];
  } catch {
    return [];
  }
}

function countChecks(
  content: string | undefined,
  totals: ProjectUsageReport['verification']['checks'],
): void {
  if (!content) return;
  try {
    const manifest = JSON.parse(content) as Partial<VerificationManifest>;
    if (!Array.isArray(manifest.checks)) return;
    for (const check of manifest.checks) {
      if (!check || typeof check.status !== 'string') continue;
      if (
        check.status === 'passed' ||
        check.status === 'failed' ||
        check.status === 'skipped' ||
        check.status === 'error'
      ) {
        totals[check.status] += 1;
        totals.total += 1;
      }
    }
  } catch {
    // Malformed manifest evidence contributes nothing rather than failing the report.
  }
}

export interface ComputeProjectUsageInput {
  projectId: string;
  tasks: StoredTask[];
  artifactsByTask: ReadonlyMap<string, TaskArtifact[]>;
  now: Date;
  window: ResolvedUsageWindow;
  policy?: ProjectPolicy;
}

export function computeProjectUsage(
  input: ComputeProjectUsageInput,
): ProjectUsageReport {
  const { projectId, tasks, artifactsByTask, window, policy } = input;
  const generatedAt = input.now.toISOString();
  const untilMs = Date.parse(window.until);
  const sinceMs = window.since ? Date.parse(window.since) : undefined;

  const models = {
    ...emptyBucket(),
    byModel: {} as Record<string, UsageBucket>,
    byRole: {} as Record<string, UsageBucket>,
  };
  const verification = {
    runs: 0,
    passes: 0,
    checks: { total: 0, passed: 0, failed: 0, skipped: 0, error: 0 },
  };
  const publication = { draftPrsCreated: 0, rejected: 0 };
  const artifacts = {
    count: 0,
    inlineBytes: 0,
    byKind: {} as Record<string, { count: number; bytes: number }>,
  };
  const events = { total: 0, byType: {} as Record<string, number> };
  const byStatus: Record<string, number> = {};
  const perTask: TaskUsageRow[] = [];
  let activeTasks = 0;
  let terminalTasks = 0;
  let terminalMs = 0;
  let activeMs = 0;
  let terminalWithDuration = 0;

  const bumpModel = (
    table: Record<string, UsageBucket>,
    key: string,
  ): UsageBucket => {
    let bucket = table[key];
    if (!bucket) {
      bucket = emptyBucket();
      table[key] = bucket;
    }
    return bucket;
  };

  for (const stored of tasks) {
    const task = stored.task;
    const createdAtMs = Date.parse(task.createdAt);
    if (!Number.isNaN(createdAtMs)) {
      if (createdAtMs > untilMs) continue;
      if (sinceMs !== undefined && createdAtMs < sinceMs) continue;
    }

    const taskArtifacts = artifactsByTask.get(task.taskId) ?? [];
    const row: TaskUsageRow = {
      taskId: task.taskId,
      status: task.status,
      createdAt: task.createdAt,
      active: !isTerminalTaskStatus(task.status),
      agentRuns: 0,
      runsWithUsage: 0,
      modelCalls: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      verificationRuns: 0,
      verificationPasses: 0,
      checks: { total: 0, passed: 0, failed: 0, skipped: 0, error: 0 },
      artifacts: taskArtifacts.length,
      artifactBytes: 0,
      draftPrCreated: false,
    };

    // Wall-clock task time from the domain-event log.
    const sortedEvents = [...stored.events].sort(
      (a, b) => eventTime(a) - eventTime(b),
    );
    const first = sortedEvents[0];
    const last = sortedEvents[sortedEvents.length - 1];
    if (row.active) {
      activeTasks += 1;
      if (first) {
        const elapsed = Math.max(0, untilMs - eventTime(first));
        row.durationMs = elapsed;
        activeMs += elapsed;
      }
    } else {
      terminalTasks += 1;
      if (first && last && last !== first) {
        const elapsed = Math.max(0, eventTime(last) - eventTime(first));
        row.durationMs = elapsed;
        terminalMs += elapsed;
        terminalWithDuration += 1;
      }
    }

    for (const e of sortedEvents) {
      events.total += 1;
      events.byType[e.eventType] = (events.byType[e.eventType] ?? 0) + 1;
      if (e.eventType === 'verification.completed') {
        row.verificationRuns += 1;
        verification.runs += 1;
        const status = (
          e.payload as { verificationStatus?: unknown } | undefined
        )?.verificationStatus;
        if (status === 'verified') {
          row.verificationPasses += 1;
          verification.passes += 1;
        }
      }
      if (e.eventType === 'draft_pr.created') {
        row.draftPrCreated = true;
        publication.draftPrsCreated += 1;
      }
      if (e.eventType === 'publication.rejected') {
        publication.rejected += 1;
      }
    }

    for (const artifact of taskArtifacts) {
      const content = artifact.content ?? '';
      const bytes = content ? Buffer.byteLength(content, 'utf8') : 0;
      artifacts.count += 1;
      artifacts.inlineBytes += bytes;
      row.artifactBytes += bytes;
      const kindBucket = (artifacts.byKind[artifact.kind] ??= {
        count: 0,
        bytes: 0,
      });
      kindBucket.count += 1;
      kindBucket.bytes += bytes;

      if (artifact.kind === 'agent-runs') {
        for (const run of parseAgentRuns(artifact.content)) {
          row.agentRuns += 1;
          models.agentRuns += 1;
          const modelBucket = bumpModel(
            models.byModel,
            run.modelRef ?? 'unknown',
          );
          const roleBucket = bumpModel(models.byRole, run.role ?? 'unknown');
          modelBucket.agentRuns += 1;
          roleBucket.agentRuns += 1;
          if (run.usage) {
            row.runsWithUsage += 1;
            row.modelCalls += run.usage.modelCalls;
            row.toolCalls += run.usage.toolCalls;
            row.inputTokens += run.usage.inputTokens;
            row.outputTokens += run.usage.outputTokens;
            row.costMicros += run.usage.costMicros;
            addUsage(models, run.usage);
            addUsage(modelBucket, run.usage);
            addUsage(roleBucket, run.usage);
          }
        }
      }
      if (artifact.kind === 'verification-manifest') {
        const before = { ...verification.checks };
        countChecks(artifact.content, verification.checks);
        for (const key of [
          'total',
          'passed',
          'failed',
          'skipped',
          'error',
        ] as const) {
          row.checks[key] += verification.checks[key] - before[key];
        }
      }
    }

    byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
    perTask.push(row);
  }

  const compute = {
    totalMs: terminalMs + activeMs,
    totalMinutes: roundMinutes(terminalMs + activeMs),
    terminalMs,
    activeMs,
    avgTerminalMs: terminalWithDuration
      ? Math.round(terminalMs / terminalWithDuration)
      : undefined,
  };

  const report: ProjectUsageReport = {
    projectId,
    generatedAt,
    window: { since: window.since, until: window.until },
    methodology: USAGE_METHODOLOGY,
    tasks: {
      total: perTask.length,
      active: activeTasks,
      terminal: terminalTasks,
      byStatus,
    },
    compute,
    models,
    verification: {
      runs: verification.runs,
      passes: verification.passes,
      passRate:
        verification.runs > 0
          ? Math.round((verification.passes / verification.runs) * 1000) / 1000
          : undefined,
      checks: verification.checks,
    },
    publication,
    artifacts,
    events,
    perTask,
  };

  if (policy?.quota) {
    report.quota = evaluateQuota(
      policy.quota,
      {
        tasks: report.tasks.total,
        computeMs: compute.totalMs,
        totalTokens: report.models.totalTokens,
        modelSpendMicros: report.models.costMicros,
      },
      window.since,
    );
  }
  return report;
}
