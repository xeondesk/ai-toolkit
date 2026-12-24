import {
  canonicalizeCapabilities,
  requiredCapabilitiesSatisfied,
  type TaskStatus,
} from '@ai-toolkit/platform-contracts';
import type { TaskStore } from '@ai-toolkit/control-plane';

export interface TaskPollerOptions {
  /** Store used to discover runnable tasks (`listByStatus`). */
  store: Pick<TaskStore, 'listByStatus'>;
  /** Executes one task; receives an AbortSignal cancelled on stop(). */
  runTask: (taskId: string, signal: AbortSignal) => Promise<unknown>;
  /**
   * Statuses polled for runnable work, in priority order.
   * Default covers `submitted` plus the intermediate states `runTask` can
   * resume from after a worker crash (`validating`…`needs_changes`).
   * `waiting_approval` and terminal states are never worker-owned.
   */
  statuses?: TaskStatus[];
  /** Poll interval in ms (default 2000). */
  intervalMs?: number;
  /** Max concurrently executing tasks per process (default 1). */
  concurrency?: number;
  /**
   * Worker capability scheduling (roadmap Phase 5): when set, the poller
   * only claims tasks whose `requiredCapabilities` are satisfied by this
   * set (aliases like `linux` ↔ `os:linux` are canonicalized). Tasks with
   * no requirements always match. Undefined = accept everything (single-pool
   * dev default).
   */
  capabilities?: string[];
  /**
   * Pool reservation (macOS / Windows / GPU): when non-empty, this worker
   * only claims tasks that explicitly require at least one of these
   * capabilities. Keeps specialized pools for work that actually needs them
   * (`AITK_WORKER_ACCEPT_GENERAL=1` opts out).
   */
  reservedFor?: string[];
  /** Called when a task execution throws; the loop continues regardless. */
  onError?: (taskId: string, error: unknown) => void;
}

export interface TaskPoller {
  /** Scans once and starts up to `concurrency` tasks; returns count started. */
  pollOnce(): Promise<number>;
  /** Starts the polling loop (unref'd timer). */
  start(): void;
  /** Aborts in-flight tasks and stops the loop. */
  stop(): Promise<void>;
  /** Number of tasks currently executing in this process. */
  inFlight(): number;
}

/**
 * Worker entrypoint loop (deployed worker). Discovers tasks in the
 * configured statuses and drives `runTask` for each, bounded by
 * `concurrency`. Per-process dedup via the in-flight set; cross-process
 * safety comes from the task lease/fencing in `runTask` itself — a task
 * already driven by another live worker loses the fencing race and its
 * stale-lease guard prevents it from failing the task.
 *
 * Intermediate statuses are safe to poll because `runTask` resumes from the
 * task's current phase (see worker.ts crash-resume handling).
 */
export function createTaskPoller(options: TaskPollerOptions): TaskPoller {
  const statuses = options.statuses ?? [
    'submitted',
    'validating',
    'queued',
    'planning',
    'running',
    'verifying',
    'needs_changes',
  ];
  const intervalMs = options.intervalMs ?? 2000;
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const capabilities = options.capabilities
    ? canonicalizeCapabilities(options.capabilities)
    : undefined;
  const reservedFor = options.reservedFor?.length
    ? canonicalizeCapabilities(options.reservedFor)
    : undefined;
  const inFlightTasks = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  async function pollOnce(): Promise<number> {
    if (stopped) return 0;
    const capacity = concurrency - inFlightTasks.size;
    if (capacity <= 0) return 0;

    const candidates: string[] = [];
    for (const status of statuses) {
      const tasks = await options.store.listByStatus(status);
      for (const t of tasks) {
        const required = t.task.requiredCapabilities ?? [];
        // Pool reservation: specialized capacity (GPU / macOS / Windows) is
        // kept for tasks that explicitly ask for it.
        if (
          reservedFor &&
          !required.some(r => requiredCapabilitiesSatisfied(reservedFor, [r]))
        ) {
          continue;
        }
        // Capability scheduling: skip tasks requiring capabilities this
        // worker did not declare — another pool may serve them.
        if (
          capabilities &&
          !requiredCapabilitiesSatisfied(capabilities, required)
        ) {
          continue;
        }
        if (!inFlightTasks.has(t.task.taskId)) {
          candidates.push(t.task.taskId);
        }
      }
    }

    let started = 0;
    for (const taskId of candidates) {
      if (started >= capacity || inFlightTasks.has(taskId)) continue;
      const controller = new AbortController();
      const done = options
        .runTask(taskId, controller.signal)
        .then(() => undefined)
        .catch(error => options.onError?.(taskId, error))
        .finally(() => {
          inFlightTasks.delete(taskId);
        });
      inFlightTasks.set(taskId, { controller, done });
      started++;
    }
    return started;
  }

  function tick(): void {
    void pollOnce().catch(error => options.onError?.('<poll>', error));
  }

  return {
    pollOnce,
    start() {
      if (timer) return;
      stopped = false;
      tick();
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      for (const { controller } of inFlightTasks.values()) {
        controller.abort();
      }
      // Wait for aborted tasks to settle; runTask's finally releases
      // leases/workspaces regardless.
      await Promise.allSettled([...inFlightTasks.values()].map(t => t.done));
    },
    inFlight: () => inFlightTasks.size,
  };
}
