/**
 * Worker registry (blueprint `05` §2–3): a worker process registers its
 * identity + advertised capabilities, then heartbeats a lease-like TTL row.
 * Health is derived against the expiry on read (`online` | `stale` |
 * `draining`) — the registry never hands out a stale worker as healthy.
 */

export type WorkerState = 'active' | 'draining';

export type WorkerHealth = 'online' | 'stale' | 'draining';

export interface WorkerRegistration {
  workerId: string;
  capabilities: string[];
  version?: string;
  metadata?: Record<string, string>;
  /** Heartbeat TTL in ms (default 30_000, capped at 24h). */
  ttlMs?: number;
}

export interface WorkerRecord {
  workerId: string;
  capabilities: string[];
  state: WorkerState;
  /** Derived from state + `expiresAt` at read time. */
  health: WorkerHealth;
  version?: string;
  metadata: Record<string, string>;
  startedAt: string;
  lastHeartbeatAt: string;
  expiresAt: string;
}

export interface WorkerRegistry {
  /** Upserts the identity; a re-register is a worker restart. */
  register(input: WorkerRegistration): Promise<WorkerRecord>;
  /** Refreshes the heartbeat; unknown workers fail closed. */
  heartbeat(workerId: string, ttlMs?: number): Promise<WorkerRecord>;
  /** Marks a worker draining (drain-before-upgrade); idempotent. */
  drain(workerId: string): Promise<WorkerRecord | undefined>;
  /** Worker inventory with derived health. */
  list(options?: { now?: Date }): Promise<WorkerRecord[]>;
}

/** Input failed registry validation; nothing was persisted. */
export class WorkerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerValidationError';
  }
}

/** Heartbeat from a worker that never registered (or was pruned). */
export class WorkerNotRegisteredError extends Error {
  readonly workerId: string;

  constructor(workerId: string) {
    super(`Worker not registered: ${workerId}`);
    this.name = 'WorkerNotRegisteredError';
    this.workerId = workerId;
  }
}

export const DEFAULT_WORKER_TTL_MS = 30_000;
export const MAX_WORKER_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WORKER_ID_LENGTH = 128;
const MAX_WORKER_VERSION_LENGTH = 64;
const MAX_WORKER_CAPABILITIES = 64;
const MAX_WORKER_METADATA_KEYS = 32;
const MAX_WORKER_METADATA_VALUE_LENGTH = 512;

export interface NormalizedWorkerRegistration {
  workerId: string;
  capabilities: string[];
  version?: string;
  metadata: Record<string, string>;
  ttlMs: number;
}

export function normalizeWorkerId(workerId: string): string {
  if (typeof workerId !== 'string') {
    throw new WorkerValidationError('workerId must be a string');
  }
  const trimmed = workerId.trim();
  if (!trimmed) {
    throw new WorkerValidationError('workerId is required');
  }
  if (trimmed.length > MAX_WORKER_ID_LENGTH) {
    throw new WorkerValidationError(
      `workerId exceeds ${MAX_WORKER_ID_LENGTH} characters`,
    );
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new WorkerValidationError(
      'workerId must not contain whitespace or control characters',
    );
  }
  return trimmed;
}

export function normalizeWorkerTtl(
  ttlMs: number | undefined,
  fallback: number = DEFAULT_WORKER_TTL_MS,
): number {
  const ttl = ttlMs ?? fallback;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
    throw new WorkerValidationError('ttlMs must be a positive finite number');
  }
  return Math.min(Math.trunc(ttl), MAX_WORKER_TTL_MS);
}

function normalizeCapabilities(capabilities: string[]): string[] {
  if (!Array.isArray(capabilities)) {
    throw new WorkerValidationError('capabilities must be an array');
  }
  const normalized = new Set<string>();
  for (const capability of capabilities) {
    if (typeof capability !== 'string') {
      throw new WorkerValidationError('capabilities must be strings');
    }
    const trimmed = capability.trim();
    if (trimmed) normalized.add(trimmed);
  }
  if (normalized.size > MAX_WORKER_CAPABILITIES) {
    throw new WorkerValidationError(
      `at most ${MAX_WORKER_CAPABILITIES} capabilities are allowed`,
    );
  }
  return [...normalized].sort();
}

function normalizeMetadata(
  metadata: Record<string, string> | undefined,
): Record<string, string> {
  if (metadata === undefined) return {};
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    throw new WorkerValidationError('metadata must be a plain object');
  }
  const entries = Object.entries(metadata);
  if (entries.length > MAX_WORKER_METADATA_KEYS) {
    throw new WorkerValidationError(
      `at most ${MAX_WORKER_METADATA_KEYS} metadata entries are allowed`,
    );
  }
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      throw new WorkerValidationError('metadata keys must not be empty');
    }
    if (typeof value !== 'string') {
      throw new WorkerValidationError('metadata values must be strings');
    }
    if (value.length > MAX_WORKER_METADATA_VALUE_LENGTH) {
      throw new WorkerValidationError(
        `metadata value for "${trimmedKey}" exceeds ${MAX_WORKER_METADATA_VALUE_LENGTH} characters`,
      );
    }
    out[trimmedKey] = value;
  }
  return out;
}

