import { describe, expect, it } from 'vitest';
import type {
  EventEnvelope,
  TaskArtifact,
  TaskSpec,
  TaskStatus,
} from '@ai-toolkit/platform-contracts';
import type { AgentRunsRecord } from '@ai-toolkit/platform-agent-planner';
import type { StoredTask } from './task-store';
import {
  USAGE_METHODOLOGY,
  computeProjectUsage,
  evaluateQuota,
  resolveUsageWindow,
} from './usage';
import { createControlPlane, createInMemoryTaskStore } from './index';

function task(
  taskId: string,
  status: TaskStatus,
  createdAt: string,
  projectId = 'proj_usage',
): TaskSpec {
  return {
    schemaVersion: '1.0',
    taskId,
    projectId,
    repository: {
      repositoryId: 'repo_1',
      provider: 'github',
      owner: 'acme',
      name: 'service',
      baseSha: 'a'.repeat(40),
    },
    objective: `objective ${taskId}`,
    acceptanceCriteria: [],
    requiredCapabilities: [],
    status,
    version: 1,
    createdAt,
    updatedAt: createdAt,
  };
}

function event(
  taskId: string,
  eventType: string,
  occurredAt: string,
  payload: Record<string, unknown> = {},
): EventEnvelope {
  return {
    eventId: `evt_${taskId}_${eventType}_${occurredAt}`,
    eventType,
    schemaVersion: '1.0',
    occurredAt,
    projectId: 'proj_usage',
    aggregateType: 'task',
    aggregateId: taskId,
    correlationId: taskId,
    producer: { service: 'test', identity: 'test' },
    payload,
  };
}

function artifact(
  taskId: string,
  artifactId: string,
  kind: string,
  content: string,
): TaskArtifact {
  return {
    schemaVersion: '1.0',
    artifactId,
    taskId,
    kind,
    content,
    createdAt: '2026-06-01T09:00:00.000Z',
  };
}

const runsRecord: AgentRunsRecord = {
  planId: 'plan_1',
  runs: [
    {
      stepId: 's_impl',
      kind: 'implement',
      role: 'implementer',
      modelRef: 'fake:cheap',
      status: 'completed',
      usage: {
        modelCalls: 2,
        toolCalls: 3,
        inputTokens: 100,
        outputTokens: 50,
        costMicros: 250,
      },
    },
    {
      stepId: 's_rev',
      kind: 'review',
      role: 'independent-reviewer',
      modelRef: 'fake:strong',
      status: 'completed',
      usage: {
        modelCalls: 1,
        toolCalls: 0,
        inputTokens: 200,
        outputTokens: 100,
        costMicros: 500,
      },
    },
    {
      // Legacy run recorded before usage evidence existed.
      stepId: 's_legacy',
      kind: 'inspect',
      role: 'repository-analyst',
      modelRef: 'fake:cheap',
      status: 'completed',
    },
  ],
};

const manifestContent = JSON.stringify({
  schemaVersion: '1.0',
  manifestId: 'ver_1',
  taskId: 'task_a',
  repository: {
    provider: 'github',
    repositoryId: 'repo_1',
    baseSha: 'a'.repeat(40),
    candidateCommitSha: '',
    candidateTreeSha: 'b'.repeat(40),
  },
  candidate: {
    patchSha256: 'c'.repeat(64),
    changedPaths: ['src/x.ts'],
    artifactId: 'art_patch',
  },
  checks: [
    { id: 'build', status: 'passed', tool: 'shell', toolVersion: '1.0' },
    { id: 'test', status: 'failed', tool: 'shell', toolVersion: '1.0' },
  ],
  verification: {
    status: 'verified',
    verifiedAt: '2026-06-01T09:01:00.000Z',
    verifierIdentity: 'worker',
    policyVersion: 'p1',
  },
  publication: {
    authorized: false,
    targetBranch: 'main',
    action: 'create_draft_pull_request',
  },
  signature: { algorithm: 'ed25519', keyId: 'k1', value: 'sig' },
});

const now = new Date('2026-06-01T12:00:00.000Z');

const tasks: StoredTask[] = [
  {
    task: task('task_a', 'completed', '2026-06-01T09:00:00.000Z'),
    events: [
      event('task_a', 'task.submitted', '2026-06-01T09:00:00.000Z'),
      event('task_a', 'task.started', '2026-06-01T09:00:10.000Z'),
      event('task_a', 'verification.completed', '2026-06-01T09:01:00.000Z', {
        verificationStatus: 'verified',
      }),
      event('task_a', 'draft_pr.created', '2026-06-01T09:01:10.000Z'),
    ],
  },
  {
    task: task('task_b', 'running', '2026-06-01T11:00:00.000Z'),
    events: [
      event('task_b', 'task.submitted', '2026-06-01T11:00:00.000Z'),
      event('task_b', 'task.started', '2026-06-01T11:00:30.000Z'),
    ],
  },
  {
    task: task('task_c', 'failed', '2026-05-01T00:00:00.000Z'),
    events: [
      event('task_c', 'task.submitted', '2026-05-01T00:00:00.000Z'),
      event('task_c', 'task.failed', '2026-05-01T00:01:00.000Z'),
    ],
  },
];

