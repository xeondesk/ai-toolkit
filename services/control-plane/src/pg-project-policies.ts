import { Pool, type PoolConfig } from 'pg';
import {
  PROJECT_POLICY_SCHEMA_VERSION,
  type ProjectPolicy,
  type ProjectPolicyInput,
  type ProjectPolicyStore,
} from './project-policies';

export interface PostgresProjectPolicyStoreOptions {
  connectionString?: string;
  poolConfig?: PoolConfig;
  pool?: Pool;
}

export interface PostgresProjectPolicyStore extends ProjectPolicyStore {
  close(): Promise<void>;
}

interface PolicyRow {
  project_id: string;
  policy: string | Record<string, unknown>;
  updated_at: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toPolicy(row: PolicyRow): ProjectPolicy {
  const raw =
    typeof row.policy === 'string'
      ? (JSON.parse(row.policy) as Record<string, unknown>)
      : row.policy;
  return {
    ...(raw as ProjectPolicyInput),
    projectId: row.project_id,
    schemaVersion: PROJECT_POLICY_SCHEMA_VERSION,
    updatedAt: toIso(row.updated_at),
  };
}

/**
 * Postgres-backed project policy store (migration 0010). One policy per
 * project; `policy` holds the validated input document and `updated_at` is
 * authoritative for when the policy changed.
 */
export function createPostgresProjectPolicyStore(
  options: PostgresProjectPolicyStoreOptions,
): PostgresProjectPolicyStore {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });

  return {
    async get(projectId) {
      const result = await pool.query<PolicyRow>(
        `select project_id, policy, updated_at from project_policies
         where project_id = $1`,
        [projectId],
      );
      const row = result.rows[0];
      return row ? toPolicy(row) : undefined;
    },

    async save(policy) {
      const {
        projectId,
        schemaVersion: _schemaVersion,
        updatedAt,
        ...input
      } = policy;
      const result = await pool.query<PolicyRow>(
        `insert into project_policies (project_id, policy, updated_at)
         values ($1, $2::jsonb, $3)
         on conflict (project_id) do update set
           policy = excluded.policy,
           updated_at = excluded.updated_at
         returning project_id, policy, updated_at`,
        [projectId, JSON.stringify(input), updatedAt],
      );
      return toPolicy(result.rows[0]!);
    },

    async delete(projectId) {
      const result = await pool.query(
        'delete from project_policies where project_id = $1',
        [projectId],
      );
      return (result.rowCount ?? 0) > 0;
    },

    async list() {
      const result = await pool.query<PolicyRow>(
        `select project_id, policy, updated_at from project_policies
         order by project_id asc`,
      );
      return result.rows.map(toPolicy);
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
