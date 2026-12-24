import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { SubmitTaskRequest } from '@ai-toolkit/platform-contracts';
import {
  createModelsFromEnv,
  createVerificationFromEnv,
  createWorkerFromEnv,
  createWorkspaceBackendFromEnv,
  repositoryPathForFromEnv,
} from './compose';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'aitk-app-worker-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

describe('createModelsFromEnv', () => {
  it('defaults to the fake model when no provider is configured', () => {
    const models = createModelsFromEnv({});
    expect(Object.keys(models.models)).toEqual(['fake:test-model']);
    expect(models.router.list()[0]?.modelRef).toBe('fake:test-model');
  });

  it('rejects a real provider without an API key', () => {
    expect(() =>
      createModelsFromEnv({ AITK_MODEL_PROVIDER: 'openai' }),
    ).toThrow(/OPENAI_API_KEY/);
  });

  it('rejects unsupported providers', () => {
    expect(() =>
      createModelsFromEnv({
        AITK_MODEL_PROVIDER: 'bedrock',
        AITK_MODEL_ID: 'x',
      }),
    ).toThrow(/unsupported/);
  });

  it('accepts AITK_-prefixed or provider-standard API keys', () => {
    const a = createModelsFromEnv({
      AITK_MODEL_PROVIDER: 'openai',
      AITK_MODEL_ID: 'gpt-4o',
      AITK_OPENAI_API_KEY: 'sk-test',
    });
    expect(Object.keys(a.models)).toEqual(['openai:gpt-4o']);
    const b = createModelsFromEnv({
      AITK_MODEL_PROVIDER: 'anthropic',
      AITK_MODEL_ID: 'claude-sonnet-4-5',
      ANTHROPIC_API_KEY: 'sk-ant-test',
    });
    expect(Object.keys(b.models)).toEqual(['anthropic:claude-sonnet-4-5']);
  });
});

describe('repositoryPathForFromEnv', () => {
  it('returns undefined without repository env', () => {
    expect(repositoryPathForFromEnv({})).toBeUndefined();
  });

  it('maps repositoryId via AITK_REPOSITORY_PATHS, falling back to root', () => {
    const byId = repositoryPathForFromEnv({
      AITK_REPOSITORY_PATHS: JSON.stringify({ repo_a: '/repos/a' }),
      AITK_REPOSITORY_ROOT: '/repos/root',
    })!;
    expect(byId({ repository: { repositoryId: 'repo_a' } } as never)).toBe(
      '/repos/a',
    );
    expect(byId({ repository: { repositoryId: 'repo_b' } } as never)).toBe(
      '/repos/root',
    );
  });
});

