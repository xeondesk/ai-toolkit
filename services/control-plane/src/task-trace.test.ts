import { describe, expect, it } from 'vitest';
import {
  deriveSpanId,
  deriveTraceId,
  isValidSpanId,
  isValidTraceId,
  type EventEnvelope,
  type SubmitTaskRequest,
  type TaskArtifact,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import type { PlanGraph } from '@ai-toolkit/platform-agent-planner';
import { createTask } from '@ai-toolkit/platform-domain';
import { createControlPlane } from './control-plane';
import { createInMemoryTaskStore } from './in-memory-task-store';
import { computeTaskTrace } from './task-trace';
import type { StoredTask } from './task-store';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const ROOT_SPAN_ID = '00f067aa0ba902b7';
const TREE_SHA = 'b'.repeat(40);

const request: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_1',
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'acme',
    name: 'service',
    baseSha: 'a'.repeat(40),
    targetBranch: 'main',
  },
  objective: 'Add task tracing',
  acceptanceCriteria: [
    { id: 'AC-1', description: 'traces propagate', verification: 'unit_test' },
  ],
};

function event(
  eventType: string,
  occurredAt: string,
  payload: Record<string, unknown> = {},
  trace?: { traceId: string; spanId: string; parentSpanId?: string },
): EventEnvelope {
  return {
    eventId: `evt_${eventType}_${occurredAt}`,
    eventType,
    schemaVersion: '1.0',
    occurredAt,
    projectId: 'proj_1',
    aggregateType: 'task',
    aggregateId: 'task_1',
    correlationId: 'task_1',
    ...(trace ?? {}),
    producer: { service: 'control-plane', identity: 'test' },
    payload,
  };
}

