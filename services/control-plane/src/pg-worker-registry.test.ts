import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPostgresWorkerRegistry } from './pg-worker-registry';
import { WorkerNotRegisteredError } from './worker-registry';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('pg worker registry', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('registers, heartbeats, derives stale health and drains', async () => {
    const start = Date.parse('2026-02-01T00:00:00.000Z');
    let nowMs = start;
    const registry = createPostgresWorkerRegistry({
      pool,
      now: () => new Date(nowMs),
      defaultTtlMs: 1000,
    });
    const workerId = `worker_pg_${Date.now()}`;

    try {
      const registered = await registry.register({
        workerId,
        capabilities: ['linux', 'gpu', 'linux'],
        version: '1.2.3',
        metadata: { region: 'eu' },
      });
      expect(registered).toMatchObject({
        workerId,
        capabilities: ['gpu', 'linux'],
        state: 'active',
        health: 'online',
        version: '1.2.3',
        metadata: { region: 'eu' },
      });
      expect(registered.expiresAt).toBe(new Date(start + 1000).toISOString());

      await expect(registry.heartbeat(`missing_${workerId}`)).rejects.toThrow(
        WorkerNotRegisteredError,
      );

      nowMs = start + 1000;
      const stale = (await registry.list()).find(w => w.workerId === workerId);
      expect(stale?.health).toBe('stale');

      nowMs = start + 1500;
      const beat = await registry.heartbeat(workerId, 5000);
      expect(beat.health).toBe('online');
      expect(beat.expiresAt).toBe(new Date(nowMs + 5000).toISOString());

      const drained = await registry.drain(workerId);
      expect(drained).toMatchObject({ state: 'draining', health: 'draining' });
      expect(await registry.drain(`missing_${workerId}`)).toBeUndefined();

      // Re-registering the same id is a worker restart: active + fresh TTL.
      const restarted = await registry.register({
        workerId,
        capabilities: ['linux'],
      });
      expect(restarted).toMatchObject({ state: 'active', health: 'online' });
      expect(restarted.capabilities).toEqual(['linux']);
    } finally {
      await pool.query('delete from workers where worker_id = $1', [workerId]);
    }
  });
});
