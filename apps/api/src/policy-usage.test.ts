import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { SubmitTaskRequest } from '@ai-toolkit/platform-contracts';
import {
  createControlPlane,
  createInMemoryTaskStore,
  type ControlPlaneOptions,
} from '@ai-toolkit/control-plane';
import { createApiServer } from './server';

const baseRequest: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_api',
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'acme',
    name: 'service',
    baseSha: 'a'.repeat(40),
  },
  objective: 'Add audit logging',
  acceptanceCriteria: [
    { id: 'AC-1', description: 'audited', verification: 'unit_test' },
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

describe('project policy API', () => {
  it('reads, upserts and clears a project policy with validation', async () => {
    const { url } = await startApi();
    const empty = await fetch(`${url}/v1/policies?projectId=proj_api`);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ policy: null });

    const put = await fetch(`${url}/v1/policies?projectId=proj_api`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        allowedProviders: ['OpenAI'],
        requirePublicationApproval: true,
        quota: { window: 'total', maxTasks: 2 },
        updatedBy: 'alice',
      }),
    });
    expect(put.status).toBe(200);
    const created = (await put.json()) as {
      policy: Record<string, unknown>;
    };
    expect(created.policy).toMatchObject({
      projectId: 'proj_api',
      schemaVersion: '1.0',
      allowedProviders: ['openai'],
      requirePublicationApproval: true,
      quota: { window: 'total', maxTasks: 2 },
      updatedBy: 'alice',
    });

    const get = await fetch(`${url}/v1/policies?projectId=proj_api`);
    expect((await get.json()).policy).toEqual(created.policy);

    // Unknown fields fail validation; mismatched projectId is a bad request.
    const invalid = await fetch(`${url}/v1/policies?projectId=proj_api`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nope: 1 }),
    });
    expect(invalid.status).toBe(400);
    const mismatch = await fetch(`${url}/v1/policies?projectId=proj_api`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'proj_other', maxTasks: 1 }),
    });
    expect(mismatch.status).toBe(400);

    const missingProject = await fetch(`${url}/v1/policies`);
    expect(missingProject.status).toBe(400);

    const del = await fetch(`${url}/v1/policies?projectId=proj_api`, {
      method: 'DELETE',
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true });
    const after = await fetch(`${url}/v1/policies?projectId=proj_api`);
    expect(await after.json()).toEqual({ policy: null });
  });

  it('enforces policy and quota on submission through the API', async () => {
    const { url } = await startApi();
    const put = await fetch(`${url}/v1/policies?projectId=proj_api`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        maxTaskCostMicros: 1000,
        requiredWorkerCapabilities: ['gpu'],
        requirePublicationApproval: true,
        quota: { window: 'total', maxTasks: 1 },
      }),
    });
    expect(put.status).toBe(200);

    const tooExpensive = await fetch(`${url}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...baseRequest,
        constraints: { maxCostMicros: 5000 },
      }),
    });
    expect(tooExpensive.status).toBe(403);
    expect(await tooExpensive.json()).toMatchObject({
      error: { code: 'project_policy_violation' },
    });

    const accepted = await fetch(`${url}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...baseRequest,
        approvalPolicy: { mode: 'auto', publicationRequiresApproval: false },
      }),
    });
    expect(accepted.status).toBe(201);
    const body = (await accepted.json()) as {
      task: {
        constraints: Record<string, unknown>;
        requiredCapabilities: string[];
        approvalPolicy: Record<string, unknown>;
      };
    };
    expect(body.task.constraints).toEqual({ maxCostMicros: 1000 });
    expect(body.task.requiredCapabilities).toEqual(['gpu']);
    expect(body.task.approvalPolicy).toEqual({
      mode: 'auto',
      publicationRequiresApproval: true,
    });

    const overQuota = await fetch(`${url}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(baseRequest),
    });
    expect(overQuota.status).toBe(429);
    expect(await overQuota.json()).toMatchObject({
      error: { code: 'quota_exceeded' },
    });
  });
});

describe('usage reporting API', () => {
  it('reports project usage derived from tasks and artifacts', async () => {
    const { controlPlane, url } = await startApi({
      now: () => new Date(Date.now() + 60_000),
    });
    const { task } = await controlPlane.submitTask(baseRequest);
    await controlPlane.recordArtifact(task.taskId, {
      kind: 'agent-runs',
      content: JSON.stringify({
        planId: 'plan_1',
        runs: [
          {
            stepId: 's1',
            kind: 'implement',
            role: 'implementer',
            modelRef: 'openai:gpt',
            status: 'completed',
            usage: {
              modelCalls: 2,
              toolCalls: 1,
              inputTokens: 200,
              outputTokens: 100,
              costMicros: 123,
            },
          },
        ],
      }),
    });

    const res = await fetch(`${url}/v1/usage?projectId=proj_api`);
    expect(res.status).toBe(200);
    const { usage } = (await res.json()) as {
      usage: {
        tasks: { total: number; active: number };
        models: {
          agentRuns: number;
          totalTokens: number;
          costMicros: number;
          byModel: Record<string, { totalTokens: number }>;
        };
        artifacts: { count: number };
        methodology: string;
      };
    };
    expect(usage.tasks).toMatchObject({ total: 1, active: 1 });
    expect(usage.models).toMatchObject({
      agentRuns: 1,
      totalTokens: 300,
      costMicros: 123,
    });
    expect(usage.models.byModel['openai:gpt']?.totalTokens).toBe(300);
    expect(usage.artifacts.count).toBe(1);
    expect(usage.methodology).toContain('events and artifacts');

    // Future `since` excludes the task; missing/invalid params are 400s.
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const empty = await fetch(
      `${url}/v1/usage?projectId=proj_api&since=${encodeURIComponent(future)}`,
    );
    expect(
      ((await empty.json()) as { usage: { tasks: { total: number } } }).usage
        .tasks.total,
    ).toBe(0);

    expect((await fetch(`${url}/v1/usage`)).status).toBe(400);
    expect(
      (await fetch(`${url}/v1/usage?projectId=proj_api&since=not-a-date`))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${url}/v1/usage?projectId=proj_api&until=nope`)).status,
    ).toBe(400);
  });
});

