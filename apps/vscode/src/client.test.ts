import { describe, expect, it } from 'vitest';
import type {
  ApprovalRequest,
  SubmitTaskRequest,
  TaskSpec,
} from '@ai-toolkit/platform-contracts';
import { AitkApiClient, AitkApiError } from './client';

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function createClient(
  responder: (call: CapturedCall) => Response,
  options: { token?: string } = {},
) {
  const calls: CapturedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(
        ([key, value]) => [key.toLowerCase(), value],
      ),
    );
    const call: CapturedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    return responder(call);
  };
  const client = new AitkApiClient({
    apiUrl: 'http://api.test/',
    token: options.token,
    fetchImpl,
  });
  return { client, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const task = {
  taskId: 'task_1',
  status: 'submitted',
} as TaskSpec;

const request: ApprovalRequest = {
  requestId: 'req_1',
  taskId: 'task_1',
  action: 'publication',
  status: 'pending',
  requestedAt: '2026-12-24T00:00:00.000Z',
};

describe('AitkApiClient', () => {
  it('strips trailing slashes, sends bearer auth, and encodes project ids', async () => {
    const { client, calls } = createClient(() => json({ tasks: [task] }), {
      token: 'secret-token',
    });
    await expect(client.listTasks('project a/b')).resolves.toEqual([task]);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'http://api.test/v1/tasks?projectId=project%20a%2Fb',
    );
    expect(calls[0].headers.authorization).toBe('Bearer secret-token');
    expect(calls[0].headers.accept).toBe('application/json');
    expect(calls[0].headers['content-type']).toBeUndefined();
  });

  it('omits authorization when no token is configured', async () => {
    const { client, calls } = createClient(() => json({ tasks: [] }));
    await client.listTasks('p1');
    expect(calls[0].headers.authorization).toBeUndefined();
  });

  it('POSTs task submissions as JSON and unwraps the task', async () => {
    const { client, calls } = createClient(() => json({ task }, 201));
    const submission = {
      schemaVersion: '1.0',
      projectId: 'p1',
      repository: {
        repositoryId: 'github:acme/app',
        provider: 'github',
        owner: 'acme',
        name: 'app',
        baseSha: 'a'.repeat(40),
      },
      objective: 'Add tests',
      acceptanceCriteria: [
        { id: 'AC-1', description: 'Tests pass', verification: 'unit_test' },
      ],
    } as SubmitTaskRequest;
    await expect(client.submitTask(submission)).resolves.toEqual(task);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers['content-type']).toBe('application/json');
    expect(JSON.parse(calls[0].body ?? '{}')).toMatchObject({
      objective: 'Add tests',
    });
  });

  it('builds approval request query strings and decodes responses', async () => {
    const { client, calls } = createClient(() => json({ requests: [request] }));
    await expect(
      client.listApprovalRequests({ status: 'pending', taskId: 'task_1' }),
    ).resolves.toEqual([request]);
    expect(calls[0].url).toBe(
      'http://api.test/v1/approval-requests?status=pending&taskId=task_1',
    );

    const all = createClient(() => json({ requests: [] }));
    await all.client.listApprovalRequests();
    expect(all.calls[0].url).toBe('http://api.test/v1/approval-requests');
  });

  it('sends approval decisions to the encoded decision endpoint', async () => {
    const { client, calls } = createClient(() =>
      json({ request: { ...request, status: 'approved' } }),
    );
    const decided = await client.decideApprovalRequest('req/1', {
      decision: 'approved',
      decidedBy: 'alice',
      reason: 'looks good',
    });
    expect(decided.status).toBe('approved');
    expect(calls[0].url).toBe(
      'http://api.test/v1/approval-requests/req%2F1/decision',
    );
    expect(JSON.parse(calls[0].body ?? '{}')).toEqual({
      decision: 'approved',
      decidedBy: 'alice',
      reason: 'looks good',
    });
  });

  it('publishes with an optional approval id', async () => {
    const result = {
      pr: {
        prId: 'pr_1',
        headBranch: 'aitk/candidate',
        baseBranch: 'main',
        title: 'Draft',
        draft: true as const,
        createdAt: '2026-12-24T00:00:00.000Z',
      },
      auditEventId: 'evt_1',
    };
    const first = createClient(() => json(result));
    await expect(
      first.client.publishTask('task 1', { approvalId: 'appr_1' }),
    ).resolves.toEqual(result);
    expect(first.calls[0].url).toBe(
      'http://api.test/v1/tasks/task%201/publish',
    );
    expect(JSON.parse(first.calls[0].body ?? '{}')).toEqual({
      approvalId: 'appr_1',
    });

    const second = createClient(() => json(result));
    await second.client.publishTask('task_1');
    expect(JSON.parse(second.calls[0].body ?? '{}')).toEqual({});
  });

  it('queries audit and metrics for a project', async () => {
    const audit = createClient(() => json({ events: [] }));
    await audit.client.getAudit('p 1', 50);
    expect(audit.calls[0].url).toBe(
      'http://api.test/v1/audit?projectId=p%201&limit=50',
    );

    const metrics = createClient(() => json({ metrics: { total: 2 } }));
    await expect(metrics.client.getMetrics('p1')).resolves.toEqual({
      total: 2,
    });
    expect(metrics.calls[0].url).toBe(
      'http://api.test/v1/metrics?projectId=p1',
    );
  });

  it('throws typed API errors with status, code, and server message', async () => {
    const { client } = createClient(() =>
      json({ error: { code: 'conflict', message: 'candidate changed' } }, 409),
    );
    await expect(client.publishTask('task_1')).rejects.toMatchObject({
      name: 'AitkApiError',
      status: 409,
      code: 'conflict',
      message: 'candidate changed',
    });
  });

  it('falls back to the status text when an error body is not JSON', async () => {
    const { client } = createClient(
      () =>
        new Response('not json', { status: 502, statusText: 'Bad Gateway' }),
    );
    await expect(client.listTasks('p1')).rejects.toMatchObject({
      name: 'AitkApiError',
      status: 502,
      message: 'Bad Gateway',
    });
  });

  it('rejects successful responses without valid JSON', async () => {
    const { client } = createClient(
      () => new Response('not json', { status: 200 }),
    );
    await expect(client.listTasks('p1')).rejects.toBeInstanceOf(AitkApiError);
  });
});