const artifactsByTask = new Map<string, TaskArtifact[]>([
  [
    'task_a',
    [
      artifact('task_a', 'art_runs', 'agent-runs', JSON.stringify(runsRecord)),
      artifact(
        'task_a',
        'art_manifest',
        'verification-manifest',
        manifestContent,
      ),
    ],
  ],
]);

describe('usage reporting', () => {
  it('aggregates compute, model usage, verification, publication and artifacts', () => {
    const window = {
      since: '2026-06-01T00:00:00.000Z',
      until: '2026-06-01T12:00:00.000Z',
      quotaWindow: 'total' as const,
    };
    const report = computeProjectUsage({
      projectId: 'proj_usage',
      tasks,
      artifactsByTask,
      now,
      window,
    });

    expect(report.methodology).toBe(USAGE_METHODOLOGY);
    expect(report.window).toEqual({
      since: '2026-06-01T00:00:00.000Z',
      until: '2026-06-01T12:00:00.000Z',
    });
    // task_c (May) is outside the window.
    expect(report.tasks).toEqual({
      total: 2,
      active: 1,
      terminal: 1,
      byStatus: { completed: 1, running: 1 },
    });
    // task_a: 70s first→last; task_b: active since first event → now (60m).
    expect(report.compute).toEqual({
      totalMs: 3_670_000,
      totalMinutes: 61.167,
      terminalMs: 70_000,
      activeMs: 3_600_000,
      avgTerminalMs: 70_000,
    });
    expect(report.models).toMatchObject({
      agentRuns: 3,
      runsWithUsage: 2,
      modelCalls: 3,
      toolCalls: 3,
      inputTokens: 300,
      outputTokens: 150,
      totalTokens: 450,
      costMicros: 750,
    });
    expect(report.models.byModel['fake:cheap']).toMatchObject({
      agentRuns: 2,
      runsWithUsage: 1,
      modelCalls: 2,
      toolCalls: 3,
      totalTokens: 150,
      costMicros: 250,
    });
    expect(report.models.byModel['fake:strong']).toMatchObject({
      agentRuns: 1,
      runsWithUsage: 1,
      modelCalls: 1,
      totalTokens: 300,
      costMicros: 500,
    });
    expect(report.models.byRole['independent-reviewer']?.costMicros).toBe(500);
    expect(report.models.byRole['repository-analyst']?.agentRuns).toBe(1);
    expect(report.models.byRole['repository-analyst']?.runsWithUsage).toBe(0);
    expect(report.verification).toEqual({
      runs: 1,
      passes: 1,
      passRate: 1,
      checks: { total: 2, passed: 1, failed: 1, skipped: 0, error: 0 },
    });
    expect(report.publication).toEqual({
      draftPrsCreated: 1,
      rejected: 0,
    });
    expect(report.artifacts.count).toBe(2);
    expect(report.artifacts.inlineBytes).toBeGreaterThan(0);
    expect(report.artifacts.byKind['agent-runs']?.count).toBe(1);
    expect(report.artifacts.byKind['verification-manifest']?.count).toBe(1);
    expect(report.events.total).toBe(6);
    expect(report.events.byType['verification.completed']).toBe(1);
    expect(report.events.byType['draft_pr.created']).toBe(1);
    expect(report.perTask.map(t => t.taskId)).toEqual(['task_a', 'task_b']);
    expect(report.perTask[0]).toMatchObject({
      status: 'completed',
      active: false,
      durationMs: 70_000,
      agentRuns: 3,
      runsWithUsage: 2,
      modelCalls: 3,
      inputTokens: 300,
      outputTokens: 150,
      costMicros: 750,
      verificationRuns: 1,
      verificationPasses: 1,
      artifacts: 2,
      draftPrCreated: true,
    });
    expect(report.perTask[1]).toMatchObject({
      status: 'running',
      active: true,
      durationMs: 3_600_000,
    });
    expect(report.quota).toBeUndefined();
  });

  it('applies policy quota window and evaluates limits at-or-over usage', () => {
    const policy = {
      projectId: 'proj_usage',
      schemaVersion: '1.0' as const,
      updatedAt: '2026-06-01T00:00:00.000Z',
      quota: { window: 'day' as const, maxTokens: 450, maxTasks: 3 },
    };
    const window = resolveUsageWindow(policy, {}, now);
    expect(window).toEqual({
      since: '2026-05-31T12:00:00.000Z',
      until: '2026-06-01T12:00:00.000Z',
      quotaWindow: 'day',
    });
    const report = computeProjectUsage({
      projectId: 'proj_usage',
      tasks,
      artifactsByTask,
      now,
      window,
      policy,
    });
    // task_c still excluded (May 1); task_a + task_b included.
    expect(report.tasks.total).toBe(2);
    expect(report.quota).toMatchObject({
      window: 'day',
      since: '2026-05-31T12:00:00.000Z',
      exceeded: ['maxTokens'],
      used: {
        tasks: 2,
        totalTokens: 450,
        modelSpendMicros: 750,
      },
    });
  });

  it('evaluates each quota dimension and rejects invalid windows', () => {
    const usage = {
      tasks: 2,
      computeMs: 60_000,
      totalTokens: 1000,
      modelSpendMicros: 250,
    };
    expect(
      evaluateQuota({ window: 'month', maxTasks: 2 }, usage, 'since'),
    ).toMatchObject({
      exceeded: ['maxTasks'],
      since: 'since',
      used: { tasks: 2, computeMinutes: 1, totalTokens: 1000 },
    });
    expect(
      evaluateQuota(
        {
          window: 'total',
          maxTasks: 3,
          maxComputeMinutes: 1,
          maxTokens: 1000,
          maxModelSpendMicros: 250,
        },
        usage,
        'since',
      ),
    ).toMatchObject({
      window: 'total',
      since: undefined,
      exceeded: ['maxComputeMinutes', 'maxTokens', 'maxModelSpendMicros'],
    });
    expect(
      evaluateQuota(
        {
          window: 'day',
          maxTasks: 3,
          maxComputeMinutes: 2,
          maxTokens: 1001,
          maxModelSpendMicros: 251,
        },
        usage,
        'since',
      ).exceeded,
    ).toEqual([]);
    expect(() =>
      resolveUsageWindow(undefined, { since: 'not-a-date' }, now),
    ).toThrow(/since must be an ISO timestamp/);
  });

  it('reports usage through the control plane and enforces quota from evidence', async () => {
    const clockNow = Date.now() + 60_000;
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
      now: () => new Date(clockNow),
    });
    const submitted = await controlPlane.submitTask({
      schemaVersion: '1.0',
      projectId: 'proj_cp_usage',
      repository: {
        repositoryId: 'repo_1',
        provider: 'github',
        owner: 'acme',
        name: 'service',
        baseSha: 'a'.repeat(40),
      },
      objective: 'usage through control plane',
      acceptanceCriteria: [
        { id: 'ac1', description: 'ok', verification: 'unit_test' },
      ],
    });
    await controlPlane.recordArtifact(submitted.task.taskId, {
      kind: 'agent-runs',
      content: JSON.stringify({
        planId: 'plan_1',
        runs: [
          {
            stepId: 's1',
            kind: 'implement',
            role: 'implementer',
            modelRef: 'fake:model',
            status: 'completed',
            usage: {
              modelCalls: 1,
              toolCalls: 2,
              inputTokens: 300,
              outputTokens: 200,
              costMicros: 4000,
            },
          },
        ],
      } satisfies AgentRunsRecord),
    });

    const report = await controlPlane.getProjectUsage('proj_cp_usage');
    expect(report.tasks.total).toBe(1);
    expect(report.models.totalTokens).toBe(500);
    expect(report.models.costMicros).toBe(4000);
    expect(report.artifacts.count).toBe(1);

    await controlPlane.putProjectPolicy('proj_cp_usage', {
      quota: { window: 'total', maxTokens: 500, maxModelSpendMicros: 4000 },
    });
    const withQuota = await controlPlane.getProjectUsage('proj_cp_usage');
    expect(withQuota.quota?.exceeded.sort()).toEqual([
      'maxModelSpendMicros',
      'maxTokens',
    ]);
    await expect(
      controlPlane.submitTask({
        schemaVersion: '1.0',
        projectId: 'proj_cp_usage',
        repository: {
          repositoryId: 'repo_1',
          provider: 'github',
          owner: 'acme',
          name: 'service',
          baseSha: 'a'.repeat(40),
        },
        objective: 'blocked by quota',
        acceptanceCriteria: [
          { id: 'ac2', description: 'blocked', verification: 'unit_test' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'quota_exceeded' });
  });
});
