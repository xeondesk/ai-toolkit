import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './index';

interface RecordedRequest {
  method: string;
  url: string;
  body: unknown;
  authorization?: string;
}

type Responder = (
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  record: RecordedRequest,
) => void;

let requests: RecordedRequest[] = [];
let responder: Responder;
let server: ReturnType<typeof createServer>;
let url: string;
let logs: string[];
const previousUrl = process.env.AITK_API_URL;
const previousToken = process.env.AITK_API_TOKEN;

beforeEach(async () => {
  requests = [];
  logs = [];
  responder = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  };
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      const record: RecordedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        body: raw ? JSON.parse(raw) : undefined,
        authorization: req.headers.authorization,
      };
      requests.push(record);
      responder(req, res, raw, record);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.AITK_API_URL = url;
  process.env.AITK_API_TOKEN = 'test-token';
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousUrl === undefined) delete process.env.AITK_API_URL;
  else process.env.AITK_API_URL = previousUrl;
  if (previousToken === undefined) delete process.env.AITK_API_TOKEN;
  else process.env.AITK_API_TOKEN = previousToken;
  await new Promise<void>((resolve, reject) =>
    server.close(err => (err ? reject(err) : resolve())),
  );
});

function send(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

describe('aitk CLI grammar parity', () => {
  it('documents the blueprint grammar in --help', async () => {
    expect(await runCli(['--help'])).toBe(0);
    const help = logs.join('\n');
    for (const command of [
      'aitk task logs',
      'aitk artifact inspect',
      'aitk verify',
      'aitk review',
      'aitk pr create',
      'aitk approvals approve',
      'aitk worker status',
    ]) {
      expect(help).toContain(command);
    }
  });

  it('prints a task trace tree and supports --json', async () => {
    const trace = {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      taskId: 'task_1',
      root: {
        spanId: '00f067aa0ba902b7',
        kind: 'task',
        name: 'task task_1',
        status: 'verified',
        durationMs: 120,
        children: [
          {
            spanId: '1111111111111111',
            kind: 'plan',
            name: 'plan plan_1',
            status: 'completed',
            children: [
              {
                spanId: '2222222222222222',
                kind: 'agent-run',
                name: 'implementer (implement)',
                status: 'completed',
                durationMs: 100,
                children: [],
              },
            ],
          },
        ],
      },
      summary: {
        spanCount: 3,
        durationMs: 120,
        usage: {
          modelCalls: 2,
          toolCalls: 1,
          inputTokens: 100,
          outputTokens: 50,
          costMicros: 25,
        },
      },
    };
    responder = (_req, res) => send(res, 200, { trace });

    expect(
      await runCli(['task', 'trace', 'task_1', '--project', 'proj_1']),
    ).toBe(0);
    expect(requests[0]!.url).toBe('/v1/tasks/task_1/trace?projectId=proj_1');
    const text = logs.join('\n');
    expect(text).toContain(
      'trace 4bf92f3577b34da6a3ce929d0e0e4736 (task task_1)',
    );
    expect(text).toContain('task task task_1 [verified] 120ms');
    expect(text).toContain(
      'agent-run implementer (implement) [completed] 100ms',
    );
    expect(text).toContain(
      'summary: 3 spans, 120ms, 2 model calls, 1 tool calls',
    );

    logs = [];
    expect(
      await runCli([
        'task',
        'trace',
        'task_1',
        '--project',
        'proj_1',
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(logs.join('\n'))).toMatchObject({
      traceId: trace.traceId,
      summary: { spanCount: 3 },
    });
  });

  it('inspects a single artifact via the artifact-detail endpoint', async () => {
    responder = (_req, res) =>
      send(res, 200, {
        artifact: {
          artifactId: 'art_1',
          taskId: 'task_1',
          kind: 'verification-manifest',
          content: '{"verification":{"status":"verified"}}',
        },
      });
    expect(
      await runCli([
        'artifact',
        'inspect',
        'art_1',
        '--task',
        'task_1',
        '--json',
      ]),
    ).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toBe('/v1/tasks/task_1/artifacts/art_1');
    expect(requests[0]!.authorization).toBe('Bearer test-token');
    expect(JSON.parse(logs.join('\n'))).toMatchObject({
      artifact: { artifactId: 'art_1' },
    });
  });

  it('resolves verification and review evidence through the detail endpoint', async () => {
    const manifest = { verification: { status: 'verified' } };
    const review = { disposition: 'approve', reviewerRole: 'reviewer' };
    responder = (req, res) => {
      if (req.url === '/v1/tasks/task_1/artifacts') {
        return send(res, 200, {
          artifacts: [
            { artifactId: 'art_old', kind: 'verification-manifest' },
            { artifactId: 'art_manifest', kind: 'verification-manifest' },
            { artifactId: 'art_review', kind: 'agent-review' },
          ],
        });
      }
      if (req.url === '/v1/tasks/task_1/artifacts/art_manifest') {
        return send(res, 200, {
          artifact: {
            artifactId: 'art_manifest',
            kind: 'verification-manifest',
            content: JSON.stringify(manifest),
          },
        });
      }
      if (req.url === '/v1/tasks/task_1/artifacts/art_review') {
        return send(res, 200, {
          artifact: {
            artifactId: 'art_review',
            kind: 'agent-review',
            content: JSON.stringify(review),
          },
        });
      }
      return send(res, 404, { error: { message: 'not found' } });
    };

    expect(await runCli(['verify', 'task_1', '--json'])).toBe(0);
    expect(JSON.parse(logs.join('\n'))).toEqual(manifest);
    logs = [];

    expect(await runCli(['review', 'task_1', '--json'])).toBe(0);
    expect(JSON.parse(logs.join('\n'))).toEqual(review);
    expect(requests.map(r => r.url)).toContain(
      '/v1/tasks/task_1/artifacts/art_manifest',
    );
    expect(requests.map(r => r.url)).toContain(
      '/v1/tasks/task_1/artifacts/art_review',
    );
  });

  it('streams task events with --follow until the stream ends', async () => {
    responder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'event: task.submitted\ndata: {"eventType":"task.submitted"}\n\n',
      );
      res.write(': ping\n\n');
      res.write('event: end\ndata: {}\n\n');
      res.end();
    };
    expect(await runCli(['task', 'logs', 'task_1', '--follow'])).toBe(0);
    expect(requests[0]!.url).toBe('/v1/tasks/task_1/events/stream');
    expect(logs).toEqual(['{"eventType":"task.submitted"}']);
  });

  it('prints the worker inventory via aitk worker status', async () => {
    responder = (_req, res) =>
      send(res, 200, {
        workers: [
          {
            workerId: 'worker_1',
            capabilities: ['linux'],
            state: 'active',
            health: 'online',
          },
        ],
      });
    expect(await runCli(['worker', 'status', '--json'])).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toBe('/v1/workers');
    expect(requests[0]!.authorization).toBe('Bearer test-token');
    expect(JSON.parse(logs.join('\n'))).toMatchObject({
      workers: [{ workerId: 'worker_1', health: 'online' }],
    });
    await expect(runCli(['worker', 'bogus'])).rejects.toThrow(
      'unknown worker subcommand',
    );
  });

  it('queries the architecture explorer via aitk architecture', async () => {
    responder = (_req, res) => send(res, 200, { ok: true });

    expect(
      await runCli(['architecture', 'list', '--project', 'proj_1', '--json']),
    ).toBe(0);
    expect(requests.at(-1)!.method).toBe('GET');
    expect(requests.at(-1)!.url).toBe('/v1/architecture?projectId=proj_1');

    expect(
      await runCli([
        'architecture',
        'graph',
        '--project',
        'proj_1',
        '--repository',
        'repo_arch',
        '--json',
      ]),
    ).toBe(0);
    expect(requests.at(-1)!.url).toBe(
      '/v1/architecture/graph?projectId=proj_1&repositoryId=repo_arch',
    );

    expect(
      await runCli([
        'architecture',
        'impact',
        '--project',
        'proj_1',
        '--repository',
        'repo_arch',
        '--paths',
        'src/a.ts,src/b.ts',
        '--json',
      ]),
    ).toBe(0);
    expect(requests.at(-1)!.url).toBe(
      '/v1/architecture/impact?projectId=proj_1&repositoryId=repo_arch&paths=src%2Fa.ts%2Csrc%2Fb.ts',
    );

    await expect(runCli(['architecture', 'bogus'])).rejects.toThrow(
      'unknown architecture subcommand',
    );
    await expect(runCli(['architecture', 'list'])).rejects.toThrow(
      'missing required flag --project',
    );
  });

  it('publishes draft PRs only and maps approval approve/reject to decisions', async () => {
    responder = (_req, res) => send(res, 200, { ok: true });
    await expect(runCli(['pr', 'create', 'task_1'])).rejects.toThrow(
      'requires --draft',
    );
    expect(requests).toHaveLength(0);

    expect(await runCli(['pr', 'create', 'task_1', '--draft', '--json'])).toBe(
      0,
    );
    expect(requests[0]!.url).toBe('/v1/tasks/task_1/publish');
    expect(requests[0]!.method).toBe('POST');

    expect(
      await runCli([
        'approvals',
        'approve',
        'apr_1',
        '--by',
        'alice',
        '--json',
      ]),
    ).toBe(0);
    expect(requests[1]!.url).toBe('/v1/approval-requests/apr_1/decision');
    expect(requests[1]!.body).toMatchObject({
      decision: 'approved',
      decidedBy: 'alice',
    });

    expect(
      await runCli([
        'approvals',
        'reject',
        'apr_1',
        '--by',
        'bob',
        '--reason',
        'nope',
        '--json',
      ]),
    ).toBe(0);
    expect(requests[2]!.body).toMatchObject({
      decision: 'rejected',
      decidedBy: 'bob',
      reason: 'nope',
    });
  });

  it('manages project policies and reads usage and worker pools', async () => {
    responder = (_req, res) => send(res, 200, { ok: true });

    expect(await runCli(['--help'])).toBe(0);
    const help = logs.join('\n');
    for (const command of [
      'aitk usage',
      'aitk policy show',
      'aitk policy set',
      'aitk policy clear',
      'aitk worker pools',
    ]) {
      expect(help).toContain(command);
    }
    requests = [];

    expect(
      await runCli(['policy', 'show', '--project', 'proj_1', '--json']),
    ).toBe(0);
    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toBe('/v1/policies?projectId=proj_1');

    expect(
      await runCli([
        'policy',
        'set',
        '--project',
        'proj_1',
        '--allowed-providers',
        'openai, local',
        '--allowed-network-policies',
        'deny_by_default',
        '--required-capabilities',
        'os:linux,gpu',
        '--require-approval',
        '--max-task-cost-micros',
        '5000',
        '--max-task-deadline-seconds',
        '120',
        '--max-concurrent-tasks',
        '2',
        '--quota-window',
        'day',
        '--quota-max-tasks',
        '10',
        '--quota-max-compute-minutes',
        '90',
        '--quota-max-tokens',
        '100000',
        '--quota-max-model-spend-micros',
        '50000',
        '--by',
        'alice',
        '--json',
      ]),
    ).toBe(0);
    expect(requests[1]!.method).toBe('PUT');
    expect(requests[1]!.url).toBe('/v1/policies?projectId=proj_1');
    expect(requests[1]!.body).toEqual({
      allowedProviders: ['openai', 'local'],
      allowedNetworkPolicies: ['deny_by_default'],
      requiredWorkerCapabilities: ['os:linux', 'gpu'],
      requirePublicationApproval: true,
      maxTaskCostMicros: 5000,
      maxTaskDeadlineSeconds: 120,
      maxConcurrentTasks: 2,
      quota: {
        window: 'day',
        maxTasks: 10,
        maxComputeMinutes: 90,
        maxTokens: 100000,
        maxModelSpendMicros: 50000,
      },
      updatedBy: 'alice',
    });

    await expect(
      runCli(['policy', 'set', '--project', 'proj_1']),
    ).rejects.toThrow('policy set requires --file or policy flags');
    await expect(
      runCli(['policy', 'bogus', '--project', 'proj_1']),
    ).rejects.toThrow('unknown policy subcommand');

    const beforeClear = requests.length;
    expect(
      await runCli(['policy', 'clear', '--project', 'proj_1', '--json']),
    ).toBe(0);
    expect(requests[beforeClear]!.method).toBe('DELETE');
    expect(requests[beforeClear]!.url).toBe('/v1/policies?projectId=proj_1');

    expect(
      await runCli([
        'usage',
        '--project',
        'proj_1',
        '--since',
        '2026-06-01T00:00:00.000Z',
        '--json',
      ]),
    ).toBe(0);
    expect(requests.at(-1)!.url).toBe(
      '/v1/usage?projectId=proj_1&since=2026-06-01T00%3A00%3A00.000Z',
    );

    expect(await runCli(['worker', 'pools', '--json'])).toBe(0);
    expect(requests.at(-1)!.url).toBe('/v1/worker-pools');
    expect(await runCli(['worker', 'status', '--json'])).toBe(0);
    expect(requests.at(-1)!.url).toBe('/v1/workers');
  });
});
