/**
 * Worker capability + pool contract (blueprint `05` §2–3, roadmap Phase 5).
 *
 * A job requests capabilities, not a worker name. Workers advertise canonical
 * capabilities (`os:linux`, `arch:arm64`, `gpu`, `sandbox:container`, ...),
 * the poller only claims tasks whose `requiredCapabilities` are satisfied,
 * and macOS/Windows/GPU pools are reserved for tasks that explicitly ask for
 * them so general work stays on low-cost Linux CPU capacity.
 */

export const GPU_CAPABILITY = 'gpu';

export type WorkerOs = 'linux' | 'macos' | 'windows';

/** Maps platform identifiers/aliases to a canonical worker OS family. */
export function normalizeWorkerOs(value: string): WorkerOs | undefined {
  const v = value.trim().toLowerCase();
  if (v === 'linux' || v === 'os:linux') return 'linux';
  if (
    v === 'macos' ||
    v === 'darwin' ||
    v === 'osx' ||
    v === 'mac' ||
    v === 'os:macos'
  ) {
    return 'macos';
  }
  if (v === 'windows' || v === 'win32' || v === 'win' || v === 'os:windows') {
    return 'windows';
  }
  return undefined;
}

/**
 * Canonicalizes a capability token so aliases advertised by one pool match
 * requirements written for another (`linux` ↔ `os:linux`, `darwin` ↔
 * `os:macos`, `win32` ↔ `os:windows`, `amd64` ↔ `arch:x64`).
 */
export function canonicalizeCapability(capability: string): string {
  const trimmed = capability.trim().toLowerCase();
  if (!trimmed) return '';
  const os = normalizeWorkerOs(trimmed);
  if (os) return `os:${os}`;
  if (trimmed === 'x64' || trimmed === 'amd64' || trimmed === 'x86_64') {
    return 'arch:x64';
  }
  if (trimmed === 'arm64' || trimmed === 'aarch64') return 'arch:arm64';
  if (trimmed === 'ia32' || trimmed === 'x86' || trimmed === 'i386') {
    return 'arch:x86';
  }
  return trimmed;
}

export function canonicalizeCapabilities(
  capabilities: readonly string[],
): string[] {
  const out = new Set<string>();
  for (const capability of capabilities) {
    if (typeof capability !== 'string') continue;
    const canonical = canonicalizeCapability(capability);
    if (canonical) out.add(canonical);
  }
  return [...out].sort();
}

function capabilitySatisfied(workerCap: string, requiredCap: string): boolean {
  if (workerCap === requiredCap) return true;
  if (
    requiredCap === GPU_CAPABILITY &&
    workerCap.startsWith(`${GPU_CAPABILITY}:`)
  ) {
    return true;
  }
  return false;
}

/** True when every required capability is covered by the worker's set. */
export function requiredCapabilitiesSatisfied(
  workerCapabilities: readonly string[],
  requiredCapabilities: readonly string[] | undefined,
): boolean {
  const required = canonicalizeCapabilities(requiredCapabilities ?? []);
  if (required.length === 0) return true;
  const worker = canonicalizeCapabilities(workerCapabilities);
  return required.every(r => worker.some(w => capabilitySatisfied(w, r)));
}

export interface WorkerPoolInput {
  platform?: string;
  arch?: string;
  gpu?: boolean;
  capabilities?: readonly string[];
}

/** Derives a stable pool id such as `linux-cpu`, `linux-gpu`, `macos-cpu`. */
export function inferWorkerPool(input: WorkerPoolInput): string {
  const capabilities = canonicalizeCapabilities(input.capabilities ?? []);
  const osCapability = capabilities.find(c => c.startsWith('os:'));
  const os =
    (input.platform ? normalizeWorkerOs(input.platform) : undefined) ??
    (osCapability ? normalizeWorkerOs(osCapability) : undefined) ??
    input.platform?.trim().toLowerCase() ??
    'unknown';
  const gpu =
    input.gpu === true ||
    capabilities.some(
      c => c === GPU_CAPABILITY || c.startsWith(`${GPU_CAPABILITY}:`),
    );
  return `${os}-${gpu ? 'gpu' : 'cpu'}`;
}

/**
 * Capability groups that reserve a worker for tasks that explicitly require
 * at least one of them. GPU, macOS and Windows capacity is specialized; Linux
 * CPU workers remain general-purpose.
 */
export function reservedCapabilitiesFor(profile: {
  os?: string;
  gpu?: boolean;
}): string[] {
  const reserved: string[] = [];
  if (profile.gpu) reserved.push(GPU_CAPABILITY);
  const os = profile.os ? normalizeWorkerOs(profile.os) : undefined;
  if (os === 'macos') reserved.push('os:macos');
  if (os === 'windows') reserved.push('os:windows');
  return reserved;
}