function fixture(): {
  stored: StoredTask;
  plan: PlanGraph;
  artifacts: TaskArtifact[];
} {
  const task = {
    ...createTask(request),
    taskId: 'task_1',
    status: 'completed' as const,
    version: 5,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
  };
  const plan: PlanGraph = {
    schemaVersion: '1.0',
    planId: 'plan_1',
    taskId: 'task_1',
    baseSha: 'a'.repeat(40),
    createdAt: '2026-01-01T00:00:01.000Z',
    steps: [
      {
        stepId: 'step_impl',
        kind: 'implement',
        role: 'implementer',
        title: 'Implement',
        instructions: 'do it',
        allowedCapabilities: ['filesystem.write_file'],
        dependsOn: [],
        parallelSafe: false,
      },
      {
        stepId: 'step_review',
        kind: 'review',
        role: 'independent-reviewer',
        title: 'Review',
        instructions: 'review it',
        allowedCapabilities: ['filesystem.read_file'],
        dependsOn: ['step_impl'],
        parallelSafe: true,
      },
    ],
  };
  const runSpanId = deriveSpanId('agent-run', 'plan_1', 0, 'step_impl');
  const events = [
    event(
      'task.submitted',
      '2026-01-01T00:00:00.000Z',
      {},
      {
        traceId: TRACE_ID,
        spanId: ROOT_SPAN_ID,
      },
    ),
    event('task.planned', '2026-01-01T00:00:01.000Z'),
    event('draft_pr.created', '2026-01-01T00:00:05.000Z', {
      manifestId: 'ver_1',
      pr: {
        prId: 'pr_1',
        headBranch: 'feat/trace',
        baseBranch: 'main',
        draft: true,
      },
    }),
  ];
  const runsArtifact: TaskArtifact = {
    schemaVersion: '1.0',
    artifactId: 'art_runs',
    taskId: 'task_1',
    kind: 'agent-runs',
    createdAt: '2026-01-01T00:00:05.000Z',
    metadata: { candidateTreeSha: TREE_SHA, manifestId: 'ver_1' },
    content: JSON.stringify({
      planId: 'plan_1',
      repairCycle: 0,
      runs: [
        {
          stepId: 'step_impl',
          kind: 'implement',
          role: 'implementer',
          agentRunId: 'agent_1',
          modelRef: 'openai/gpt-4o',
          status: 'completed',
          traceparent: `00-${TRACE_ID}-${runSpanId}-01`,
          startedAt: '2026-01-01T00:00:02.000Z',
          endedAt: '2026-01-01T00:00:04.000Z',
          durationMs: 2000,
          usage: {
            modelCalls: 2,
            toolCalls: 1,
            inputTokens: 100,
            outputTokens: 50,
            costMicros: 25,
          },
          spans: [
            {
              kind: 'model-call',
              spanId: 'a'.repeat(16),
              name: 'model openai/gpt-4o',
              status: 'ok',
              startedAt: '2026-01-01T00:00:02.000Z',
              endedAt: '2026-01-01T00:00:02.500Z',
              durationMs: 500,
              attributes: { modelRef: 'openai/gpt-4o', inputTokens: 100 },
            },
            {
              kind: 'tool-call',
              spanId: 'c'.repeat(16),
              name: 'filesystem.write_file',
              status: 'ok',
              startedAt: '2026-01-01T00:00:02.600Z',
              endedAt: '2026-01-01T00:00:03.000Z',
              durationMs: 400,
              attributes: { decision: 'allow' },
            },
          ],
        },
        {
          stepId: 'step_review',
          kind: 'review',
          role: 'independent-reviewer',
          agentRunId: 'agent_2',
          status: 'completed',
        },
      ],
    }),
  };
  const manifest: VerificationManifest = {
    schemaVersion: '1.0',
    manifestId: 'ver_1',
    taskId: 'task_1',
    repository: {
      provider: 'github',
      repositoryId: 'repo_1',
      baseSha: 'a'.repeat(40),
      candidateCommitSha: 'd'.repeat(40),
      candidateTreeSha: TREE_SHA,
    },
    candidate: {
      patchSha256: 'c'.repeat(64),
      changedPaths: ['src/x.ts'],
      artifactId: 'art_patch',
    },
    checks: [
      {
        id: 'candidate-integrity',
        status: 'passed',
        tool: 'git',
        toolVersion: '1',
        exitCode: 0,
        durationMs: 100,
      },
      {
        id: 'unit-tests',
        status: 'passed',
        tool: 'vitest',
        toolVersion: '3',
        exitCode: 0,
        durationMs: 300,
      },
    ],
    verification: {
      status: 'verified',
      verifiedAt: '2026-01-01T00:00:05.000Z',
      verifierIdentity: 'verification-service',
      policyVersion: 'p1',
    },
    signature: { algorithm: 'ed25519', keyId: 'k1', value: 'sig' },
    publication: {
      authorized: true,
      targetBranch: 'main',
      action: 'create_draft_pull_request',
    },
  };
  const manifestArtifact: TaskArtifact = {
    schemaVersion: '1.0',
    artifactId: 'art_manifest',
    taskId: 'task_1',
    kind: 'verification-manifest',
    createdAt: '2026-01-01T00:00:05.000Z',
    content: JSON.stringify(manifest),
  };
  return {
    stored: { task, events },
    plan,
    artifacts: [runsArtifact, manifestArtifact],
  };
}

