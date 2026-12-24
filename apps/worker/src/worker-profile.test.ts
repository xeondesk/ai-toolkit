import { describe, expect, it } from 'vitest';
import {
  detectLocalGpu,
  detectWorkerProfile,
  parseGpuEnv,
} from './worker-profile';

const linux = {
  platform: 'linux',
  arch: 'x64',
  cpuCount: 4,
  totalMemoryMb: 8192,
};

describe('worker profile detection (Phase 5 cross-platform / GPU)', () => {
  it('advertises platform, arch and isolation capabilities with a pool id', () => {
    const profile = detectWorkerProfile(
      {},
      { platformInfo: linux, isolation: 'git-worktree', gpu: { count: 0 } },
    );
    expect(profile).toMatchObject({
      os: 'linux',
      arch: 'x64',
      gpu: false,
      pool: 'linux-cpu',
      reservedFor: [],
      capabilities: ['arch:x64', 'os:linux', 'sandbox:git-worktree'],
      metadata: {
        os: 'linux',
        arch: 'x64',
        pool: 'linux-cpu',
        gpu: 'false',
        gpuCount: '0',
        cpuCount: '4',
        memoryMb: '8192',
        isolation: 'git-worktree',
      },
    });
  });

  it('reserves macOS, Windows and GPU pools unless general work is allowed', () => {
    const mac = detectWorkerProfile(
      {},
      {
        platformInfo: { platform: 'darwin', arch: 'arm64' },
        isolation: 'container',
        gpu: { count: 0 },
      },
    );
    expect(mac.pool).toBe('macos-cpu');
    expect(mac.capabilities).toContain('os:macos');
    expect(mac.reservedFor).toEqual(['os:macos']);

    const winGpu = detectWorkerProfile(
      {},
      {
        platformInfo: { platform: 'win32', arch: 'x64' },
        isolation: 'git-worktree',
        gpu: { count: 2, type: 'NVIDIA H100' },
      },
    );
    expect(winGpu.pool).toBe('windows-gpu');
    expect(winGpu.capabilities).toEqual(
      expect.arrayContaining([
        'os:windows',
        'arch:x64',
        'gpu',
        'gpu:nvidia-h100',
        'sandbox:git-worktree',
      ]),
    );
    expect(winGpu.metadata.gpu).toBe('true');
    expect(winGpu.metadata.gpuCount).toBe('2');
    expect(winGpu.metadata.gpuType).toBe('NVIDIA H100');
    expect(winGpu.reservedFor).toEqual(['gpu', 'os:windows']);

    const accepting = detectWorkerProfile(
      { AITK_WORKER_ACCEPT_GENERAL: '1' },
      {
        platformInfo: { platform: 'darwin', arch: 'arm64' },
        gpu: { count: 1 },
      },
    );
    expect(accepting.reservedFor).toEqual([]);
    expect(accepting.pool).toBe('macos-gpu');
  });

  it('merges explicit capabilities with aliases and detects group GPU', () => {
    const profile = detectWorkerProfile(
      { AITK_WORKER_CAPABILITIES: 'linux, gpu, x64, linux' },
      { platformInfo: { platform: 'linux', arch: 'arm64' }, gpu: { count: 0 } },
    );
    expect(profile.capabilities).toEqual([
      'arch:arm64',
      'arch:x64',
      'gpu',
      'os:linux',
    ]);
    expect(profile.gpu).toBe(true);
    expect(profile.pool).toBe('linux-gpu');
    expect(profile.reservedFor).toEqual(['gpu']);
  });

  it('parses GPU env overrides and probes the host only when unconfigured', async () => {
    expect(parseGpuEnv({})).toBeUndefined();
    expect(parseGpuEnv({ AITK_WORKER_GPU: '0' })).toEqual({ count: 0 });
    expect(
      parseGpuEnv({ AITK_WORKER_GPU_COUNT: '2', AITK_WORKER_GPU_TYPE: 'A100' }),
    ).toEqual({ count: 2, type: 'A100' });
    expect(parseGpuEnv({ AITK_WORKER_GPU_TYPE: 'cuda' })).toEqual({
      count: 1,
      type: 'cuda',
    });
    expect(() => parseGpuEnv({ AITK_WORKER_GPU_COUNT: '-1' })).toThrow(
      /non-negative integer/,
    );
    expect(() => parseGpuEnv({ AITK_WORKER_GPU: 'maybe' })).toThrow(
      /unsupported AITK_WORKER_GPU/,
    );

    let probed = 0;
    expect(
      await detectLocalGpu({ AITK_WORKER_GPU: '0' }, () => {
        probed += 1;
        return { count: 8 };
      }),
    ).toEqual({ count: 0 });
    expect(probed).toBe(0);
    expect(
      await detectLocalGpu({}, () => {
        probed += 1;
        return { count: 1, type: 'L4' };
      }),
    ).toEqual({ count: 1, type: 'L4' });
    expect(probed).toBe(1);
    expect(await detectLocalGpu({}, () => undefined)).toEqual({ count: 0 });
  });
});