describe('createWorkspaceBackendFromEnv', () => {
  it('selects the git worktree backend by default', async () => {
    const { repo, sha } = makeRepo();
    const wsDir = mkdtempSync(join(tmpdir(), 'aitk-ws-test-'));
    dirs.push(wsDir);
    const { backend, isolation } = createWorkspaceBackendFromEnv({
      AITK_WORKSPACES_DIR: wsDir,
    });
    expect(isolation).toBe('git-worktree');
    const port = await backend.create({
      workspaceId: 'ws_default',
      repositoryPath: repo,
      baseSha: sha,
    });
    expect(port.backend).toBe('git-worktree');
    await port.destroy();
  });

  it('selects the container backend with explicit isolation settings', async () => {
    const { repo, sha } = makeRepo();
    const wsDir = mkdtempSync(join(tmpdir(), 'aitk-ws-container-'));
    dirs.push(wsDir);
    const { backend, isolation } = createWorkspaceBackendFromEnv({
      AITK_WORKSPACE_BACKEND: 'container',
      AITK_WORKSPACES_DIR: wsDir,
      AITK_WORKSPACE_IMAGE: 'alpine:3.20',
      AITK_CONTAINER_NETWORK: 'none',
      AITK_CONTAINER_MEMORY_MB: '256',
      AITK_CONTAINER_CPUS: '2',
    });
    expect(isolation).toBe('container');
    const port = await backend.create({
      workspaceId: 'ws_container',
      repositoryPath: repo,
      baseSha: sha,
    });
    expect(port.backend).toBe('container');
    expect(port.root).toContain('ws_container');

    // Verify the isolation flags passed to docker without requiring a daemon.
    const bin = mkdtempSync(join(tmpdir(), 'aitk-fake-docker-'));
    dirs.push(bin);
    const argsFile = join(bin, 'docker-args.txt');
    writeFileSync(
      join(bin, 'docker'),
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "${argsFile}"\n`,
      { mode: 0o755 },
    );
    const beforePath = process.env.PATH;
    process.env.PATH = `${bin}:${beforePath ?? ''}`;
    try {
      const result = await port.exec('echo hi');
      expect(result.exitCode).toBe(0);
      const args = readFileSync(argsFile, 'utf8').split('\n');
      expect(args).toContain('--network');
      expect(args[args.indexOf('--network') + 1]).toBe('none');
      expect(args).toContain('--read-only');
      expect(args).toContain('--tmpfs');
      expect(args[args.indexOf('--tmpfs') + 1]).toBe('/tmp');
      expect(args).toContain('--memory');
      expect(args[args.indexOf('--memory') + 1]).toBe('256m');
      expect(args).toContain('--cpus');
      expect(args[args.indexOf('--cpus') + 1]).toBe('2');
      expect(args).toContain(`${port.root}:/workspace`);
    } finally {
      process.env.PATH = beforePath;
      await port.destroy();
    }
  });

  it('fails closed on unknown backend or network policy', () => {
    expect(() =>
      createWorkspaceBackendFromEnv({ AITK_WORKSPACE_BACKEND: 'host' }),
    ).toThrow(/unsupported AITK_WORKSPACE_BACKEND/);
    expect(() =>
      createWorkspaceBackendFromEnv({
        AITK_WORKSPACE_BACKEND: 'container',
        AITK_CONTAINER_NETWORK: 'host',
      }),
    ).toThrow(/unsupported AITK_CONTAINER_NETWORK/);
  });
});

describe('createWorkerFromEnv', () => {
  it('polls a submitted task to verified in in-memory dev mode', async () => {
    const { repo, sha } = makeRepo();
    const composition = await createWorkerFromEnv({
      AITK_REPOSITORY_ROOT: repo,
      AITK_WORKER_ACCEPT_GENERAL: '1',
      AITK_WORKER_GPU: '0',
    });
    try {
      expect(composition.durable).toBe(false);
      expect(composition.isolation).toBe('git-worktree');
      const request: SubmitTaskRequest = {
        schemaVersion: '1.0',
        projectId: 'proj_1',
        repository: {
          repositoryId: 'repo_1',
          provider: 'github',
          owner: 'o',
          name: 'r',
          baseSha: sha,
        },
        objective: 'add a greeting function',
        acceptanceCriteria: [
          {
            id: 'ac1',
            description: 'greeting exists',
            verification: 'unit_test',
          },
        ],
      };
      const { task } = await composition.controlPlane.submitTask(request);
      expect(await composition.poller.pollOnce()).toBe(1);

      // Wait for the async runTask to reach a terminal status.
      let status = '';
      for (let i = 0; i < 200; i++) {
        const stored = await composition.controlPlane.getTask(task.taskId);
        status = stored?.task.status ?? '';
        if (['verified', 'failed', 'cancelled', 'completed'].includes(status)) {
          break;
        }
        await new Promise(r => setTimeout(r, 50));
      }
      expect(status).toBe('verified');
    } finally {
      await composition.close();
    }
  });

  it('exposes the configured workspace isolation backend', async () => {
    const composition = await createWorkerFromEnv({
      AITK_WORKSPACE_BACKEND: 'container',
      AITK_WORKER_GPU: '0',
    });
    try {
      expect(composition.isolation).toBe('container');
    } finally {
      await composition.close();
    }
  });

  it('registers its worker identity and capabilities, then drains on close', async () => {
    const composition = await createWorkerFromEnv({
      AITK_WORKER_ID: 'worker_under_test',
      AITK_WORKER_CAPABILITIES: 'linux, gpu, linux',
      AITK_WORKER_VERSION: '1.4.0',
      AITK_WORKER_GPU: '0',
    });
    try {
      expect(composition.workerId).toBe('worker_under_test');
      // Explicit caps merge with auto-detected platform/arch/isolation caps.
      expect(composition.capabilities).toEqual(
        expect.arrayContaining([
          'os:linux',
          'gpu',
          'sandbox:git-worktree',
          `arch:${process.arch}`,
        ]),
      );
      expect(composition.pool).toContain('linux-gpu');
      expect(composition.reservedFor).toContain('gpu');
      const workers = await composition.controlPlane.listWorkers();
      expect(workers).toHaveLength(1);
      expect(workers[0]).toMatchObject({
        workerId: 'worker_under_test',
        capabilities: composition.capabilities,
        version: '1.4.0',
        state: 'active',
        health: 'online',
        metadata: expect.objectContaining({
          os: 'linux',
          pool: expect.stringContaining('linux-gpu'),
        }),
      });
      const pools = await composition.controlPlane.listWorkerPools();
      expect(pools).toHaveLength(1);
      expect(pools[0]).toMatchObject({
        pool: composition.pool,
        gpu: true,
        specialized: true,
        workers: { total: 1, online: 1, stale: 0, draining: 0 },
      });
    } finally {
      await composition.close();
    }
    const drained = await composition.controlPlane.listWorkers();
    expect(drained.find(w => w.workerId === 'worker_under_test')?.health).toBe(
      'draining',
    );
  });

  it('generates a worker identity when AITK_WORKER_ID is unset', async () => {
    const composition = await createWorkerFromEnv({ AITK_WORKER_GPU: '0' });
    try {
      expect(composition.workerId).toMatch(/^worker_/);
      const workers = await composition.controlPlane.listWorkers();
      expect(workers.map(w => w.workerId)).toContain(composition.workerId);
    } finally {
      await composition.close();
    }
  });

  it('fails closed on an invalid heartbeat interval', async () => {
    await expect(
      createWorkerFromEnv({ AITK_WORKER_HEARTBEAT_MS: '0' }),
    ).rejects.toThrow(/AITK_WORKER_HEARTBEAT_MS/);
    await expect(
      createWorkerFromEnv({ AITK_WORKER_HEARTBEAT_MS: 'soon' }),
    ).rejects.toThrow(/AITK_WORKER_HEARTBEAT_MS/);
  });

  it('validates the toolchain fingerprint env and accepts valid JSON', async () => {
    await expect(
      createVerificationFromEnv({
        AITK_TOOLCHAIN_FINGERPRINT: 'not-json',
      }),
    ).rejects.toThrow();
    await expect(
      createVerificationFromEnv({
        AITK_TOOLCHAIN_FINGERPRINT: '{"os":123}',
      }),
    ).rejects.toThrow(/JSON object of string values/);
    const verification = await createVerificationFromEnv({
      AITK_TOOLCHAIN_FINGERPRINT: '{"toolchain":"node-22","gpu":"cuda-12"}',
    });
    expect(verification.publicKeyPem()).toContain('BEGIN PUBLIC KEY');
  });

  it.skipIf(!process.env.DATABASE_URL)(
    'drives a task through the durable Postgres stack',
    async () => {
      // Tenant rows the tasks FK requires (same seeding as control-plane pg tests).
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      await pool.query(
        `insert into organizations (id, name) values ('org_w', 'worker test')
         on conflict (id) do nothing`,
      );
      await pool.query(
        `insert into projects (id, organization_id, name)
         values ('proj_w', 'org_w', 'worker project') on conflict (id) do nothing`,
      );
      await pool.query(
        `insert into repositories (id, project_id, provider, external_id)
         values ('repo_w', 'proj_w', 'github', 'o/r') on conflict (id) do nothing`,
      );
      // The poller claims the oldest `submitted` task globally — remove
      // leftovers from prior runs so this test's task is the only candidate.
      // Deletes follow FK order (children before parents).
      await pool.query('delete from workflow_step_attempts');
      await pool.query('delete from tool_invocations');
      await pool.query('delete from agent_runs');
      await pool.query('delete from task_steps');
      await pool.query('delete from task_runs');
      await pool.query('delete from evidence_items');
      await pool.query('delete from verifications');
      await pool.query("delete from artifacts where task_id like 'task_%'");
      await pool.query("delete from approvals where task_id like 'task_%'");
      await pool.query(
        "delete from approval_requests where task_id like 'task_%'",
      );
      await pool.query("delete from task_plans where task_id like 'task_%'");
      await pool.query("delete from task_events where task_id like 'task_%'");
      await pool.query(
        "delete from outbox_events where aggregate_id like 'task_%'",
      );
      await pool.query("delete from tasks where id like 'task_%'");
      const { repo, sha } = makeRepo();
      const composition = await createWorkerFromEnv({
        DATABASE_URL: process.env.DATABASE_URL,
        AITK_REPOSITORY_ROOT: repo,
        AITK_WORKER_ID: 'test-worker',
        AITK_WORKER_ACCEPT_GENERAL: '1',
        AITK_WORKER_GPU: '0',
      });
      try {
        expect(composition.durable).toBe(true);
        const request: SubmitTaskRequest = {
          schemaVersion: '1.0',
          projectId: 'proj_w',
          repository: {
            repositoryId: 'repo_w',
            provider: 'github',
            owner: 'o',
            name: 'r',
            baseSha: sha,
          },
          objective: 'durable smoke',
          acceptanceCriteria: [
            {
              id: 'ac1',
              description: 'done',
              verification: 'unit_test',
            },
          ],
        };
        const { task } = await composition.controlPlane.submitTask(request);
        expect(await composition.poller.pollOnce()).toBe(1);

        let status = '';
        for (let i = 0; i < 400; i++) {
          const stored = await composition.controlPlane.getTask(task.taskId);
          status = stored?.task.status ?? '';
          if (
            ['verified', 'failed', 'cancelled', 'completed'].includes(status)
          ) {
            break;
          }
          await new Promise(r => setTimeout(r, 50));
        }
        expect(status).toBe('verified');
      } finally {
        await composition.close();
        await pool.end();
      }
    },
    30_000,
  );
});
