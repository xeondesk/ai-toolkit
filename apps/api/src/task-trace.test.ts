import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { SubmitTaskRequest } from '@ai-toolkit/platform-contracts';
import {
  createControlPlane,
  createInMemoryTaskStore,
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
  objective: 'Trace API requests',
  acceptanceCriteria: [
    { id: 'AC-1', description: 'trace returned', verification: 'unit_test' },
  ],
};

const servers: ReturnType<typeof createApiServer>[] = [];

async function startApi() {
  const controlPlane = createControlPlane({
    store: createInMemoryTaskStore(),
  });
  const server = createApiServer({ controlPlane });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { controlPlane, url: `http://127.0.0.1:${address.port}` };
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

describe('task trace API', () => {
  it('serves a tenant-scoped canonical trace for a task', async () => {
    const { url } = await startApi();
    const submit = await fetch(`${url}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(baseRequest),
    });
    expect(submit.status).toBe(201);
    const { task } = (await submit.json()) as { task: { taskId: string } };

    const res = await fetch(
      `${url}/v1/tasks/${task.taskId}/trace?projectId=proj_api`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      trace: {
        traceId: string;
        taskId: string;
        root: { kind: string; status: string; spanId: string };
        summary: { spanCount: number };
      };
    };
    expect(body.trace.taskId).toBe(task.taskId);
    expect(body.trace.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(body.trace.root).toMatchObject({
      kind: 'task',
      status: 'submitted',
    });
    expect(body.trace.root.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(body.trace.summary.spanCount).toBe(1);

    // Missing projectId → 400; another project or unknown task → 404.
    const missingProject = await fetch(`${url}/v1/tasks/${task.taskId}/trace`);
    expect(missingProject.status).toBe(400);
    const otherProject = await fetch(
      `${url}/v1/tasks/${task.taskId}/trace?projectId=proj_other`,
    );
    expect(otherProject.status).toBe(404);
    const unknown = await fetch(
      `${url}/v1/tasks/task_missing/trace?projectId=proj_api`,
    );
    expect(unknown.status).toBe(404);
  });
});