export function normalizeWorkerRegistration(
  input: WorkerRegistration,
  defaultTtlMs: number = DEFAULT_WORKER_TTL_MS,
): NormalizedWorkerRegistration {
  if (typeof input !== 'object' || input === null) {
    throw new WorkerValidationError('worker registration must be an object');
  }
  const workerId = normalizeWorkerId(input.workerId);
  const capabilities = normalizeCapabilities(input.capabilities);
  const metadata = normalizeMetadata(input.metadata);
  let version: string | undefined;
  if (input.version !== undefined) {
    if (typeof input.version !== 'string') {
      throw new WorkerValidationError('version must be a string');
    }
    const trimmed = input.version.trim();
    if (trimmed.length > MAX_WORKER_VERSION_LENGTH) {
      throw new WorkerValidationError(
        `version exceeds ${MAX_WORKER_VERSION_LENGTH} characters`,
      );
    }
    version = trimmed || undefined;
  }
  return {
    workerId,
    capabilities,
    version,
    metadata,
    ttlMs: normalizeWorkerTtl(input.ttlMs, defaultTtlMs),
  };
}

export function deriveWorkerHealth(
  state: WorkerState,
  expiresAt: string,
  nowMs: number,
): WorkerHealth {
  if (state === 'draining') return 'draining';
  return Date.parse(expiresAt) <= nowMs ? 'stale' : 'online';
}

interface InMemoryWorkerRow {
  workerId: string;
  capabilities: string[];
  state: WorkerState;
  version?: string;
  metadata: Record<string, string>;
  startedAtMs: number;
  lastHeartbeatAtMs: number;
  expiresAtMs: number;
}

export interface InMemoryWorkerRegistryOptions {
  now?: () => Date;
  defaultTtlMs?: number;
}

function rowToRecord(row: InMemoryWorkerRow, nowMs: number): WorkerRecord {
  const expiresAt = new Date(row.expiresAtMs).toISOString();
  return {
    workerId: row.workerId,
    capabilities: [...row.capabilities],
    state: row.state,
    health: deriveWorkerHealth(row.state, expiresAt, nowMs),
    version: row.version,
    metadata: { ...row.metadata },
    startedAt: new Date(row.startedAtMs).toISOString(),
    lastHeartbeatAt: new Date(row.lastHeartbeatAtMs).toISOString(),
    expiresAt,
  };
}

export function createInMemoryWorkerRegistry(
  options: InMemoryWorkerRegistryOptions = {},
): WorkerRegistry {
  const clock = options.now ?? (() => new Date());
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_WORKER_TTL_MS;
  const rows = new Map<string, InMemoryWorkerRow>();

  return {
    async register(input) {
      const normalized = normalizeWorkerRegistration(input, defaultTtlMs);
      const nowMs = clock().getTime();
      const row: InMemoryWorkerRow = {
        workerId: normalized.workerId,
        capabilities: normalized.capabilities,
        state: 'active',
        version: normalized.version,
        metadata: normalized.metadata,
        startedAtMs: nowMs,
        lastHeartbeatAtMs: nowMs,
        expiresAtMs: nowMs + normalized.ttlMs,
      };
      rows.set(row.workerId, row);
      return rowToRecord(row, nowMs);
    },

    async heartbeat(workerId, ttlMs) {
      const id = normalizeWorkerId(workerId);
      const row = rows.get(id);
      if (!row) {
        throw new WorkerNotRegisteredError(id);
      }
      const ttl = normalizeWorkerTtl(ttlMs, defaultTtlMs);
      const nowMs = clock().getTime();
      row.lastHeartbeatAtMs = nowMs;
      row.expiresAtMs = nowMs + ttl;
      // Draining is terminal for the process identity: a heartbeat must not
      // silently reactivate a worker that is being retired.
      return rowToRecord(row, nowMs);
    },

    async drain(workerId) {
      const id = normalizeWorkerId(workerId);
      const row = rows.get(id);
      if (!row) return undefined;
      row.state = 'draining';
      return rowToRecord(row, clock().getTime());
    },

    async list(listOptions) {
      const nowMs = (listOptions?.now ?? clock()).getTime();
      return [...rows.values()]
        .map(row => rowToRecord(row, nowMs))
        .sort((a, b) => a.workerId.localeCompare(b.workerId));
    },
  };
}
