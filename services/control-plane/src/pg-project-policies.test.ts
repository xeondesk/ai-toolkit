import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPostgresProjectPolicyStore } from './pg-project-policies';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('pg project policies', () => {
  let pool: Pool;
  const projectIds: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    if (projectIds.length > 0) {
      await pool.query(
        'delete from project_policies where project_id = any($1::text[])',
        [projectIds],
      );
    }
    await pool.end();
  });

  it('upserts, reads, lists and deletes policies per project', async () => {
    const projectId = `proj_pg_policy_${Date.now()}`;
    projectIds.push(projectId);
    const store = createPostgresProjectPolicyStore({ pool });

    const saved = await store.save({
      projectId,
      schemaVersion: '1.0',
      allowedProviders: ['local'],
      requirePublicationApproval: true,
      quota: { window: 'month', maxTasks: 5 },
      updatedBy: 'alice',
      updatedAt: '2026-04-01T00:00:00.000Z',
    });
    expect(saved).toEqual({
      projectId,
      schemaVersion: '1.0',
      allowedProviders: ['local'],
      requirePublicationApproval: true,
      quota: { window: 'month', maxTasks: 5 },
      updatedBy: 'alice',
      updatedAt: '2026-04-01T00:00:00.000Z',
    });
    expect(await store.get(projectId)).toEqual(saved);
    expect(await store.get(`${projectId}_missing`)).toBeUndefined();

    const updated = await store.save({
      ...saved,
      allowedProviders: ['local', 'openai'],
      updatedAt: '2026-04-02T00:00:00.000Z',
    });
    expect(updated.allowedProviders).toEqual(['local', 'openai']);
    expect((await store.list()).some(p => p.projectId === projectId)).toBe(
      true,
    );

    expect(await store.delete(projectId)).toBe(true);
    expect(await store.delete(projectId)).toBe(false);
    expect(await store.get(projectId)).toBeUndefined();
  });
});
