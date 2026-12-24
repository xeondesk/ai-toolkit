import type {
  AgentOutcome,
  AgentUsage,
  TraceCallRecord,
} from '@ai-toolkit/platform-contracts';
import type { AgentRole, PlanStep, PlanStepKind } from './types';

/**
 * Agent-role contracts (blueprint `03` §4, roadmap Phase 4): shared role
 * classifications and the typed input/output shapes plan steps use. The
 * worker builds `PlanStepAgentInput` per step; reviewer roles must produce a
 * parseable `ReviewDisposition` which the worker persists as review evidence.
 */

/** Roles whose steps only read — safe to run concurrently with siblings. */
export const READ_ONLY_ROLES: ReadonlySet<AgentRole> = new Set([
  'repository-analyst',
  'architect-planner',
  'security-reviewer',
  'independent-reviewer',
  'documentation-agent',
]);

/** Roles that produce review evidence consumed by the publish gate. */
export const REVIEWER_ROLES: ReadonlySet<AgentRole> = new Set([
  'security-reviewer',
  'independent-reviewer',
]);

/** Step kinds whose agents may modify the workspace. A reviewer run must
 *  never share an `agentRunId` with one of these — that would be self-review. */
export const WRITER_STEP_KINDS: ReadonlySet<PlanStepKind> = new Set([
  'implement',
  'test',
]);

/** Artifact kinds carrying multi-agent execution evidence. */
export const AGENT_RUNS_ARTIFACT_KIND = 'agent-runs';
export const AGENT_REVIEW_ARTIFACT_KIND = 'agent-review';

export type ReviewSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';

export interface ReviewFinding {
  severity: ReviewSeverity;
  message: string;
  path?: string;
}

/**
 * Typed output contract for reviewer roles. `verdict` drives the publish
 * gate: only `approve` counts as approving evidence; `request_changes`
 * blocks publication of the bound candidate; `comment` is neutral.
 */
export interface ReviewDisposition {
  verdict: 'approve' | 'request_changes' | 'comment';
  summary: string;
  findings: ReviewFinding[];
}

/** Stored when a reviewer produced no parseable disposition (fail closed —
 *  never counts as approval). */
export interface UnparseableDisposition {
  verdict: 'unparseable';
  summary: string;
}

export type StoredDisposition = ReviewDisposition | UnparseableDisposition;

const SEVERITIES: ReadonlySet<string> = new Set([
  'info',
  'low',
  'medium',
  'high',
  'critical',
]);
const VERDICTS: ReadonlySet<string> = new Set([
  'approve',
  'request_changes',
  'comment',
]);

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) return undefined;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * Parses a reviewer agent's text output into a `ReviewDisposition`. Returns
 * `undefined` when no valid disposition JSON is present — callers must treat
 * that as non-approving evidence (fail closed).
 */
export function parseReviewDisposition(
  text: string,
): ReviewDisposition | undefined {
  const raw = extractJson(text);
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const verdict = asString(r.verdict);
  if (!verdict || !VERDICTS.has(verdict)) return undefined;
  const findings: ReviewFinding[] = [];
  if (Array.isArray(r.findings)) {
    for (const f of r.findings) {
      if (typeof f !== 'object' || f === null) continue;
      const finding = f as Record<string, unknown>;
      const message = asString(finding.message);
      if (!message) continue;
      const severity = asString(finding.severity);
      findings.push({
        severity:
          severity && SEVERITIES.has(severity)
            ? (severity as ReviewSeverity)
            : 'info',
        message,
        path: asString(finding.path),
      });
    }
  }
  return {
    verdict: verdict as ReviewDisposition['verdict'],
    summary: asString(r.summary) ?? '',
    findings,
  };
}

/** Output of a completed dependency step, fed into downstream inputs. */
export interface UpstreamStepResult {
  stepId: string;
  kind: PlanStepKind;
  role: AgentRole;
  status: AgentOutcome<unknown>['status'];
  /** Truncated model output of the upstream step, when completed. */
  output?: string;
}

/**
 * Typed input contract for a plan-step agent assignment. `upstream` carries
 * the outcomes of the step's declared dependencies so later roles (e.g.
 * reviewers) can reason about earlier work without re-reading the workspace.
 */
export interface PlanStepAgentInput {
  taskId: string;
  objective: string;
  planStep: string;
  role: AgentRole;
  upstream: UpstreamStepResult[];
  lease?: { leaseId: string; fencingToken: number };
}

/** One row of the `agent-runs` evidence artifact. */
export interface AgentRunRecord {
  stepId: string;
  kind: PlanStepKind;
  role: AgentRole;
  agentRunId?: string;
  /** Model the step's agent run resolved to (routing evidence). */
  modelRef?: string;
  status: string;
  /** Token/call/cost usage reported by the agent runtime (Phase 6 usage). */
  usage?: AgentUsage;
  /** W3C traceparent of the agent-run span (canonical task trace). */
  traceparent?: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  /** Model-call and tool-call child spans captured by the runtime. */
  spans?: TraceCallRecord[];
}

/** Content of the `agent-runs` artifact: every step outcome of one plan
 *  execution, used by the publish gate for reviewer independence checks. */
export interface AgentRunsRecord {
  planId: string;
  repairCycle?: number;
  runs: AgentRunRecord[];
}

/** Content of an `agent-review` artifact: one reviewer step's disposition,
 *  bound to the exact candidate tree it reviewed. */
export interface AgentReviewRecord {
  stepId: string;
  role: AgentRole;
  agentRunId?: string;
  disposition: StoredDisposition;
  recordedAt: string;
}

/** Builds the typed input for a step from its dependency outcomes. Outputs
 *  are truncated — upstream text is context, not evidence. */
export function buildStepInput(
  task: { taskId: string },
  step: PlanStep,
  upstream: UpstreamStepResult[],
  lease?: { leaseId: string; fencingToken: number },
): PlanStepAgentInput {
  return {
    taskId: task.taskId,
    objective: step.instructions,
    planStep: step.stepId,
    role: step.role,
    upstream: upstream.map(u => ({
      ...u,
      output:
        u.output !== undefined && u.output.length > 4000
          ? `${u.output.slice(0, 4000)}…[truncated]`
          : u.output,
    })),
    lease,
  };
}
