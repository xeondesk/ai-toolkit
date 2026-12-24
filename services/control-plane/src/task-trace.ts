import {
  TASK_TRACE_SCHEMA_VERSION,
  deriveSpanId,
  isTerminalTaskStatus,
  isValidSpanId,
  parseTraceparent,
  resolveTraceRoot,
  summarizeTaskTrace,
  type EventEnvelope,
  type TaskArtifact,
  type TaskTrace,
  type TraceAttributeValue,
  type TraceCallRecord,
  type TraceSpan,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import type {
  AgentRunRecord,
  AgentRunsRecord,
  PlanGraph,
} from '@ai-toolkit/platform-agent-planner';
import type { StoredTask } from './task-store';

/**
 * Canonical task trace derivation (blueprint `10` §2, checklist Phase 6).
 *
 * The trace is computed on demand from durable records — the task event log,
 * the stored plan, `agent-runs`/`agent-review` artifacts and signed
 * verification manifests — so no new telemetry store is required and the
 * result is reproducible for audit. Tree:
 *
 *   task
 *     ├── plan (one per executed plan/repair cycle)
 *     │     └── step
 *     │           └── agent-run (usage dimensions)
 *     │                 ├── model-call
 *     │                 └── tool-call
 *     ├── verification
 *     │     └── verification-check (per manifest check)
 *     └── publication
 *
 * Span ids are deterministic (`deriveSpanId`) so the worker and the control
 * plane derive the same ids from the same coordinates. Legacy tasks without
 * recorded trace ids get a deterministic trace root derived from the task id.
 */

export const TASK_TRACE_METHODOLOGY =
  'Task traces derive from the durable task event log, stored plan, ' +
  'agent-runs evidence artifacts and signed verification manifests. ' +
  'Durations come from recorded span timestamps (task + agent runs) or ' +
  'summed check durations (verification); verification start is computed ' +
  'as verifiedAt minus summed check durations when available. Usage ' +
  'dimensions come from agent-runs evidence and are counted once per ' +
  'agent run (child model/tool call spans do not repeat totals).';

export interface ComputeTaskTraceInput {
  projectId: string;
  stored: StoredTask;
  plan?: PlanGraph;
  artifacts: TaskArtifact[];
  now: Date;
}

type SpanDraft = Omit<TraceSpan, 'children'> & { children?: TraceSpan[] };

function parseMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function isoOf(ms: number | undefined): string | undefined {
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

function durationMs(startedAt?: string, endedAt?: string): number | undefined {
  const start = parseMs(startedAt);
  const end = parseMs(endedAt);
  if (start === undefined || end === undefined || end < start) return undefined;
  return end - start;
}

function attributes(
  raw: Record<string, TraceAttributeValue | undefined>,
): Record<string, TraceAttributeValue> {
  const out: Record<string, TraceAttributeValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function sortSpans(spans: TraceSpan[]): TraceSpan[] {
  return spans.sort((a, b) => {
    const at =
      parseMs(a.startedAt) ?? parseMs(a.endedAt) ?? Number.MAX_SAFE_INTEGER;
    const bt =
      parseMs(b.startedAt) ?? parseMs(b.endedAt) ?? Number.MAX_SAFE_INTEGER;
    return at === bt ? a.name.localeCompare(b.name) : at - bt;
  });
}

function parseAgentRuns(
  artifact: TaskArtifact,
): { record: AgentRunsRecord; candidateTreeSha?: string } | undefined {
  if (!artifact.content) return undefined;
  try {
    const parsed = JSON.parse(artifact.content) as Partial<AgentRunsRecord>;
    if (
      !parsed ||
      typeof parsed.planId !== 'string' ||
      !Array.isArray(parsed.runs)
    ) {
      return undefined;
    }
    return {
      record: {
        planId: parsed.planId,
        repairCycle:
          typeof parsed.repairCycle === 'number'
            ? parsed.repairCycle
            : undefined,
        runs: parsed.runs.filter(
          (run): run is AgentRunRecord =>
            !!run && typeof run.stepId === 'string',
        ),
      },
      candidateTreeSha:
        typeof artifact.metadata?.candidateTreeSha === 'string'
          ? artifact.metadata.candidateTreeSha
          : undefined,
    };
  } catch {
    return undefined;
  }
}

function parseManifest(
  artifact: TaskArtifact,
): VerificationManifest | undefined {
  if (!artifact.content) return undefined;
  try {
    const parsed = JSON.parse(artifact.content) as VerificationManifest;
    if (
      !parsed ||
      typeof parsed.manifestId !== 'string' ||
      !parsed.verification ||
      typeof parsed.verification.status !== 'string' ||
      !Array.isArray(parsed.checks)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function canonicalCallSpan(
  traceId: string,
  runSpanId: string,
  call: TraceCallRecord,
  index: number,
  planId: string,
  stepId: string,
): TraceSpan {
  const spanId = isValidSpanId(call.spanId)
    ? call.spanId
    : deriveSpanId('call', planId, stepId, index, call.name);
  return {
    traceId,
    spanId,
    parentSpanId: runSpanId,
    kind: call.kind,
    name: call.name,
    status: call.status,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    durationMs: call.durationMs ?? durationMs(call.startedAt, call.endedAt),
    attributes: { ...(call.attributes ?? {}) },
    children: [],
  };
}

function planSpanFromRuns(input: {
  traceId: string;
  rootSpanId: string;
  planId: string;
  repairCycle: number;
  candidateTreeSha?: string;
  runs: AgentRunRecord[];
  plan?: PlanGraph;
  plannedAt?: string;
}): TraceSpan {
  const { traceId, rootSpanId, planId, repairCycle, runs } = input;
  const planSpanId = deriveSpanId('plan', planId, repairCycle);
  const stepById = new Map(
    (input.plan?.planId === planId ? input.plan.steps : []).map(step => [
      step.stepId,
      step,
    ]),
  );
  const runsByStep = new Map<string, AgentRunRecord[]>();
  for (const run of runs) {
    const bucket = runsByStep.get(run.stepId);
    if (bucket) bucket.push(run);
    else runsByStep.set(run.stepId, [run]);
  }
  const stepSpans: TraceSpan[] = [];
  for (const [stepId, stepRuns] of runsByStep) {
    const stepSpanId = deriveSpanId('step', planId, repairCycle, stepId);
    const planStep = stepById.get(stepId);
    const runSpans = stepRuns.map(run => {
      const recorded = parseTraceparent(run.traceparent);
      const derivedRunSpanId = deriveSpanId(
        'agent-run',
        planId,
        repairCycle,
        stepId,
      );
      const runSpanId =
        recorded && recorded.traceId === traceId
          ? recorded.spanId
          : derivedRunSpanId;
      const startedAt = run.startedAt;
      const endedAt = run.endedAt;
      const callSpans = sortSpans(
        (run.spans ?? []).map((call, index) =>
          canonicalCallSpan(traceId, runSpanId, call, index, planId, stepId),
        ),
      );
      const span: TraceSpan = {
        traceId,
        spanId: runSpanId,
        parentSpanId: stepSpanId,
        kind: 'agent-run',
        name: `${run.role} (${run.kind})`,
        status: run.status,
        startedAt,
        endedAt,
        durationMs: run.durationMs ?? durationMs(startedAt, endedAt),
        attributes: attributes({
          planId,
          repairCycle,
          stepId,
          role: run.role,
          stepKind: run.kind,
          modelRef: run.modelRef,
          agentRunId: run.agentRunId,
          candidateTreeSha: input.candidateTreeSha,
          traceparent: run.traceparent,
        }),
        ...(run.usage ? { usage: { ...run.usage } } : {}),
        children: callSpans,
      };
      return span;
    });
    const startedTimes = runSpans
      .map(s => parseMs(s.startedAt))
      .filter((v): v is number => v !== undefined);
    const endedTimes = runSpans
      .map(s => parseMs(s.endedAt))
      .filter((v): v is number => v !== undefined);
    const startedAt =
      startedTimes.length > 0 ? isoOf(Math.min(...startedTimes)) : undefined;
    const endedAt =
      endedTimes.length > 0 ? isoOf(Math.max(...endedTimes)) : undefined;
    const failing = stepRuns.find(run => run.status !== 'completed');
    stepSpans.push({
      traceId,
      spanId: stepSpanId,
      parentSpanId: planSpanId,
      kind: 'step',
      name: `${stepId}${planStep ? ` (${planStep.role})` : ''}`,
      status: failing?.status ?? 'completed',
      startedAt,
      endedAt,
      durationMs: durationMs(startedAt, endedAt),
      attributes: attributes({
        planId,
        repairCycle,
        stepId,
        role: planStep?.role ?? stepRuns[0]?.role,
        stepKind: planStep?.kind ?? stepRuns[0]?.kind,
        parallelSafe: planStep?.parallelSafe,
        dependencyCount: planStep?.dependsOn.length,
      }),
      children: sortSpans(runSpans),
    });
  }
  const sortedSteps = sortSpans(stepSpans);
  const startTimes = sortedSteps
    .map(s => parseMs(s.startedAt))
    .filter((v): v is number => v !== undefined);
  const endTimes = sortedSteps
    .map(s => parseMs(s.endedAt))
    .filter((v): v is number => v !== undefined);
  const startedAt =
    startTimes.length > 0 ? isoOf(Math.min(...startTimes)) : input.plannedAt;
  const endedAt =
    endTimes.length > 0 ? isoOf(Math.max(...endTimes)) : undefined;
  const failed = runs.some(run => ['failed', 'blocked'].includes(run.status));
  const cancelled = runs.some(run => run.status === 'cancelled');
  return {
    traceId,
    spanId: planSpanId,
    parentSpanId: rootSpanId,
    kind: 'plan',
    name:
      repairCycle > 0
        ? `plan ${planId} (repair ${repairCycle})`
        : `plan ${planId}`,
    status: failed ? 'failed' : cancelled ? 'cancelled' : 'completed',
    startedAt,
    endedAt,
    durationMs: durationMs(startedAt, endedAt),
    attributes: attributes({
      planId,
      repairCycle,
      candidateTreeSha: input.candidateTreeSha,
      stepCount: sortedSteps.length,
      runCount: runs.length,
    }),
    children: sortedSteps,
  };
}

function verificationSpan(
  traceId: string,
  rootSpanId: string,
  artifact: TaskArtifact,
  manifest: VerificationManifest,
): TraceSpan {
  const spanId = deriveSpanId('verification', manifest.manifestId);
  const endedAt = manifest.verification.verifiedAt ?? artifact.createdAt;
  const endedMs = parseMs(endedAt);
  const checkDurationTotal = manifest.checks.reduce(
    (sum, check) =>
      sum +
      (typeof check.durationMs === 'number' && check.durationMs >= 0
        ? check.durationMs
        : 0),
    0,
  );
  const startedAt =
    endedMs !== undefined && checkDurationTotal > 0
      ? isoOf(endedMs - checkDurationTotal)
      : undefined;
  let cursor =
    endedMs !== undefined && checkDurationTotal > 0
      ? endedMs - checkDurationTotal
      : endedMs;
  const checkSpans: TraceSpan[] = manifest.checks.map((check, index) => {
    const checkDuration =
      typeof check.durationMs === 'number' && check.durationMs >= 0
        ? check.durationMs
        : undefined;
    const checkStart = cursor;
    const checkEnd =
      checkStart !== undefined && checkDuration !== undefined
        ? checkStart + checkDuration
        : checkStart;
    if (cursor !== undefined && checkDuration !== undefined) {
      cursor = cursor + checkDuration;
    }
    return {
      traceId,
      spanId: deriveSpanId(
        'verification-check',
        manifest.manifestId,
        check.id,
        index,
      ),
      parentSpanId: spanId,
      kind: 'verification-check',
      name: check.id,
      status: check.status,
      startedAt: isoOf(checkStart),
      endedAt: isoOf(checkEnd),
      durationMs: checkDuration,
      attributes: attributes({
        tool: check.tool,
        toolVersion: check.toolVersion,
        exitCode: check.exitCode,
        artifactId: check.artifactId,
      }),
      children: [],
    };
  });
  return {
    traceId,
    spanId,
    parentSpanId: rootSpanId,
    kind: 'verification',
    name: `verify candidate ${shortSha(manifest.repository?.candidateTreeSha)}`,
    status: manifest.verification.status,
    startedAt,
    endedAt,
    durationMs: durationMs(startedAt, endedAt),
    attributes: attributes({
      manifestId: manifest.manifestId,
      artifactId: artifact.artifactId,
      candidateTreeSha: manifest.repository?.candidateTreeSha,
      baseSha: manifest.repository?.baseSha,
      policyVersion: manifest.verification.policyVersion,
      verifierIdentity: manifest.verification.verifierIdentity,
      changedPaths: manifest.candidate?.changedPaths?.length,
      checkCount: manifest.checks.length,
    }),
    children: sortSpans(checkSpans),
  };
}

function publicationSpan(
  traceId: string,
  rootSpanId: string,
  event: EventEnvelope,
): TraceSpan {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const created = event.eventType === 'draft_pr.created';
  const pr =
    typeof payload.pr === 'object' && payload.pr !== null
      ? (payload.pr as Record<string, unknown>)
      : {};
  return {
    traceId,
    spanId: deriveSpanId('publication', event.eventId),
    parentSpanId: rootSpanId,
    kind: 'publication',
    name: created
      ? `publish draft PR${typeof pr.headBranch === 'string' ? ` (${pr.headBranch})` : ''}`
      : 'publication rejected',
    status: created ? 'created' : 'rejected',
    startedAt: undefined,
    endedAt: event.occurredAt,
    attributes: attributes({
      eventId: event.eventId,
      manifestId:
        typeof payload.manifestId === 'string' ? payload.manifestId : undefined,
      prId: typeof pr.prId === 'string' ? pr.prId : undefined,
      headBranch: typeof pr.headBranch === 'string' ? pr.headBranch : undefined,
      baseBranch: typeof pr.baseBranch === 'string' ? pr.baseBranch : undefined,
      draft: typeof pr.draft === 'boolean' ? pr.draft : undefined,
      reason: typeof payload.reason === 'string' ? payload.reason : undefined,
    }),
    children: [],
  };
}

function shortSha(value: string | undefined): string {
  if (!value) return 'unknown';
  return value.length > 12 ? value.slice(0, 12) : value;
}

export function computeTaskTrace(
  input: ComputeTaskTraceInput,
): TaskTrace | undefined {
  const { projectId, stored, plan, artifacts, now } = input;
  const task = stored.task;
  // Tenant isolation: a task from another project is indistinguishable from
  // a missing task.
  if (task.projectId !== projectId) return undefined;

  const events = stored.events;
  const rootCtx = resolveTraceRoot(events, task.taskId);
  const traceId = rootCtx.traceId;
  const rootSpanId = rootCtx.spanId;
  const submitted = events.find(event => event.eventType === 'task.submitted');
  const lastEvent = events[events.length - 1];
  const startedAt = submitted?.occurredAt ?? task.createdAt;
  const endedAt = isTerminalTaskStatus(task.status)
    ? (lastEvent?.occurredAt ?? task.updatedAt)
    : undefined;
  const plannedEvent = events.find(event => event.eventType === 'task.planned');

  // Plans + agent runs from durable evidence.
  const runGroups = new Map<
    string,
    {
      planId: string;
      repairCycle: number;
      candidateTreeSha?: string;
      runs: AgentRunRecord[];
    }
  >();
  for (const artifact of artifacts) {
    if (artifact.kind !== 'agent-runs') continue;
    const parsed = parseAgentRuns(artifact);
    if (!parsed) continue;
    const repairCycle = parsed.record.repairCycle ?? 0;
    const key = `${parsed.record.planId}|${repairCycle}`;
    const existing = runGroups.get(key);
    if (existing) {
      existing.runs.push(...parsed.record.runs);
      existing.candidateTreeSha =
        parsed.candidateTreeSha ?? existing.candidateTreeSha;
    } else {
      runGroups.set(key, {
        planId: parsed.record.planId,
        repairCycle,
        candidateTreeSha: parsed.candidateTreeSha,
        runs: [...parsed.record.runs],
      });
    }
  }

  const planSpans: TraceSpan[] = [];
  for (const group of runGroups.values()) {
    planSpans.push(
      planSpanFromRuns({
        traceId,
        rootSpanId,
        planId: group.planId,
        repairCycle: group.repairCycle,
        candidateTreeSha: group.candidateTreeSha,
        runs: group.runs,
        plan,
        plannedAt: plannedEvent?.occurredAt,
      }),
    );
  }
  if (planSpans.length === 0 && plan) {
    // Planned but not executed yet — keep the planning span visible.
    const planSpanId = deriveSpanId('plan', plan.planId, 0);
    planSpans.push({
      traceId,
      spanId: planSpanId,
      parentSpanId: rootSpanId,
      kind: 'plan',
      name: `plan ${plan.planId}`,
      status: 'planned',
      startedAt: plannedEvent?.occurredAt,
      endedAt: plannedEvent?.occurredAt,
      durationMs: 0,
      attributes: attributes({
        planId: plan.planId,
        repairCycle: 0,
        stepCount: plan.steps.length,
        runCount: 0,
      }),
      children: [],
    });
  }

  const verificationSpans: TraceSpan[] = [];
  for (const artifact of artifacts) {
    if (artifact.kind !== 'verification-manifest') continue;
    const manifest = parseManifest(artifact);
    if (!manifest) continue;
    verificationSpans.push(
      verificationSpan(traceId, rootSpanId, artifact, manifest),
    );
  }

  const publicationSpans = events
    .filter(
      event =>
        event.eventType === 'draft_pr.created' ||
        event.eventType === 'publication.rejected',
    )
    .map(event => publicationSpan(traceId, rootSpanId, event));

  const root: TraceSpan = {
    traceId,
    spanId: rootSpanId,
    kind: 'task',
    name: `task ${task.taskId}`,
    status: task.status,
    startedAt,
    endedAt,
    durationMs: durationMs(startedAt, endedAt),
    attributes: attributes({
      taskId: task.taskId,
      projectId: task.projectId,
      objectiveLength: task.objective.length,
      repositoryId: task.repository.repositoryId,
      baseSha: task.repository.baseSha,
      targetBranch: task.repository.targetBranch,
      version: task.version,
      eventCount: events.length,
      artifactCount: artifacts.length,
    }),
    children: [
      ...sortSpans(planSpans),
      ...sortSpans(verificationSpans),
      ...sortSpans(publicationSpans),
    ],
  };

  return {
    schemaVersion: TASK_TRACE_SCHEMA_VERSION,
    traceId,
    taskId: task.taskId,
    projectId: task.projectId,
    generatedAt: now.toISOString(),
    root,
    summary: summarizeTaskTrace(root),
  };
}
