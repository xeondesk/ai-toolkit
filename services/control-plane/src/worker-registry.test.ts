import { describe, expect, it } from 'vitest';
import { createControlPlane, createInMemoryTaskStore } from './index';
import {
  createInMemoryWorkerRegistry,
  DEFAULT_WORKER_TTL_MS,
  WorkerNotRegisteredError,
  WorkerValidationError,
} from './worker-registry';

describe('in-memory worker registry', () => {
  function clock(start = '2026-01-01T00:00:00.000Z') {
    let current = Date.parse(start);
    return {
      now: () => new Date(current),
      advance: (ms: number) => {
        current += ms;
      },
    };
  }

  it('registers a normalized identity with derived online health', async () => {
    const time = clock();
    const registry = createInMemoryWorkerRegistry({ now: time.now });
    const record = await registry.register({
      workerId: '  worker_1  ',
      capabilities: ['linux', 'gpu', ' linux ', ''],
      version: ' 1.2.3 ',
      metadata: { region: 'eu' },
    });

    expect(record).toMatchObject({
      workerId: 'worker_1',
      capabilities: ['gpu', 'linux'],
      state: 'active',
      health: 'online',
      version: '1.2.3',
      metadata: { region: 'eu' },
      startedAt: '2026-01-01T00:00:00.000Z',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
      expiresAt: new Date(
        Date.parse('2026-01-01T00:00:00.000Z') + DEFAULT_WORKER_TTL_MS,
      ).toISOString(),
    });
  });

  it('heartbeats extend the expiry, but unknown workers fail closed', async () => {
    const time = clock();
    const registry = createInMemoryWorkerRegistry({ now: time.now });
    await registry.register({
      workerId: 'worker_1',
      capabilities: [],
      ttlMs: 1000,
    });

    time.advance(800);
    const beat = await registry.heartbeat('worker_1', 5000);
    expect(beat.lastHeartbeatAt).toBe('2026-01-01T00:00:00.800Z');
    expect(beat.expiresAt).toBe('2026-01-01T00:00:05.800Z');
    expect(beat.health).toBe('online');

    await expect(registry.heartbeat('worker_missing')).rejects.toThrow(
      WorkerNotRegisteredError,
    );
  });

  it('derives stale health after the TTL without treating it as healthy', async () => {
    const time = clock();
    const registry = createInMemoryWorkerRegistry({ now: time.now });
    await registry.register({
      workerId: 'worker_1',
      capabilities: [],
      ttlMs: 1000,
    });

    time.advance(999);
    expect((await registry.list())[0]?.health).toBe('online');

    time.advance(1);
    const stale = (await registry.list())[0]!;
    expect(stale.health).toBe('stale');
    // A list-time clock override supports inspection at an explicit instant.
    const atStart = await registry.list({
      now: new Date('2026-01-01T00:00:00.500Z'),
    });
    expect(atStart[0]?.health).toBe('online');

    // A stale worker can recover only by heartbeating again.
    const revived = await registry.heartbeat('worker_1', 1000);
    expect(revived.health).toBe('online');
  });

  it('draining is terminal for the identity; re-register is a restart', async () => {
    const time = clock();
    const registry = createInMemoryWorkerRegistry({ now: time.now });
    await registry.register({ workerId: 'worker_1', capabilities: ['linux'] });

    time.advance(500);
    const drained = await registry.drain('worker_1');
    expect(drained).toMatchObject({ state: 'draining', health: 'draining' });
    expect(await registry.drain('worker_missing')).toBeUndefined();

    // Heartbeats still refresh liveness but never reactivate a draining worker.
    const beat = await registry.heartbeat('worker_1');
    expect(beat.state).toBe('draining');
    expect(beat.health).toBe('draining');

    time.advance(500);
    const restarted = await registry.register({
      workerId: 'worker_1',
      capabilities: ['linux', 'gpu'],
    });
    expect(restarted.state).toBe('active');
    expect(restarted.health).toBe('online');
    expect(restarted.startedAt).toBe('2026-01-01T00:00:01.000Z');
    expect(restarted.capabilities).toEqual(['gpu', 'linux']);
  });

  it('lists workers deterministically and isolates their state', async () => {
    const time = clock();
    const registry = createInMemoryWorkerRegistry({ now: time.now });
    await registry.register({ workerId: 'worker_b', capabilities: ['gpu'] });
    await registry.register({ workerId: 'worker_a', capabilities: ['linux'] });
    await registry.drain('worker_b');

    const listed = await registry.list();
    expect(listed.map(w => w.workerId)).toEqual(['worker_a', 'worker_b']);
    expect(listed.map(w => w.health)).toEqual(['online', 'draining']);
  });

  it('rejects malformed registrations and TTLs', async () => {
    const registry = createInMemoryWorkerRegistry();
    await expect(
      registry.register({ workerId: '', capabilities: [] }),
    ).rejects.toThrow(WorkerValidationError);
    await expect(
      registry.register({ workerId: 'has space', capabilities: [] }),
    ).rejects.toThrow(WorkerValidationError);
    await expect(
      registry.register({ workerId: 'worker_1', capabilities: [], ttlMs: 0 }),
    ).rejects.toThrow(WorkerValidationError);
    await expect(registry.heartbeat('   ')).rejects.toThrow(
      WorkerValidationError,
    );
    await expect(
      registry.register({
        workerId: 'worker_1',
        capabilities: [1 as unknown as string],
      }),
    ).rejects.toThrow(WorkerValidationError);
    await expect(
      registry.register({
        workerId: 'worker_2',
        capabilities: [],
        metadata: { k: 1 as unknown as string },
      }),
    ).rejects.toThrow(WorkerValidationError);
    expect(await registry.list()).toEqual([]);
  });
});

describe('control plane worker registry wiring', () => {
  it('exposes register/heartbeat/drain/list and defaults to an in-memory registry', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });
    const registered = await controlPlane.registerWorker({
      workerId: 'worker_cp',
      capabilities: ['linux'],
      version: '0.1.0',
    });
    expect(registered).toMatchObject({
      workerId: 'worker_cp',
      health: 'online',
    });

    const beat = await controlPlane.heartbeatWorker('worker_cp');
    expect(beat.workerId).toBe('worker_cp');

    const listed = await controlPlane.listWorkers();
    expect(listed.map(w => w.workerId)).toEqual(['worker_cp']);

    const drained = await controlPlane.drainWorker('worker_cp');
    expect(drained?.health).toBe('draining');
    expect((await controlPlane.listWorkers())[0]?.state).toBe('draining');

    await expect(
      controlPlane.heartbeatWorker('worker_unknown'),
    ).rejects.toThrow(WorkerNotRegisteredError);
  });

  it('uses an injected registry when provided', async () => {
    const registry = createInMemoryWorkerRegistry();
    await registry.register({ workerId: 'worker_injected', capabilities: [] });
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
      workerRegistry: registry,
    });
    expect((await controlPlane.listWorkers()).map(w => w.workerId)).toEqual([
      'worker_injected',
    ]);
  });
});
