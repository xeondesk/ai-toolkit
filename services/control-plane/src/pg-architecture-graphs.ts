import { Pool, type PoolConfig } from 'pg';
import type { ArchitectureGraph } from '@ai-toolkit/platform-architecture-graph';
import {
  normalizeArchitectureGraphSave,
  type ArchitectureGraphStore,
  type ArchitectureGraphSummary,
  type StoredArchitectureGraph,
} from './architecture-graphs';

export interface PostgresArchitectureGraphStoreOptions {
  connectionString?: string;
  poolConfig?: PoolConfig;
  pool?: Pool;
  now?: () => Date;
}

export interface PostgresArchitectureGraphStore extends ArchitectureGraphStore {
  close(): Promise<void>;
}

interface GraphRow {
  project_id: string;
  repository_id: string;
  revision: string;
  graph: ArchitectureGraph | string;
  node_count: number;
  edge_count: number;
  updated_at: Date | string;
}

const GRAPH_COLUMNS = `project_id, repository_id, revision, graph,
  node_count, edge_count, updated_at`;

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toStored(row: GraphRow): StoredArchitectureGraph {
  const graph =
    typeof row.graph === 'string'
      ? (JSON.parse(row.graph) as ArchitectureGraph)
      : row.graph;
  return {
    projectId: row.project_id,
    repositoryId: row.repository_id,
    revision: row.revision,
    graph,
    updatedAt: toIso(row.updated_at),
  };
}

function toSummary(row: GraphRow): ArchitectureGraphSummary {
  return {
    projectId: row.project_id,
    repositoryId: row.repository_id,
    revision: row.revision,
    nodeCount: row.node_count,
    edgeCount: row.edge_count,
    updatedAt: toIso(row.updated_at),
  };
}

/**
 * Postgres-backed architecture graph store (migration 0009). Keeps the latest
 * graph per (project, repository); a newer scan replaces the previous graph.
 */
export function createPostgresArchitectureGraphStore(
  options: PostgresArchitectureGraphStoreOptions,
): PostgresArchitectureGraphStore {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });
  const clock = options.now ?? (() => new Date());

  return {
    async save(input) {
      const normalized = normalizeArchitectureGraphSave(
        input,
        clock().toISOString(),
      );
      const result = await pool.query<GraphRow>(
        `insert into architecture_graphs (project_id, repository_id, revision,
           graph, node_count, edge_count, updated_at)
         values ($1, $2, $3, $4::jsonb, $5, $6, $7)
         on conflict (project_id, repository_id) do update set
           revision = excluded.revision,
           graph = excluded.graph,
           node_count = excluded.node_count,
           edge_count = excluded.edge_count,
           updated_at = excluded.updated_at
         returning ${GRAPH_COLUMNS}`,
        [
          normalized.projectId,
          normalized.repositoryId,
          normalized.revision,
          JSON.stringify(normalized.graph),
          normalized.nodeCount,
          normalized.edgeCount,
          normalized.updatedAt,
        ],
      );
      return toSummary(result.rows[0]!);
    },

    async getLatest(projectId, repositoryId) {
      const result = await pool.query<GraphRow>(
        `select ${GRAPH_COLUMNS} from architecture_graphs
         where project_id = $1 and repository_id = $2`,
        [projectId, repositoryId],
      );
      const row = result.rows[0];
      return row ? toStored(row) : undefined;
    },

    async list(projectId) {
      const result = projectId
        ? await pool.query<GraphRow>(
            `select ${GRAPH_COLUMNS} from architecture_graphs
             where project_id = $1
             order by project_id, repository_id`,
            [projectId],
          )
        : await pool.query<GraphRow>(
            `select ${GRAPH_COLUMNS} from architecture_graphs
             order by project_id, repository_id`,
          );
      return result.rows.map(toSummary);
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
