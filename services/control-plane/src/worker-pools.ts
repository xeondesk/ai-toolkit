import {
  GPU_CAPABILITY,
  canonicalizeCapabilities,
  inferWorkerPool,
  normalizeWorkerOs,
  requiredCapabilitiesSatisfied,
  type WorkerOs,
} from '@ai-toolkit/platform-contracts';
import type { WorkerRecord } from './worker-registry';

/**
 * Worker pools (blueprint `05` §3, roadmap Phase 5): groups registered
 * workers by platform + GPU profile (`linux-cpu`, `linux-gpu`, `macos-cpu`,
 * `windows-cpu`) so operators can see pool health and the scheduler can
 * prefer general capacity before specialized macOS/Windows/GPU pools.
 */

export interface WorkerPoolSummary {
  pool: string;
  os?: string;
  gpu: boolean;
  /** True for specialized pools (GPU / macOS / Windows). */
  specialized: boolean;
  capabilities: string[];
  workers: {
    total: number;
    online: number;
    stale: number;
    draining: number;
  };
  workerIds: string[];
}

export interface WorkerPoolInfo {
  pool: string;
  os?: string;
  gpu: boolean;
  specialized: boolean;
}

function capabilityOs(capabilities: readonly string[]): WorkerOs | undefined {
  for (const capability of capabilities) {
    if (capability.startsWith('os:')) {
      const os = normalizeWorkerOs(capability);
      if (os) return os;
    }
  }
  return undefined;
}

function capabilityGpu(capabilities: readonly string[]): boolean {
  return capabilities.some(
    c => c === GPU_CAPABILITY || c.startsWith(`${GPU_CAPABILITY}:`),
  );
}

/** Derives the pool identity for one worker record (metadata wins over caps). */
export function workerPoolOf(record: WorkerRecord): WorkerPoolInfo {
  const canonical = canonicalizeCapabilities(record.capabilities);
  const os =
    (record.metadata.os ? normalizeWorkerOs(record.metadata.os) : undefined) ??
    capabilityOs(canonical);
  const gpu =
    record.metadata.gpu === 'true' ||
    capabilityGpu(canonical) ||
    record.metadata.pool?.endsWith('-gpu') === true;
  const pool =
    record.metadata.pool ??
    inferWorkerPool({ platform: os, gpu, capabilities: canonical });
  const specialized = gpu || os === 'macos' || os === 'windows';
  return { pool, os, gpu, specialized };
}

export function summarizeWorkerPools(
  workers: readonly WorkerRecord[],
): WorkerPoolSummary[] {
  const byPool = new Map<
    string,
    WorkerPoolSummary & { capabilitySet: Set<string> }
  >();
  for (const worker of workers) {
    const info = workerPoolOf(worker);
    let summary = byPool.get(info.pool);
    if (!summary) {
      summary = {
        pool: info.pool,
        os: info.os,
        gpu: info.gpu,
        specialized: info.specialized,
        capabilities: [],
        workers: { total: 0, online: 0, stale: 0, draining: 0 },
        workerIds: [],
        capabilitySet: new Set(),
      };
      byPool.set(info.pool, summary);
    }
    summary.workers.total += 1;
    if (
      worker.health === 'online' ||
      worker.health === 'stale' ||
      worker.health === 'draining'
    ) {
      summary.workers[worker.health] += 1;
    }
    summary.workerIds.push(worker.workerId);
    for (const capability of canonicalizeCapabilities(worker.capabilities)) {
      summary.capabilitySet.add(capability);
    }
  }
  return [...byPool.values()]
    .map(({ capabilitySet, ...summary }) => ({
      ...summary,
      capabilities: [...capabilitySet].sort(),
      workerIds: [...summary.workerIds].sort(),
    }))
    .sort((a, b) => {
      // General pools first, then pool id — mirrors scheduling preference.
      if (a.specialized !== b.specialized) return a.specialized ? 1 : -1;
      return a.pool.localeCompare(b.pool);
    });
}

/**
 * Selects online workers whose capabilities satisfy the requirement set.
 * General pools are returned before specialized pools so callers that need
 * only one worker prefer low-cost capacity; within a group sorted by id.
 */
export function matchWorkers(
  workers: readonly WorkerRecord[],
  requiredCapabilities: readonly string[] = [],
  options: { includeNonOnline?: boolean } = {},
): WorkerRecord[] {
  return workers
    .filter(worker => options.includeNonOnline || worker.health === 'online')
    .filter(worker =>
      requiredCapabilitiesSatisfied(worker.capabilities, requiredCapabilities),
    )
    .map((worker, index) => ({ worker, index, info: workerPoolOf(worker) }))
    .sort((a, b) => {
      if (a.info.specialized !== b.info.specialized) {
        return a.info.specialized ? 1 : -1;
      }
      if (a.info.pool !== b.info.pool)
        return a.info.pool.localeCompare(b.info.pool);
      return a.index - b.index;
    })
    .map(entry => entry.worker);
}
