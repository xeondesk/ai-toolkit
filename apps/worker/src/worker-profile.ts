import { execFile } from 'node:child_process';
import os from 'node:os';
import {
  GPU_CAPABILITY,
  canonicalizeCapabilities,
  canonicalizeCapability,
  inferWorkerPool,
  normalizeWorkerOs,
  reservedCapabilitiesFor,
} from '@ai-toolkit/platform-contracts';

/**
 * Worker identity profile (blueprint `05` §2–3, roadmap Phase 5): derives the
 * advertised capability set, pool id, resource metadata and reservation from
 * the host platform + optional GPU probe. Workers on Linux/macOS/Windows and
 * GPU hosts advertise canonical capabilities so the capability scheduler can
 * route tasks by requirement rather than hard-coded worker names.
 */

export interface GpuInfo {
  count: number;
  type?: string;
}

export interface PlatformInfo {
  platform?: string;
  arch?: string;
  cpuCount?: number;
  totalMemoryMb?: number;
}

export interface WorkerProfileOptions {
  isolation?: 'container' | 'git-worktree';
  gpu?: GpuInfo;
  platformInfo?: PlatformInfo;
}

export interface WorkerProfile {
  capabilities: string[];
  metadata: Record<string, string>;
  pool: string;
  os: string;
  arch: string;
  gpu: boolean;
  /** Capabilities that reserve this worker for tasks explicitly asking for one. */
  reservedFor: string[];
}

type Env = Record<string, string | undefined>;

function splitCaps(value: string | undefined): string[] {
  return value
    ? value
        .split(',')
        .map(c => c.trim())
        .filter(Boolean)
    : [];
}

function parseGpuCount(value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new Error('AITK_WORKER_GPU_COUNT must be a non-negative integer');
  }
  return Number(value);
}

/** Explicit GPU settings from env; undefined means "probe the host". */
export function parseGpuEnv(env: Env): GpuInfo | undefined {
  const type = env.AITK_WORKER_GPU_TYPE?.trim() || undefined;
  if (env.AITK_WORKER_GPU_COUNT !== undefined) {
    return { count: parseGpuCount(env.AITK_WORKER_GPU_COUNT), type };
  }
  const flag = env.AITK_WORKER_GPU?.trim().toLowerCase();
  if (flag !== undefined && flag !== '') {
    if (flag === '0' || flag === 'false') return { count: 0 };
    if (flag === '1' || flag === 'true') return { count: 1, type };
    throw new Error(
      `unsupported AITK_WORKER_GPU '${env.AITK_WORKER_GPU}' (expected 0 | 1)`,
    );
  }
  if (type) return { count: 1, type };
  return undefined;
}

/** Portable host probe: best-effort `nvidia-smi` enumeration (never throws). */
export function defaultGpuProbe(): Promise<GpuInfo | undefined> {
  return new Promise(resolve => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name', '--format=csv,noheader'],
      { timeout: 2000 },
      (error, stdout) => {
        if (error) return resolve(undefined);
        const names = String(stdout)
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(Boolean);
        resolve(
          names.length > 0
            ? { count: names.length, type: names[0] }
            : undefined,
        );
      },
    );
  });
}

export async function detectLocalGpu(
  env: Env = process.env,
  probe?: () => Promise<GpuInfo | undefined> | GpuInfo | undefined,
): Promise<GpuInfo> {
  const explicit = parseGpuEnv(env);
  if (explicit) return explicit;
  const detected = await (probe ? probe() : defaultGpuProbe());
  return detected && detected.count > 0 ? detected : { count: 0 };
}

export function detectWorkerProfile(
  env: Env = process.env,
  options: WorkerProfileOptions = {},
): WorkerProfile {
  const platform = String(options.platformInfo?.platform ?? process.platform);
  const arch = String(options.platformInfo?.arch ?? process.arch);
  const normalizedOs = normalizeWorkerOs(platform) ?? platform.toLowerCase();
  const cpuCount = options.platformInfo?.cpuCount ?? os.cpus().length;
  const totalMemoryMb =
    options.platformInfo?.totalMemoryMb ??
    Math.round(os.totalmem() / (1024 * 1024));

  const extra = splitCaps(env.AITK_WORKER_CAPABILITIES);
  const declaredGpu = extra.some(capability => {
    const canonical = canonicalizeCapability(capability);
    return (
      canonical === GPU_CAPABILITY || canonical.startsWith(`${GPU_CAPABILITY}:`)
    );
  });
  const gpuInfo = options.gpu ?? { count: 0 };
  const gpu = gpuInfo.count > 0 || declaredGpu;

  const rawCapabilities = [...extra, `os:${normalizedOs}`, `arch:${arch}`];
  if (gpu) {
    rawCapabilities.push(GPU_CAPABILITY);
    const typeSlug = gpuInfo.type
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (typeSlug) rawCapabilities.push(`${GPU_CAPABILITY}:${typeSlug}`);
  }
  if (options.isolation) {
    rawCapabilities.push(`sandbox:${options.isolation}`);
  }
  const capabilities = canonicalizeCapabilities(rawCapabilities);
  const pool = inferWorkerPool({
    platform: normalizedOs,
    arch,
    gpu,
    capabilities,
  });

  const acceptGeneral = env.AITK_WORKER_ACCEPT_GENERAL === '1';
  const reservedFor = acceptGeneral
    ? []
    : reservedCapabilitiesFor({ os: normalizedOs, gpu });

  const metadata: Record<string, string> = {
    os: normalizedOs,
    arch,
    pool,
    gpu: gpu ? 'true' : 'false',
    gpuCount: String(gpuInfo.count),
    cpuCount: String(cpuCount),
    memoryMb: String(totalMemoryMb),
  };
  if (gpuInfo.type) metadata.gpuType = gpuInfo.type;
  if (options.isolation) metadata.isolation = options.isolation;

  return {
    capabilities,
    metadata,
    pool,
    os: normalizedOs,
    arch,
    gpu,
    reservedFor,
  };
}
