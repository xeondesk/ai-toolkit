import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createConsoleServer } from './index';

const servers: Server[] = [];

async function listen(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      s =>
        new Promise<void>((resolve, reject) => {
          s.close(e => (e ? reject(e) : resolve()));
        }),
    ),
  );
});

describe('console server', () => {
  it('serves the single-page UI at /', async () => {
    const url = await listen(createConsoleServer());
    const res = await fetch(`${url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const body = await res.text();
    expect(body).toContain('AI Toolkit Console');
    expect(body).toContain('/v1/approval-requests/');
  });

  it('serves the project policy and usage report panels', async () => {
    const url = await listen(createConsoleServer());
    const body = await (await fetch(`${url}/`)).text();
    expect(body).toContain('Project policies');
    expect(body).toContain('Usage report');
    expect(body).toContain('/v1/policies?projectId=');
    expect(body).toContain('/v1/usage?projectId=');
    expect(body).toContain('pol-save');
    expect(body).toContain('showUsage');
  });

  it('renders the task trace panel for a selected task', async () => {
    const url = await listen(createConsoleServer());
    const body = await (await fetch(`${url}/`)).text();
    expect(body).toContain('Task trace');
    expect(body).toContain('/trace?projectId=');
    expect(body).toContain('renderTrace');
  });

  it('proxies /v1/* to the configured API', async () => {
    const api = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
    const apiUrl = await listen(api);
    const url = await listen(createConsoleServer({ apiUrl }));

    const res = await fetch(`${url}/v1/tasks?projectId=p1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; url: string };
    expect(body).toEqual({ ok: true, url: '/v1/tasks?projectId=p1' });
  });

  it('forwards the configured bearer token and POST bodies', async () => {
    let seenAuth: string | undefined;
    let seenBody = '';
    const api = createServer((req, res) => {
      seenAuth = req.headers.authorization;
      req.on('data', c => (seenBody += c));
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    const apiUrl = await listen(api);
    const url = await listen(
      createConsoleServer({ apiUrl, token: 'secret-token' }),
    );

    const res = await fetch(`${url}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(res.status).toBe(201);
    expect(seenAuth).toBe('Bearer secret-token');
    expect(JSON.parse(seenBody)).toEqual({ hello: 'world' });
  });

  it('returns 502 when the API is unreachable', async () => {
    // Port 1 is never listening.
    const url = await listen(
      createConsoleServer({ apiUrl: 'http://127.0.0.1:1' }),
    );
    const res = await fetch(`${url}/v1/tasks?projectId=p1`);
    expect(res.status).toBe(502);
  });

  it('returns 404 for unknown non-API routes', async () => {
    const url = await listen(createConsoleServer());
    const res = await fetch(`${url}/nope`);
    expect(res.status).toBe(404);
  });
});
