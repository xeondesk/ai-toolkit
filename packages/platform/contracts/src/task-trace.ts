import type { AgentUsage } from './agent-contract';

export const TASK_TRACE_SCHEMA_VERSION = '1.0' as const;

/**
 * Canonical Run model for one task (blueprint `10` §2): a task trace tree of
 * `task → plan → step → agent-run → model-call/tool-call` plus `verification`
 * (with `verification-check` children) and `publication` spans. Every span
 * carries trace identity (W3C span id), timing, status and dimensions
 * (usage/tokens/cost). Derived from durable events and evidence artifacts, so
 * the trace is reproducible without a new telemetry store.
 */
export type TraceSpanKind =
  | 'task'
  | 'plan'
  | 'step'
  | 'agent-run'
  | 'model-call'
  | 'tool-call'
  | 'verification'
  | 'verification-check'
  | 'publication';

export type TraceAttributeValue = string | number | boolean;

/**
 * One agent call captured during a run (model call or policy-checked tool
 * invocation). Recorded in `agent-runs` evidence and lifted into the trace.
 */
export interface TraceCallRecord {
  kind: 'model-call' | 'tool-call';
  spanId: string;
  parentSpanId?: string;
  name: string;
  status: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  attributes?: Record<string, TraceAttributeValue>;
}

export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: TraceSpanKind;
  name: string;
  status: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  attributes: Record<string, TraceAttributeValue>;
  /**
   * Usage dimension (model/tool call counts, tokens, cost). Only aggregate
   * `agent-run` spans carry totals so `summarizeTaskTrace` never double-counts
   * child model/tool call spans.
   */
  usage?: AgentUsage;
  children: TraceSpan[];
}

export interface TaskTraceSummary {
  spanCount: number;
  kinds: Record<string, number>;
  durationMs?: number;
  usage: AgentUsage;
  verificationStatus?: string;
  publicationStatus?: string;
}

export interface TaskTrace {
  schemaVersion: string;
  traceId: string;
  taskId: string;
  projectId: string;
  generatedAt: string;
  root: TraceSpan;
  summary: TaskTraceSummary;
}

export function emptyTraceUsage(): AgentUsage {
  return {
    modelCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
  };
}

export function addTraceUsage(target: AgentUsage, extra: AgentUsage): void {
  target.modelCalls += extra.modelCalls;
  target.toolCalls += extra.toolCalls;
  target.inputTokens += extra.inputTokens;
  target.outputTokens += extra.outputTokens;
  target.costMicros += extra.costMicros;
}

/**
 * Aggregates a span tree: span counts by kind, total duration (task span),
 * summed usage dimensions, and the latest verification/publication statuses.
 */
export function summarizeTaskTrace(root: TraceSpan): TaskTraceSummary {
  const kinds: Record<string, number> = {};
  const usage = emptyTraceUsage();
  let spanCount = 0;
  let verificationStatus: string | undefined;
  let publicationStatus: string | undefined;
  const visit = (span: TraceSpan): void => {
    spanCount += 1;
    kinds[span.kind] = (kinds[span.kind] ?? 0) + 1;
    if (span.usage) addTraceUsage(usage, span.usage);
    if (span.kind === 'verification') verificationStatus = span.status;
    if (span.kind === 'publication') publicationStatus = span.status;
    for (const child of span.children) visit(child);
  };
  visit(root);
  return {
    spanCount,
    kinds,
    durationMs: root.durationMs,
    usage,
    verificationStatus,
    publicationStatus,
  };
}
