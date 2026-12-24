import { Pool, type PoolConfig } from 'pg';
import {
  DEFAULT_WORKER_TTL_MS,
  WorkerNotRegisteredError,
  deriveWorkerHealth,
  normalizeWorkerId,
  normalizeWorkerRegistration,
  normalizeWorkerTtl,
  type WorkerRecord,
  type WorkerRegistry,
  type WorkerState,
} from './worker-registry';

export interface PostgresWorkerRegistryOptions {
  connectionString?: string;
  poolConfig?: PoolConfig;
  pool?: Pool;
  now?: () => Date;
  defaultTtlMs?: number;
}

export interface PostgresWorkerRegistry extends WorkerRegistry {
  close(): Promise<void>;
}

interface WorkerRow {
  worker_id: string;
  capabilities: string[] | string;
  state: string;
  version: string | null;
  metadata: Record<string, string> | string;
  started_at: Date | string;
  last_heartbeat_at: Date | string;
  expires_at: Date | string;
}

const WORKER_COLUMNS = `worker_id, capabilities, state, version, metadata,
  started_at, last_heartbeat_at, expires_at`;

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toRecord(row: WorkerRow, nowMs: number): WorkerRecord {
  const capabilities =
    typeof row.capabilities === 'string'
      ? (JSON.parse(row.capabilities) as string[])
      : row.capabilities;
  const metadata =
    typeof row.metadata === 'string'
      ? (JSON.parse(row.metadata) as Record<string, string>)
      : row.metadata;
  const state = row.state as WorkerState;
  const expiresAt = toIso(row.expires_at);
  return {
    workerId: row.worker_id,
    capabilities: [...capabilities],
    state,
    health: deriveWorkerHealth(state, expiresAt, nowMs),
    version: row.version ?? undefined,
    metadata: { ...metadata },
    startedAt: toIso(row.started_at),
    lastHeartbeatAt: toIso(row.last_heartbeat_at),
    expiresAt,
  };
}

/**
 * Postgres-backed worker registry (migration 0008). Mirrors the in-memory
 * registry semantics: register upserts a fresh process identity, heartbeat
 * fails closed for unknown workers, and draining is terminal for the identity.
 */
export function createPostgresWorkerRegistry(
  options: PostgresWorkerRegistryOptions,
): PostgresWorkerRegistry {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });
  const clock = options.now ?? (() => new Date());
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_WORKER_TTL_MS;

  return {
    async register(input) {
      const normalized = normalizeWorkerRegistration(input, defaultTtlMs);
      const nowMs = clock().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + normalized.ttlMs).toISOString();
      const result = await pool.query<WorkerRow>(
        `insert into workers (worker_id, capabilities, state, version, metadata,
           started_at, last_heartbeat_at, expires_at)
         values ($1, $2::jsonb, 'active', $3, $4::jsonb, $5, $5, $6)
         on conflict (worker_id) do update set
           capabilities = excluded.capabilities,
           state = 'active',
           version = excluded.version,
           metadata = excluded.metadata,
           started_at = excluded.started_at,
           last_heartbeat_at = excluded.last_heartbeat_at,
           expires_at = excluded.expires_at
         returning ${WORKER_COLUMNS}`,
        [
          normalized.workerId,
          JSON.stringify(normalized.capabilities),
          normalized.version ?? null,
          JSON.stringify(normalized.metadata),
          nowIso,
          expiresIso,
        ],
      );
      return toRecord(result.rows[0]!, nowMs);
    },

    async heartbeat(workerId, ttlMs) {
      const id = normalizeWorkerId(workerId);
      const ttl = normalizeWorkerTtl(ttlMs, defaultTtlMs);
      const nowMs = clock().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + ttl).toISOString();
      const result = await pool.query<WorkerRow>(
        `update workers set last_heartbeat_at = $2, expires_at = $3
         where worker_id = $1
         returning ${WORKER_COLUMNS}`,
        [id, nowIso, expiresIso],
      );
      const row = result.rows[0];
      if (!row) {
        throw new WorkerNotRegisteredError(id);
      }
      return toRecord(row, nowMs);
    },

    async drain(workerId) {
      const id = normalizeWorkerId(workerId);
      const nowMs = clock().getTime();
      const result = await pool.query<WorkerRow>(
        `update workers set state = 'draining'
         where worker_id = $1
         returning ${WORKER_COLUMNS}`,
        [id],
      );
      const row = result.rows[0];
      return row ? toRecord(row, nowMs) : undefined;
    },

    async list(listOptions) {
      const nowMs = (listOptions?.now ?? clock()).getTime();
      const result = await pool.query<WorkerRow>(
        `select ${WORKER_COLUMNS} from workers order by worker_id asc`,
      );
      return result.rows.map(row => toRecord(row, nowMs));
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
