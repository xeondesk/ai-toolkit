import { createWorkerFromEnv } from './compose';

/**
 * Deployed workflow-worker entrypoint. Composes the task store, durable
 * workflow engine, model ports, verification service and lease manager from
 * env (see compose.ts), then polls for `submitted` tasks and drives them via
 * `createWorkflowWorker.runTask`.
 *
 * Env summary (full contract in compose.ts):
 * - `DATABASE_URL` — Postgres task store + durable engine + leases (required
 *   for multi-process deployments; unset → in-memory dev mode)
 * - `AITK_MODEL_PROVIDER`/`AITK_MODEL_ID` + provider API key — real models;
 *   unset → deterministic fake model
 * - `AITK_REPOSITORY_PATHS`/`AITK_REPOSITORY_ROOT` — local repo checkouts
 * - `AITK_WORKER_POLL_MS`, `AITK_WORKER_CONCURRENCY`, `AITK_WORKER_ID`
 * - `AITK_CRASH_AT` — test-only: SIGKILL the worker at a named execution
 *   point (`model_call`, `tool_request`, `before_agent_run`,
 *   `after_agent_run`, `before_verify`, ...) to exercise crash-resume
 */
async function main(): Promise<void> {
  const composition = await createWorkerFromEnv();
  console.log(
    `[worker] starting (store=${composition.durable ? 'postgres' : 'memory'}, ` +
      `poll=${process.env.AITK_WORKER_POLL_MS ?? 2000}ms)`,
  );
  composition.poller.start();

  const shutdown = async (signal: string) => {
    console.log(`[worker] ${signal} received — draining`);
    await composition.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // Windows consoles emit SIGBREAK (Ctrl+Break) rather than SIGTERM.
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
}

void main().catch(error => {
  console.error('[worker] fatal:', error);
  process.exit(1);
});