describe('computeTaskTrace', () => {
  it('derives the canonical task → plan → step → agent-run → call tree', () => {
    const { stored, plan, artifacts } = fixture();
    const trace = computeTaskTrace({
      projectId: 'proj_1',
      stored,
      plan,
      artifacts,
      now: new Date('2026-01-01T01:00:00.000Z'),
    })!;
    expect(trace.traceId).toBe(TRACE_ID);
    expect(trace.taskId).toBe('task_1');
    expect(trace.root).toMatchObject({
      kind: 'task',
      spanId: ROOT_SPAN_ID,
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:05.000Z',
      durationMs: 5000,
    });
    const childKinds = trace.root.children.map(child => child.kind);
    expect(childKinds).toEqual(['plan', 'verification', 'publication']);

    const planSpan = trace.root.children[0]!;
    expect(planSpan.children.map(step => step.name)).toEqual([
      'step_impl (implementer)',
      'step_review (independent-reviewer)',
    ]);
    const implStep = planSpan.children[0]!;
    expect(implStep.status).toBe('completed');
    const runSpan = implStep.children[0]!;
    expect(runSpan.kind).toBe('agent-run');
    expect(runSpan.spanId).toBe(
      deriveSpanId('agent-run', 'plan_1', 0, 'step_impl'),
    );
    expect(runSpan.usage).toEqual({
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 100,
      outputTokens: 50,
      costMicros: 25,
    });
    expect(runSpan.children.map(child => child.kind)).toEqual([
      'model-call',
      'tool-call',
    ]);
    // The reviewer produced no traceparent — the derived span id is used.
    const reviewerRun = planSpan.children[1]!.children[0]!;
    expect(reviewerRun.spanId).toBe(
      deriveSpanId('agent-run', 'plan_1', 0, 'step_review'),
    );

    const verification = trace.root.children[1]!;
    expect(verification.status).toBe('verified');
    expect(verification.spanId).toBe(deriveSpanId('verification', 'ver_1'));
    expect(verification.durationMs).toBe(400);
    expect(verification.startedAt).toBe('2026-01-01T00:00:04.600Z');
    expect(verification.children.map(check => check.name)).toEqual([
      'candidate-integrity',
      'unit-tests',
    ]);
    expect(verification.children[1]).toMatchObject({
      kind: 'verification-check',
      status: 'passed',
      durationMs: 300,
      endedAt: '2026-01-01T00:00:05.000Z',
      startedAt: '2026-01-01T00:00:04.700Z',
    });

    const publication = trace.root.children[2]!;
    expect(publication).toMatchObject({
      kind: 'publication',
      status: 'created',
    });
    expect(publication.attributes).toMatchObject({
      manifestId: 'ver_1',
      prId: 'pr_1',
      headBranch: 'feat/trace',
      draft: true,
    });

    expect(trace.summary).toMatchObject({
      spanCount: 12,
      verificationStatus: 'verified',
      publicationStatus: 'created',
      usage: {
        modelCalls: 2,
        toolCalls: 1,
        inputTokens: 100,
        outputTokens: 50,
        costMicros: 25,
      },
    });
    expect(trace.summary.kinds).toMatchObject({
      task: 1,
      plan: 1,
      step: 2,
      'agent-run': 2,
      'model-call': 1,
      'tool-call': 1,
      verification: 1,
      'verification-check': 2,
      publication: 1,
    });
  });

  it('is tenant scoped: another project gets no trace', () => {
    const { stored, plan, artifacts } = fixture();
    const trace = computeTaskTrace({
      projectId: 'proj_other',
      stored,
      plan,
      artifacts,
      now: new Date(),
    });
    expect(trace).toBeUndefined();
  });

  it('derives a deterministic root trace for legacy tasks without trace ids', () => {
    const { stored, plan, artifacts } = fixture();
    const legacy: StoredTask = {
      task: stored.task,
      events: stored.events.map(
        ({ traceId: _t, spanId: _s, parentSpanId: _p, ...rest }) => rest,
      ),
    };
    const trace = computeTaskTrace({
      projectId: 'proj_1',
      stored: legacy,
      plan,
      artifacts,
      now: new Date(),
    })!;
    expect(trace.traceId).toBe(deriveTraceId('task_1'));
    expect(trace.root.spanId).toBe(deriveSpanId('task-root', 'task_1'));
    expect(isValidTraceId(trace.traceId)).toBe(true);
    expect(isValidSpanId(trace.root.spanId)).toBe(true);
  });
});

describe('control plane trace propagation', () => {
  it('stamps the task trace on events and serves a tenant-scoped trace', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const created = await cp.submitTask(request);
    const taskId = created.task.taskId;
    const submitted = created.events[0]!;
    expect(isValidTraceId(submitted.traceId)).toBe(true);
    expect(isValidSpanId(submitted.spanId)).toBe(true);
    expect(submitted.parentSpanId).toBeUndefined();

    const cancelled = await cp.cancelTask(taskId);
    const cancelEvent = cancelled.events.find(
      event => event.eventType === 'task.cancelled',
    )!;
    expect(cancelEvent.traceId).toBe(submitted.traceId);
    expect(cancelEvent.parentSpanId).toBe(submitted.spanId);
    expect(cancelEvent.spanId).not.toBe(submitted.spanId);
    expect(isValidSpanId(cancelEvent.spanId)).toBe(true);

    const trace = await cp.getTaskTrace('proj_1', taskId);
    expect(trace).toBeDefined();
    expect(trace!.traceId).toBe(submitted.traceId);
    expect(trace!.root.spanId).toBe(submitted.spanId);
    expect(trace!.root.status).toBe('cancelled');
    expect(trace!.summary.spanCount).toBe(1);

    expect(await cp.getTaskTrace('proj_1', 'task_missing')).toBeUndefined();
  });
});
