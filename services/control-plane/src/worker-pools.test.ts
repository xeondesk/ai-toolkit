import { describe, expect, it } from 'vitest';
import type { WorkerRecord } from './worker-registry';
import {
  matchWorkers,
  summarizeWorkerPools,
  workerPoolOf,
} from './worker-pools';

function worker(
  workerId: string,
  capabilities: string[],
  options: {
    health?: WorkerRecord['health'];
    metadata?: Record<string, string>;
  } = {},
): WorkerRecord {
  return {
    workerId,
    capabilities,
    state: options.health === 'draining' ? 'draining' : 'active',
    health: options.health ?? 'online',
    metadata: options.metadata ?? {},
    startedAt: '2026-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:01:00.000Z',
  };
}

describe('worker pools (Phase 5 cross-platform / GPU)', () => {
  it('derives pool identity from metadata and canonical capabilities', () => {
    expect(
      workerPoolOf(
        worker('w1', ['os:linux', 'arch:x64'], {
          metadata: { os: 'linux', gpu: 'false', pool: 'linux-cpu' },
        }),
      ),
    ).toMatchObject({
      pool: 'linux-cpu',
      os: 'linux',
      gpu: false,
      specialized: false,
    });

    // Legacy worker with no metadata still classifies from its capabilities.
    expect(workerPoolOf(worker('w2', ['gpu', 'linux']))).toMatchObject({
      pool: 'linux-gpu',
      os: 'linux',
      gpu: true,
      specialized: true,
    });
    expect(workerPoolOf(worker('w3', ['darwin']))).toMatchObject({
      pool: 'macos-cpu',
      os: 'macos',
      specialized: true,
    });
    expect(workerPoolOf(worker('w4', ['win32', 'gpu:cuda']))).toMatchObject({
      pool: 'windows-gpu',
      os: 'windows',
      gpu: true,
      specialized: true,
    });
  });

  it('summarizes pools with health counts and sorted capabilities', () => {
    const pools = summarizeWorkerPools([
      worker('linux-a', ['linux', 'arch:x64', 'sandbox:git-worktree']),
      worker('linux-b', ['os:linux', 'gpu'], {
        health: 'stale',
        metadata: { os: 'linux', gpu: 'true' },
      }),
      worker('mac-a', ['os:macos', 'arch:arm64'], {
        metadata: { os: 'macos' },
      }),
      worker('win-a', ['os:windows'], { health: 'draining' }),
    ]);

    expect(pools.map(p => p.pool)).toEqual([
      'linux-cpu',
      'linux-gpu',
      'macos-cpu',
      'windows-cpu',
    ]);
    const general = pools[0]!;
    expect(general.specialized).toBe(false);
    expect(general.workers).toEqual({
      total: 1,
      online: 1,
      stale: 0,
      draining: 0,
    });
    expect(general.capabilities).toEqual([
      'arch:x64',
      'os:linux',
      'sandbox:git-worktree',
    ]);
    const gpu = pools[1]!;
    expect(gpu.gpu).toBe(true);
    expect(gpu.specialized).toBe(true);
    expect(gpu.workers).toEqual({ total: 1, online: 0, stale: 1, draining: 0 });
    expect(pools[3]!.workers).toEqual({
      total: 1,
      online: 0,
      stale: 0,
      draining: 1,
    });
  });

  it('matches capabilities across aliases and prefers general pools', () => {
    const general = worker('linux-generic', ['os:linux', 'arch:x64']);
    const gpu = worker('linux-gpu', ['os:linux', 'gpu', 'gpu:cuda']);
    const mac = worker('mac-studio', ['os:macos', 'arch:arm64']);
    const stale = worker('linux-stale', ['os:linux'], { health: 'stale' });
    const all = [mac, gpu, general, stale];

    // Plain Linux requirement: online generic pool first, GPU second.
    expect(matchWorkers(all, ['linux']).map(w => w.workerId)).toEqual([
      'linux-generic',
      'linux-gpu',
    ]);
    // GPU requirement only matches GPU capacity, and stale workers are excluded.
    expect(matchWorkers(all, ['gpu']).map(w => w.workerId)).toEqual([
      'linux-gpu',
    ]);
    // Alias `macos` matches a worker advertising `os:macos`.
    expect(matchWorkers(all, ['macos']).map(w => w.workerId)).toEqual([
      'mac-studio',
    ]);
    // Unknown capability matches nothing.
    expect(matchWorkers(all, ['tpu'])).toEqual([]);
    // Stale workers can be included explicitly for diagnostics.
    expect(
      matchWorkers(all, ['linux'], { includeNonOnline: true }).map(
        w => w.workerId,
      ),
    ).toEqual(['linux-generic', 'linux-stale', 'linux-gpu']);
  });
});