describe('worker pool API', () => {
  it('returns pool-annotated workers and aggregate pools', async () => {
    const { controlPlane, url } = await startApi();
    await controlPlane.registerWorker({
      workerId: 'linux-1',
      capabilities: ['os:linux', 'arch:x64'],
      metadata: { os: 'linux', gpu: 'false', pool: 'linux-cpu' },
    });
    await controlPlane.registerWorker({
      workerId: 'mac-gpu',
      capabilities: ['os:macos', 'arch:arm64', 'gpu'],
      metadata: { os: 'macos', gpu: 'true', pool: 'macos-gpu' },
    });

    const workersRes = await fetch(`${url}/v1/workers`);
    expect(workersRes.status).toBe(200);
    const workersBody = (await workersRes.json()) as {
      workers: Array<{ workerId: string; pool: string }>;
      pools: Array<{ pool: string; specialized: boolean }>;
    };
    expect(
      workersBody.workers.map(w => ({ id: w.workerId, pool: w.pool })),
    ).toEqual([
      { id: 'linux-1', pool: 'linux-cpu' },
      { id: 'mac-gpu', pool: 'macos-gpu' },
    ]);
    expect(workersBody.pools.map(p => p.pool)).toEqual([
      'linux-cpu',
      'macos-gpu',
    ]);

    const poolsRes = await fetch(`${url}/v1/worker-pools`);
    expect(poolsRes.status).toBe(200);
    const poolsBody = (await poolsRes.json()) as {
      pools: Array<{ pool: string; specialized: boolean }>;
    };
    expect(poolsBody.pools).toHaveLength(2);
    expect(poolsBody.pools.find(p => p.pool === 'linux-cpu')?.specialized).toBe(
      false,
    );
    expect(poolsBody.pools.find(p => p.pool === 'macos-gpu')?.specialized).toBe(
      true,
    );
  });
});
