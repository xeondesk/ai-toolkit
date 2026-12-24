import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { ArchitectureGraph } from '@ai-toolkit/platform-architecture-graph';
import { createPostgresArchitectureGraphStore } from './pg-architecture-graphs';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

function graph(repositoryId: string, revision: string): ArchitectureGraph {
  return {
    schemaVersion: '1.0',
    repositoryId,
    revision,
    nodes: [
      {
        id: `file:src/${repositoryId}.ts`,
        kind: 'file',
        label: `src/${repositoryId}.ts`,
        path: `src/${repositoryId}.ts`,
        revision,
      },
    ],
    edges: [],
  };
}

suite('pg architecture graphs', () => {
  let pool: Pool;
  const projectIds: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    if (projectIds.length > 0) {
      await pool.query(
        'delete from architecture_graphs where project_id = any($1::text[])',
        [projectIds],
      );
    }
    await pool.end();
  });

  it('upserts the latest graph per repository and scopes list by project', async () => {
    const projectId = `proj_pg_arch_${Date.now()}`;
    const otherProject = `${projectId}_other`;
    projectIds.push(projectId, otherProject);
    const store = createPostgresArchitectureGraphStore({
      pool,
      now: () => new Date('2026-04-01T00:00:00.000Z'),
    });

    const saved = await store.save({
      projectId,
      graph: graph('repo_pg_arch', 'a'.repeat(40)),
    });
    expect(saved).toEqual({
      projectId,
      repositoryId: 'repo_pg_arch',
      revision: 'a'.repeat(40),
      nodeCount: 1,
      edgeCount: 0,
      updatedAt: '2026-04-01T00:00:00.000Z',
    });
    await store.save({
      projectId: otherProject,
      graph: graph('repo_pg_arch', 'a'.repeat(40)),
    });

    const nextRev = 'b'.repeat(40);
    const replaced = await store.save({
      projectId,
      graph: graph('repo_pg_arch', nextRev),
      updatedAt: '2026-04-02T00:00:00.000Z',
    });
    expect(replaced.revision).toBe(nextRev);

    const latest = await store.getLatest(projectId, 'repo_pg_arch');
    expect(latest?.revision).toBe(nextRev);
    expect(latest?.graph.nodes).toHaveLength(1);
    expect(latest?.updatedAt).toBe('2026-04-02T00:00:00.000Z');

    expect(
      await store.getLatest(`${projectId}_missing`, 'repo_pg_arch'),
    ).toBeUndefined();
    const listed = await store.list(projectId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.projectId).toBe(projectId);
    expect(listed[0]!.revision).toBe(nextRev);
  });
});
