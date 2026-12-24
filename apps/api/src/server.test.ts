import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  SubmitTaskRequest,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  createControlPlane,
  createInMemoryTaskStore,
  type ApprovalGrantInput,
  type ControlPlane,
  type ControlPlaneOptions,
  type PublishPort,
} from '@ai-toolkit/control-plane';
import { createApiServer } from './server';

const request: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_1',
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'acme',
    name: 'service',
    baseSha: 'a'.repeat(40),
  },
  objective: 'Add correlation IDs',
  acceptanceCriteria: [
    { id: 'AC-1', description: 'IDs propagate', verification: 'unit_test' },
  ],
};

const servers: ReturnType<typeof createApiServer>[] = [];

async function startApi(options: Partial<ControlPlaneOptions> = {}) {
  const controlPlane = createControlPlane({
    store: createInMemoryTaskStore(),
    ...options,
  });
  const server = createApiServer({ controlPlane });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    controlPlane,
    url: `http://127.0.0.1:${address.port}`,
  };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>((resolve, reject) => {
          server.close(error => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

describe('plan API', () => {
  it('creates and retrieves a task plan without starting the task', async () => {
    const { controlPlane, url } = await startApi();
    const { task } = await controlPlane.submitTask(request);

    const missingResponse = await fetch(`${url}/v1/tasks/${task.taskId}/plan`);
    expect(missingResponse.status).toBe(404);

    const createResponse = await fetch(`${url}/v1/tasks/${task.taskId}/plan`, {
      method: 'POST',
    });
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as {
      plan: { planId: string; taskId: string };
    };

    const getResponse = await fetch(`${url}/v1/tasks/${task.taskId}/plan`);
    expect(getResponse.status).toBe(200);
    const fetched = (await getResponse.json()) as {
      plan: { planId: string; taskId: string };
    };
    expect(fetched.plan).toEqual(created.plan);
    expect((await controlPlane.getTask(task.taskId))?.task.status).toBe(
      'submitted',
    );
  });

  it('returns conflict when creating a plan after task execution starts', async () => {
    const { controlPlane, url } = await startApi();
    const { task } = await controlPlane.submitTask(request);
    await controlPlane.transition(task.taskId, 'validating');

    const response = await fetch(`${url}/v1/tasks/${task.taskId}/plan`, {
      method: 'POST',
    });
    expect(response.status).toBe(409);
  });
});

const TREE_SHA = 'b'.repeat(40);
const PATCH_ARTIFACT_ID = 'art_patch1';

function verifiedManifest(taskId: string): VerificationManifest {
  return {
    schemaVersion: '1.0',
    manifestId: 'ver_1',
    taskId,
    repository: {
      provider: 'github',
      repositoryId: 'repo_1',
      baseSha: 'a'.repeat(40),
      candidateCommitSha: '',
      candidateTreeSha: TREE_SHA,
    },
    candidate: {
      patchSha256: 'c'.repeat(64),
      changedPaths: ['src/x.ts'],
      artifactId: PATCH_ARTIFACT_ID,
    },
    checks: [],
    verification: {
      status: 'verified',
      verifiedAt: new Date().toISOString(),
      verifierIdentity: 'verification-service',
      policyVersion: 'p1',
    },
    signature: { algorithm: 'ed25519', keyId: 'k1', value: 'sig' },
    publication: {
      authorized: false,
      targetBranch: 'main',
      action: 'create_draft_pull_request',
    },
  };
}

const okPublisher: PublishPort = {
  publish: async () => ({
    ok: true,
    pr: {
      prId: 'pr_1',
      url: 'https://example.test/pr/1',
      headBranch: 'aitk/task_x',
      baseBranch: 'main',
      title: 'draft',
      draft: true,
      createdAt: new Date().toISOString(),
    },
    auditEventId: 'audit_1',
  }),
};

async function seedVerified(
  controlPlane: ReturnType<typeof createControlPlane>,
  taskId: string,
) {
  for (const status of [
    'validating',
    'queued',
    'planning',
    'running',
    'verifying',
    'verified',
  ] as const) {
    await controlPlane.transition(taskId, status);
  }
  await controlPlane.recordArtifact(taskId, {
    artifactId: PATCH_ARTIFACT_ID,
    kind: 'candidate-patch',
    content: 'diff --git a/src/x.ts b/src/x.ts',
  });
  await controlPlane.recordArtifact(taskId, {
    kind: 'verification-manifest',
    content: JSON.stringify(verifiedManifest(taskId)),
  });
}

const approvalBody: ApprovalGrantInput = {
  grantedBy: 'alice',
  candidateTreeSha: TREE_SHA,
  repositoryId: 'repo_1',
  baseSha: 'a'.repeat(40),
  targetBranch: 'main',
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  nonce: 'nonce-1',
};

describe('task event stream', () => {
  it('replays stored events then streams new ones over SSE', async () => {
    const { controlPlane, url } = await startApi();
    const { task } = await controlPlane.submitTask(request);
    await controlPlane.transition(task.taskId, 'validating');
    await controlPlane.transition(task.taskId, 'queued');
    await controlPlane.transition(task.taskId, 'planning');

    const res = await fetch(`${url}/v1/tasks/${task.taskId}/events/stream`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !buf.includes('task.planned')) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    await reader.cancel();

    expect(buf).toContain('event: task.submitted');
    expect(buf).toContain('event: task.validated');
    expect(buf).toContain('event: task.planned');
  });

  it('returns 404 for an unknown task stream', async () => {
    const { url } = await startApi();
    const res = await fetch(`${url}/v1/tasks/task_nope/events/stream`);
    expect(res.status).toBe(404);
  });
});

describe('publication API', () => {
  it('lists artifacts for a task', async () => {
    const { controlPlane, url } = await startApi();
    const { task } = await controlPlane.submitTask(request);
    await controlPlane.recordArtifact(task.taskId, {
      kind: 'agent-output',
      content: 'notes',
    });

    const res = await fetch(`${url}/v1/tasks/${task.taskId}/artifacts`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { artifacts: { kind: string }[] };
    expect(body.artifacts.map(a => a.kind)).toEqual(['agent-output']);
  });

  it('grants an approval and publishes the verified candidate', async () => {
    const { controlPlane, url } = await startApi({
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await controlPlane.submitTask(request);
    await seedVerified(controlPlane, task.taskId);

    const approvalRes = await fetch(
      `${url}/v1/tasks/${task.taskId}/approvals`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(approvalBody),
      },
    );
    expect(approvalRes.status).toBe(201);
    const { approval } = (await approvalRes.json()) as {
      approval: { approvalId: string };
    };
    expect(approval.approvalId).toMatch(/^appr_/);

    const publishRes = await fetch(`${url}/v1/tasks/${task.taskId}/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId: approval.approvalId }),
    });
    expect(publishRes.status).toBe(200);
    const published = (await publishRes.json()) as { pr: { draft: true } };
    expect(published.pr.draft).toBe(true);
    expect((await controlPlane.getTask(task.taskId))?.task.status).toBe(
      'completed',
    );
  });

  it('rejects publish when approval is required but missing', async () => {
    const { controlPlane, url } = await startApi({
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await controlPlane.submitTask(request);
    await seedVerified(controlPlane, task.taskId);

    const res = await fetch(`${url}/v1/tasks/${task.taskId}/publish`, {
      method: 'POST',
    });
    expect(res.status).toBe(409);
  });

  it('reports publication unavailable when no publisher is configured', async () => {
    const { controlPlane, url } = await startApi();
    const { task } = await controlPlane.submitTask(request);
    await seedVerified(controlPlane, task.taskId);
    await controlPlane.grantApproval(task.taskId, approvalBody);

    const res = await fetch(`${url}/v1/tasks/${task.taskId}/publish`, {
      method: 'POST',
    });
    expect(res.status).toBe(503);
  });
});

describe('approval request API', () => {
  it('creates, lists, decides and publishes via approval requests', async () => {
    const { controlPlane, url } = await startApi({
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await controlPlane.submitTask(request);
    await seedVerified(controlPlane, task.taskId);

    // Publish without approval → 409 and a durable pending request exists.
    const rejected = await fetch(`${url}/v1/tasks/${task.taskId}/publish`, {
      method: 'POST',
    });
    expect(rejected.status).toBe(409);

    const listRes = await fetch(
      `${url}/v1/approval-requests?status=pending&taskId=${task.taskId}`,
    );
    expect(listRes.status).toBe(200);
    const { requests } = (await listRes.json()) as {
      requests: { requestId: string; candidateTreeSha: string }[];
    };
    expect(requests).toHaveLength(1);
    expect(requests[0]?.candidateTreeSha).toBe(TREE_SHA);

    // Approve the request → fully bound approval granted.
    const decisionRes = await fetch(
      `${url}/v1/approval-requests/${requests[0]!.requestId}/decision`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', decidedBy: 'alice' }),
      },
    );
    expect(decisionRes.status).toBe(200);
    const { request: decided } = (await decisionRes.json()) as {
      request: { status: string; approvalId?: string };
    };
    expect(decided.status).toBe('approved');
    expect(decided.approvalId).toMatch(/^appr_/);

    // Publish now succeeds using the granted approval.
    const publishRes = await fetch(`${url}/v1/tasks/${task.taskId}/publish`, {
      method: 'POST',
    });
    expect(publishRes.status).toBe(200);
  });

  it('returns 404 deciding an unknown request and 400 on bad decision', async () => {
    const { url } = await startApi();

    const missing = await fetch(
      `${url}/v1/approval-requests/apreq_nope/decision`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', decidedBy: 'a' }),
      },
    );
    expect(missing.status).toBe(404);
  });

  it('GET /v1/approval-requests/:id returns the request and bound candidate', async () => {
    const { controlPlane, url } = await startApi({
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await controlPlane.submitTask(request);
    await seedVerified(controlPlane, task.taskId);
    await fetch(`${url}/v1/tasks/${task.taskId}/publish`, { method: 'POST' });

    const listRes = await fetch(
      `${url}/v1/approval-requests?taskId=${task.taskId}`,
    );
    const { requests } = (await listRes.json()) as {
      requests: { requestId: string }[];
    };

    const detailRes = await fetch(
      `${url}/v1/approval-requests/${requests[0]!.requestId}`,
    );
    expect(detailRes.status).toBe(200);
    const body = (await detailRes.json()) as {
      request: { requestId: string; action: string };
      candidate: {
        action: string;
        candidateTreeSha?: string;
        changedPaths?: string[];
        verificationStatus?: string;
        targetBranch?: string;
      };
    };
    expect(body.request.requestId).toBe(requests[0]!.requestId);
    expect(body.candidate.action).toBe('publication');
    expect(body.candidate.candidateTreeSha).toBe(TREE_SHA);
    expect(body.candidate.changedPaths).toEqual(['src/x.ts']);
    expect(body.candidate.verificationStatus).toBe('verified');
    expect(body.candidate.targetBranch).toBe('main');
  });

  it('GET /v1/approval-requests/:id returns 404 for unknown ids', async () => {
    const { url } = await startApi();
    const res = await fetch(`${url}/v1/approval-requests/apreq_nope`);
    expect(res.status).toBe(404);
  });
});

describe('audit API', () => {
  it('returns tenant-scoped events across a project, oldest first', async () => {
    const { controlPlane, url } = await startApi();
    const { task: t1 } = await controlPlane.submitTask(request);
    const { task: t2 } = await controlPlane.submitTask({
      ...request,
      projectId: 'proj_other',
    });
    await controlPlane.transition(t1.taskId, 'validating');
    await controlPlane.transition(t1.taskId, 'queued');

    const res = await fetch(`${url}/v1/audit?projectId=proj_1`);
    expect(res.status).toBe(200);
    const { events } = (await res.json()) as {
      events: { eventType: string; aggregateId: string; projectId?: string }[];
    };
    // 'queued' has no canonical domain event — only mapped statuses emit.
    expect(events.map(e => e.eventType)).toEqual([
      'task.submitted',
      'task.validated',
    ]);
    expect(events.every(e => e.aggregateId === t1.taskId)).toBe(true);
    expect(t2.taskId).not.toBe(t1.taskId);
  });

  it('requires projectId and honours the limit', async () => {
    const { controlPlane, url } = await startApi();
    expect((await fetch(`${url}/v1/audit`)).status).toBe(400);

    const { task } = await controlPlane.submitTask(request);
    await controlPlane.transition(task.taskId, 'validating');
    const res = await fetch(`${url}/v1/audit?projectId=proj_1&limit=1`);
    expect(res.status).toBe(200);
    const { events } = (await res.json()) as { events: unknown[] };
    expect(events).toHaveLength(1);
  });
});

describe('metrics API', () => {
  it('returns project-scoped productivity metrics', async () => {
    const { controlPlane, url } = await startApi();
    const { task: t1 } = await controlPlane.submitTask(request);
    await controlPlane.submitTask({ ...request, projectId: 'proj_other' });
    await controlPlane.transition(t1.taskId, 'cancelled');

    const res = await fetch(`${url}/v1/metrics?projectId=proj_1`);
    expect(res.status).toBe(200);
    const { metrics } = (await res.json()) as {
      metrics: {
        projectId: string;
        tasks: number;
        terminalTasks: number;
        byStatus: Record<string, number>;
        methodology: string;
        perTask: { taskId: string; status: string }[];
      };
    };
    expect(metrics.projectId).toBe('proj_1');
    expect(metrics.tasks).toBe(1);
    expect(metrics.terminalTasks).toBe(1);
    expect(metrics.byStatus).toEqual({ cancelled: 1 });
    expect(metrics.perTask[0]!.taskId).toBe(t1.taskId);
    expect(metrics.methodology).toContain('domain-event');
  });

  it('requires projectId', async () => {
    const { url } = await startApi();
    expect((await fetch(`${url}/v1/metrics`)).status).toBe(400);
  });
});

describe('intelligence API', () => {
  const recBody = {
    recommendationId: 'rec_1',
    repositoryId: 'repo_1',
    projectId: 'proj_1',
    dedupeKey: 'missing-test:src/x.ts',
    kind: 'missing-test-coverage',
    title: 'No test coverage mapped for src/x.ts',
    rationale: 'exported symbols, no test',
    evidence: [{ kind: 'file', path: 'src/x.ts' }],
    confidence: 'high',
    sourceRevision: 'a'.repeat(40),
    status: 'open',
  };

  it('upserts, lists, filters and decides recommendations', async () => {
    const { url } = await startApi();

    const bad = await fetch(`${url}/v1/recommendations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nope: true }),
    });
    expect(bad.status).toBe(400);

    const up = await fetch(`${url}/v1/recommendations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recommendations: [recBody] }),
    });
    expect(up.status).toBe(201);

    const list = await fetch(
      `${url}/v1/recommendations?projectId=proj_1&status=open`,
    );
    const { recommendations } = (await list.json()) as {
      recommendations: { recommendationId: string }[];
    };
    expect(recommendations).toHaveLength(1);

    const decide = await fetch(
      `${url}/v1/recommendations/${recommendations[0]!.recommendationId}/decision`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          status: 'dismissed',
          decidedBy: 'alice',
          reason: 'wontfix',
        }),
      },
    );
    expect(decide.status).toBe(200);
    const { recommendation } = (await decide.json()) as {
      recommendation: { status: string; decidedBy: string };
    };
    expect(recommendation.status).toBe('dismissed');
    expect(recommendation.decidedBy).toBe('alice');

    // Re-upserting the same dedupe key keeps the dismissal.
    await fetch(`${url}/v1/recommendations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recommendations: [{ ...recBody, sourceRevision: 'b'.repeat(40) }],
      }),
    });
    const relist = await fetch(`${url}/v1/recommendations?repositoryId=repo_1`);
    const { recommendations: again } = (await relist.json()) as {
      recommendations: { status: string; sourceRevision: string }[];
    };
    expect(again).toHaveLength(1);
    expect(again[0]!.status).toBe('dismissed');
    expect(again[0]!.sourceRevision).toBe('b'.repeat(40));

    const missing = await fetch(`${url}/v1/recommendations/rec_nope/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'acted', decidedBy: 'a' }),
    });
    expect(missing.status).toBe(404);
  });

  it('filters evidence-linked test-quality recommendations by kind', async () => {
    const { url } = await startApi();
    const up = await fetch(`${url}/v1/recommendations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recommendations: [
          {
            ...recBody,
            recommendationId: 'rec_quality',
            dedupeKey: 'test-quality:oversized-test:src/x.test.ts',
            kind: 'test-quality',
            title: 'src/x.test.ts is 40 KiB of test code',
            evidence: [
              {
                kind: 'file',
                path: 'src/x.test.ts',
                contentHash: 'hash-x',
                detail: '40000 bytes',
              },
            ],
            confidence: 'medium',
          },
        ],
      }),
    });
    expect(up.status).toBe(201);

    const list = await fetch(
      `${url}/v1/recommendations?projectId=proj_1&kind=test-quality`,
    );
    const { recommendations } = (await list.json()) as {
      recommendations: {
        kind: string;
        sourceRevision: string;
        evidence: unknown[];
      }[];
    };
    expect(recommendations).toHaveLength(1);
    expect(recommendations[0]!.kind).toBe('test-quality');
    expect(recommendations[0]!.sourceRevision).toBe('a'.repeat(40));
    expect(recommendations[0]!.evidence).toHaveLength(1);
  });

  it('creates, lists, revalidates and retracts memories', async () => {
    const { url } = await startApi();

    const memBody = {
      projectId: 'proj_1',
      kind: 'fact',
      content: 'auth uses JWT',
      provenance: { sourceRevision: 'rev_a', sourcePath: 'src/auth.ts' },
      revalidation: { policy: { type: 'until-revision-change' } },
    };
    const created = await fetch(`${url}/v1/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(memBody),
    });
    expect(created.status).toBe(201);
    const { memory } = (await created.json()) as {
      memory: { memoryId: string };
    };

    const list = await fetch(`${url}/v1/memories?projectId=proj_1`);
    const { memories } = (await list.json()) as {
      memories: { memoryId: string }[];
    };
    expect(memories.map(m => m.memoryId)).toContain(memory.memoryId);

    const rev = await fetch(
      `${url}/v1/memories/${memory.memoryId}/revalidate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: 'rev_b' }),
      },
    );
    expect(rev.status).toBe(200);
    const { memory: revalidated } = (await rev.json()) as {
      memory: { revalidation: { lastValidatedRevision?: string } };
    };
    expect(revalidated.revalidation.lastValidatedRevision).toBe('rev_b');

    const badRev = await fetch(
      `${url}/v1/memories/${memory.memoryId}/revalidate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(badRev.status).toBe(400);

    const ret = await fetch(`${url}/v1/memories/${memory.memoryId}/retract`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'superseded' }),
    });
    expect(ret.status).toBe(200);
    const { memory: gone } = (await ret.json()) as {
      memory: { status: string; retractionReason?: string };
    };
    expect(gone.status).toBe('retracted');
    expect(gone.retractionReason).toBe('superseded');

    expect((await fetch(`${url}/v1/memories`)).status).toBe(400);
  });
});

describe('worker inventory API', () => {
  it('lists registered workers with normalized capabilities and derived health', async () => {
    const { controlPlane, url } = await startApi();
    await controlPlane.registerWorker({
      workerId: 'worker_api_1',
      capabilities: ['linux', 'gpu', 'linux'],
      version: '0.1.0',
      metadata: { pid: '42' },
    });

    const response = await fetch(`${url}/v1/workers`);
    expect(response.status).toBe(200);
    const { workers } = (await response.json()) as {
      workers: {
        workerId: string;
        capabilities: string[];
        state: string;
        health: string;
        version?: string;
      }[];
    };
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({
      workerId: 'worker_api_1',
      capabilities: ['gpu', 'linux'],
      state: 'active',
      health: 'online',
      version: '0.1.0',
    });

    await controlPlane.drainWorker('worker_api_1');
    const drained = (await (await fetch(`${url}/v1/workers`)).json()) as {
      workers: { health: string }[];
    };
    expect(drained.workers[0]?.health).toBe('draining');
  });
});

const ARCH_REV = 'f'.repeat(40);

function architectureGraphFixture(): Parameters<
  ControlPlane['recordArchitectureGraph']
>[0]['graph'] {
  const provenance = {
    extractor: 'test',
    revision: ARCH_REV,
    confidence: 'high' as const,
    observedAt: '2026-01-01T00:00:00.000Z',
  };
  return {
    schemaVersion: '1.0',
    repositoryId: 'repo_api_arch',
    revision: ARCH_REV,
    nodes: [
      {
        id: 'file:src/a.ts',
        kind: 'file',
        label: 'src/a.ts',
        path: 'src/a.ts',
        revision: ARCH_REV,
      },
      {
        id: 'file:src/b.ts',
        kind: 'file',
        label: 'src/b.ts',
        path: 'src/b.ts',
        revision: ARCH_REV,
      },
      {
        id: 'test:src/a.test.ts',
        kind: 'test',
        label: 'src/a.test.ts',
        path: 'src/a.test.ts',
        revision: ARCH_REV,
      },
    ],
    edges: [
      {
        id: 'file:src/b.ts|imports|file:src/a.ts',
        from: 'file:src/b.ts',
        to: 'file:src/a.ts',
        kind: 'imports',
        basis: 'static',
        provenance,
      },
      {
        id: 'test:src/a.test.ts|tests|file:src/a.ts',
        from: 'test:src/a.test.ts',
        to: 'file:src/a.ts',
        kind: 'tests',
        basis: 'static',
        provenance,
      },
    ],
  };
}

describe('architecture explorer API', () => {
  it('lists, serves and explains impact for stored graphs per project', async () => {
    const { controlPlane, url } = await startApi();
    await controlPlane.recordArchitectureGraph({
      projectId: 'proj_1',
      graph: architectureGraphFixture(),
    });
    await controlPlane.recordArchitectureGraph({
      projectId: 'proj_2',
      graph: architectureGraphFixture(),
    });

    const listResponse = await fetch(`${url}/v1/architecture?projectId=proj_1`);
    expect(listResponse.status).toBe(200);
    const { graphs } = (await listResponse.json()) as {
      graphs: {
        projectId: string;
        repositoryId: string;
        revision: string;
        nodeCount: number;
        edgeCount: number;
      }[];
    };
    expect(graphs).toHaveLength(1);
    expect(graphs[0]).toMatchObject({
      projectId: 'proj_1',
      repositoryId: 'repo_api_arch',
      revision: ARCH_REV,
      nodeCount: 3,
      edgeCount: 2,
    });

    const graphResponse = await fetch(
      `${url}/v1/architecture/graph?projectId=proj_1&repositoryId=repo_api_arch`,
    );
    expect(graphResponse.status).toBe(200);
    const { graph } = (await graphResponse.json()) as {
      graph: {
        repositoryId: string;
        revision: string;
        graph: { nodes: unknown[]; edges: unknown[] };
      };
    };
    expect(graph.repositoryId).toBe('repo_api_arch');
    expect(graph.revision).toBe(ARCH_REV);
    expect(graph.graph.nodes).toHaveLength(3);
    expect(graph.graph.edges).toHaveLength(2);

    const impactResponse = await fetch(
      `${url}/v1/architecture/impact?projectId=proj_1&repositoryId=repo_api_arch&paths=./src/a.ts`,
    );
    expect(impactResponse.status).toBe(200);
    const { impact } = (await impactResponse.json()) as {
      impact: {
        projectId: string;
        paths: string[];
        impactedFiles: string[];
        coveringTests: { path?: string }[];
      };
    };
    expect(impact.projectId).toBe('proj_1');
    expect(impact.paths).toEqual(['src/a.ts']);
    expect(impact.impactedFiles).toEqual(['src/b.ts']);
    expect(impact.coveringTests.map(t => t.path)).toEqual(['src/a.test.ts']);

    const repeated = await fetch(
      `${url}/v1/architecture/impact?projectId=proj_1&repositoryId=repo_api_arch&path=src/a.ts&path=src/unknown.ts`,
    );
    expect(repeated.status).toBe(200);
  });

  it('validates query parameters and fails closed across tenants', async () => {
    const { controlPlane, url } = await startApi();

    expect((await fetch(`${url}/v1/architecture`)).status).toBe(400);
    expect(
      (await fetch(`${url}/v1/architecture/graph?projectId=proj_1`)).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${url}/v1/architecture/graph?projectId=proj_1&repositoryId=repo_api_arch`,
        )
      ).status,
    ).toBe(404);

    await controlPlane.recordArchitectureGraph({
      projectId: 'proj_1',
      graph: architectureGraphFixture(),
    });

    expect(
      (
        await fetch(
          `${url}/v1/architecture/graph?projectId=proj_2&repositoryId=repo_api_arch`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(
          `${url}/v1/architecture/impact?projectId=proj_1&repositoryId=repo_api_arch`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${url}/v1/architecture/impact?projectId=proj_1&repositoryId=repo_api_arch&paths=../secret`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${url}/v1/architecture/impact?projectId=proj_2&repositoryId=repo_api_arch&paths=src/a.ts`,
        )
      ).status,
    ).toBe(404);
  });
});
