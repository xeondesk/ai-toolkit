import { describe, expect, it } from 'vitest';
import type { TaskSpec } from '@ai-toolkit/platform-contracts';
import type { WorkspacePort } from '@ai-toolkit/platform-sandbox';
import { createVerificationService, type CheckResultCache } from './index';

function memoryCache(): CheckResultCache & { size(): number } {
  const map = new Map<string, { value?: unknown }>();
  return {
    async get(key) {
      const k = `${JSON.stringify(key.inputs)}|${JSON.stringify(key.toolchain)}`;
      const hit = map.get(k);
      return hit ? { value: hit.value } : undefined;
    },
    async set(key, value) {
      const k = `${JSON.stringify(key.inputs)}|${JSON.stringify(key.toolchain)}`;
      map.set(k, { value });
      return {};
    },
    size: () => map.size,
  };
}

const task = (projectId = 'proj_1'): TaskSpec => ({
  schemaVersion: '1.0',
  taskId: 'task_1',
  projectId,
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'o',
    name: 'r',
    baseSha: 'base',
  },
  objective: 'obj',
  acceptanceCriteria: [],
  status: 'verifying',
  version: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

function workspace(execCalls: string[], treeSha = 'tree_1'): WorkspacePort {
  return {
    backend: 'git-worktree',
    root: '/tmp/ws',
    async exec(command: string) {
      execCalls.push(command);
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
      };
    },
    async readFile() {
      return '';
    },
    async writeFile() {},
    async listDir() {
      return [];
    },
    async applyPatch() {},
    async candidateIdentity() {
      return {
        baseSha: 'base',
        patchSha256: 'p',
        treeSha,
        changedPaths: ['a.txt'],
        patch: '',
      };
    },
    async destroy() {},
  };
}

const candidate = {
  patchSha256: 'p',
  treeSha: 'tree_1',
  changedPaths: ['a.txt'],
  artifactId: 'art_1',
};

const policy = {
  policyVersion: 'p1',
  checks: [
    { id: 'build', command: 'make', cacheable: true },
    { id: 'flaky', command: 'curl example.com' }, // not cacheable
  ],
};

describe('verification check cache', () => {
  it('serves cacheable check results on identical inputs and skips exec', async () => {
    const cache = memoryCache();
    const execCalls: string[] = [];
    const svc = createVerificationService({
      policy,
      cacheForTenant: () => cache,
    });
    const ws = workspace(execCalls);

    const first = await svc.verify({ task: task(), workspace: ws, candidate });
    const second = await svc.verify({ task: task(), workspace: ws, candidate });

    // 'make' ran once (cached on second verify); 'curl' runs every time.
    expect(execCalls.filter(c => c === 'make')).toHaveLength(1);
    expect(execCalls.filter(c => c === 'curl example.com')).toHaveLength(2);
    const build = second.checks.find(c => c.id === 'build');
    expect(build?.status).toBe('passed');
    expect(first.checks.find(c => c.id === 'build')?.status).toBe('passed');
  });

  it('misses when the candidate tree changes', async () => {
    const cache = memoryCache();
    const execCalls: string[] = [];
    const svc = createVerificationService({
      policy: { policyVersion: 'p1', checks: [policy.checks[0]] },
      cacheForTenant: () => cache,
    });
    const ws = workspace(execCalls);

    await svc.verify({ task: task(), workspace: ws, candidate });
    // Same workspace object but a *different* candidate tree → miss.
    const ws2 = workspace(execCalls, 'tree_2');
    await svc.verify({
      task: task(),
      workspace: ws2,
      candidate: { ...candidate, treeSha: 'tree_2' },
    });
    expect(execCalls).toHaveLength(2);
  });

  it('isolates tenants via the cacheForTenant resolver', async () => {
    const caches = new Map<string, ReturnType<typeof memoryCache>>();
    const execCalls: string[] = [];
    const svc = createVerificationService({
      policy: { policyVersion: 'p1', checks: [policy.checks[0]] },
      cacheForTenant: tenantId => {
        let c = caches.get(tenantId);
        if (!c) {
          c = memoryCache();
          caches.set(tenantId, c);
        }
        return c;
      },
    });
    const ws = workspace(execCalls);

    await svc.verify({ task: task('proj_a'), workspace: ws, candidate });
    await svc.verify({ task: task('proj_b'), workspace: ws, candidate });
    await svc.verify({ task: task('proj_a'), workspace: ws, candidate });

    // proj_a: miss+hit; proj_b: separate tenant → miss. 'make' execs twice.
    expect(execCalls).toHaveLength(2);
  });

  it('includes OS/arch and toolchain fingerprint in cache keys', async () => {
    const cache = memoryCache();
    const execCalls: string[] = [];
    const base = {
      policy: { policyVersion: 'p1', checks: [policy.checks[0]] },
      cacheForTenant: () => cache,
    };
    const linux = createVerificationService({
      ...base,
      toolchainFingerprint: {
        os: 'linux',
        arch: 'x64',
        isolation: 'container',
      },
    });
    const windows = createVerificationService({
      ...base,
      toolchainFingerprint: {
        os: 'win32',
        arch: 'x64',
        isolation: 'container',
      },
    });
    const gpu = createVerificationService({
      ...base,
      toolchainFingerprint: { os: 'linux', arch: 'x64', gpu: 'cuda' },
    });
    const ws = workspace(execCalls);

    await linux.verify({ task: task(), workspace: ws, candidate });
    await windows.verify({ task: task(), workspace: ws, candidate });
    await gpu.verify({ task: task(), workspace: ws, candidate });
    // Three distinct toolchain fingerprints → all misses.
    expect(execCalls.filter(c => c === 'make')).toHaveLength(3);

    // Same fingerprint hits the cache.
    await linux.verify({ task: task(), workspace: ws, candidate });
    expect(execCalls.filter(c => c === 'make')).toHaveLength(3);
  });

  it('does not cache when no resolver is configured', async () => {
    const execCalls: string[] = [];
    const svc = createVerificationService({ policy });
    const ws = workspace(execCalls);
    await svc.verify({ task: task(), workspace: ws, candidate });
    await svc.verify({ task: task(), workspace: ws, candidate });
    expect(execCalls.filter(c => c === 'make')).toHaveLength(2);
  });
});
