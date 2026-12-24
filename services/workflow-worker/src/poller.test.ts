import { describe, expect, it } from 'vitest';
import type { StoredTask } from '@ai-toolkit/control-plane';
import { createTaskPoller } from './poller';

function deferred<T = unknown>() {
  let resolve!: (v?: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => {
    resolve = res as (v?: T | PromiseLike<T>) => void;
  });
  return { promise, resolve };
}

function storeWith(
  statuses: Record<
    string,
    Array<string | { taskId: string; requiredCapabilities?: string[] }>
  >,
) {
  return {
    async listByStatus(status: string): Promise<StoredTask[]> {
      return (statuses[status] ?? []).map(entry => {
        const spec = typeof entry === 'string' ? { taskId: entry } : entry;
        return {
          task: { status, ...spec } as StoredTask['task'],
          events: [],
        };
      });
    },
  };
}

describe('createTaskPoller', () => {
  it('starts runnable tasks once and does not duplicate in-flight work', async () => {
    const gate = deferred();
    const started: string[] = [];
    const poller = createTaskPoller({
      store: storeWith({ submitted: ['t1', 't2'] }),
      runTask: async taskId => {
        started.push(taskId);
        await gate.promise;
      },
      concurrency: 2,
    });

    expect(await poller.pollOnce()).toBe(2);
    expect(started.sort()).toEqual(['t1', 't2']);
    expect(poller.inFlight()).toBe(2);

    // Second poll while both are in flight starts nothing.
    expect(await poller.pollOnce()).toBe(0);
    expect(started).toHaveLength(2);

    gate.resolve();
    await poller.stop();
    expect(poller.inFlight()).toBe(0);
  });

  it('respects the concurrency bound across polls', async () => {
    const gates: Array<ReturnType<typeof deferred>> = [];
    const poller = createTaskPoller({
      store: storeWith({ submitted: ['a', 'b', 'c'] }),
      runTask: () => {
        const d = deferred();
        gates.push(d);
        return d.promise;
      },
      concurrency: 2,
    });

    expect(await poller.pollOnce()).toBe(2);
    expect(await poller.pollOnce()).toBe(0); // at capacity
    gates[0].resolve(); // 'a' finishes; 'b' still running
    await new Promise(r => setTimeout(r, 10)); // let finally() run
    expect(await poller.pollOnce()).toBe(1); // one slot freed
    for (const g of gates.slice(1)) g.resolve();
    await poller.stop();
  });

  it('reports runTask errors via onError and keeps polling', async () => {
    const errors: string[] = [];
    let calls = 0;
    const poller = createTaskPoller({
      store: storeWith({ submitted: ['bad'] }),
      runTask: async () => {
        calls++;
        throw new Error('boom');
      },
      onError: (taskId, error) =>
        errors.push(`${taskId}:${(error as Error).message}`),
    });
    await poller.pollOnce();
    await new Promise(r => setTimeout(r, 10));
    expect(calls).toBe(1);
    expect(errors).toEqual(['bad:boom']);
    expect(poller.inFlight()).toBe(0);
    await poller.stop();
  });

  it('skips tasks whose requiredCapabilities the worker did not declare', async () => {
    const started: string[] = [];
    const gate = deferred();
    const poller = createTaskPoller({
      store: storeWith({
        submitted: [
          'plain',
          { taskId: 'linux-only', requiredCapabilities: ['linux'] },
          { taskId: 'gpu-only', requiredCapabilities: ['gpu'] },
        ],
      }),
      runTask: async taskId => {
        started.push(taskId);
        await gate.promise;
      },
      capabilities: ['linux'],
      concurrency: 3,
    });

    expect(await poller.pollOnce()).toBe(2);
    expect(started.sort()).toEqual(['linux-only', 'plain']);
    gate.resolve();
    await poller.stop();
  });

  it('claims every task when capabilities are unset', async () => {
    const started: string[] = [];
    const gate = deferred();
    const poller = createTaskPoller({
      store: storeWith({
        submitted: [{ taskId: 'gpu', requiredCapabilities: ['gpu'] }],
      }),
      runTask: async taskId => {
        started.push(taskId);
        await gate.promise;
      },
      concurrency: 1,
    });

    expect(await poller.pollOnce()).toBe(1);
    expect(started).toEqual(['gpu']);
    gate.resolve();
    await poller.stop();
  });

  it('matches required capabilities across platform/arch aliases', async () => {
    const started: string[] = [];
    const gate = deferred();
    const poller = createTaskPoller({
      store: storeWith({
        submitted: [
          { taskId: 'legacy-linux', requiredCapabilities: ['linux', 'x64'] },
          { taskId: 'canonical-linux', requiredCapabilities: ['os:linux'] },
          { taskId: 'macos-task', requiredCapabilities: ['macos'] },
          { taskId: 'gpu-task', requiredCapabilities: ['gpu'] },
        ],
      }),
      runTask: async taskId => {
        started.push(taskId);
        await gate.promise;
      },
      capabilities: ['os:linux', 'arch:x64'],
      concurrency: 4,
    });

    expect(await poller.pollOnce()).toBe(2);
    expect(started.sort()).toEqual(['canonical-linux', 'legacy-linux']);
    gate.resolve();
    await poller.stop();
  });

  it('reserves specialized pools for tasks that explicitly require them', async () => {
    const started: string[] = [];
    const gate = deferred();
    const gpuPoller = createTaskPoller({
      store: storeWith({
        submitted: [
          'general-task',
          { taskId: 'linux-task', requiredCapabilities: ['linux'] },
          { taskId: 'gpu-task', requiredCapabilities: ['gpu'] },
        ],
      }),
      runTask: async taskId => {
        started.push(taskId);
        await gate.promise;
      },
      capabilities: ['os:linux', 'arch:x64', 'gpu'],
      reservedFor: ['gpu'],
      concurrency: 3,
    });
    expect(await gpuPoller.pollOnce()).toBe(1);
    expect(started).toEqual(['gpu-task']);
    gate.resolve();
    await gpuPoller.stop();

    // macOS pool only takes tasks that require macOS (alias `macos`).
    const macStarted: string[] = [];
    const macGate = deferred();
    const macPoller = createTaskPoller({
      store: storeWith({
        submitted: [
          'general-task',
          { taskId: 'mac-task', requiredCapabilities: ['macos'] },
          { taskId: 'xcode-task', requiredCapabilities: ['os:macos'] },
        ],
      }),
      runTask: async taskId => {
        macStarted.push(taskId);
        await macGate.promise;
      },
      capabilities: ['os:macos', 'arch:arm64'],
      reservedFor: ['os:macos'],
      concurrency: 3,
    });
    expect(await macPoller.pollOnce()).toBe(2);
    expect(macStarted.sort()).toEqual(['mac-task', 'xcode-task']);
    macGate.resolve();
    await macPoller.stop();

    // Opting out (`reservedFor` unset) lets a specialized worker take general work.
    const openStarted: string[] = [];
    const openGate = deferred();
    const openPoller = createTaskPoller({
      store: storeWith({
        submitted: [
          'general-task',
          { taskId: 'gpu-task', requiredCapabilities: ['gpu'] },
        ],
      }),
      runTask: async taskId => {
        openStarted.push(taskId);
        await openGate.promise;
      },
      capabilities: ['os:linux', 'gpu'],
      concurrency: 2,
    });
    expect(await openPoller.pollOnce()).toBe(2);
    expect(openStarted.sort()).toEqual(['general-task', 'gpu-task']);
    openGate.resolve();
    await openPoller.stop();
  });

  it('stop() aborts in-flight tasks and waits for them', async () => {
    let aborted = false;
    const poller = createTaskPoller({
      store: storeWith({ submitted: ['t1'] }),
      runTask: (_taskId, signal) =>
        new Promise<void>(resolve => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve();
          });
        }),
    });
    await poller.pollOnce();
    await poller.stop();
    expect(aborted).toBe(true);
    expect(poller.inFlight()).toBe(0);
  });
});
