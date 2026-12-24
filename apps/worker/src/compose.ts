import { readFile } from 'node:fs/promises';
import { createPrivateKey, randomUUID, type KeyObject } from 'node:crypto';
import {
  createControlPlane,
  createInMemoryTaskStore,
  createInMemoryWorkerRegistry,
  createPostgresTaskStore,
  createPostgresWorkerRegistry,
  type ControlPlane,
} from '@ai-toolkit/control-plane';
import {
  createTaskPoller,
  createWorkflowWorker,
  createLeaseManager,
  createPostgresLeaseManager,
  createDurableWorkerStack,
  type TaskPoller,
  type WorkflowWorker,
} from '@ai-toolkit/workflow-worker';
import {
  createHeuristicPlanner,
  createModelPlanner,
} from '@ai-toolkit/platform-agent-planner';
import {
  createAiToolkitModelPort,
  createFakeModelPort,
  type ModelPort,
} from '@ai-toolkit/platform-model-adapters';
import {
  createModelRouter,
  type ModelDescriptor,
  type ModelRouter,
} from '@ai-toolkit/platform-model-router';
import { createInMemoryWorkflowEngine } from '@ai-toolkit/platform-workflow';
import {
  createContainerBackend,
  createGitWorktreeBackend,
  type WorkspaceBackend,
} from '@ai-toolkit/platform-sandbox';
import {
  createVerificationService,
  type CheckResultCache,
  type CommandCheck,
  type VerificationService,
} from '@ai-toolkit/verification-service';
import {
  createObjectStoreFromEnv,
  createRemoteCache,
  type RemoteCache,
} from '@ai-toolkit/platform-object-store';
import { createOpenAI } from '@ai-toolkit/openai';
import { createAnthropic } from '@ai-toolkit/anthropic';
import type { LanguageModelV3 } from '@ai-toolkit/provider';
import type { TaskSpec } from '@ai-toolkit/platform-contracts';
import { detectLocalGpu, detectWorkerProfile } from './worker-profile';

export interface WorkerEnv {
  [key: string]: string | undefined;
}

export interface ModelComposition {
  models: Record<string, ModelPort>;
  router: ModelRouter;
  /** The primary model port (for an optional model-driven planner). */
  primary?: ModelPort;
}

export interface WorkerComposition {
  controlPlane: ControlPlane;
  worker: WorkflowWorker;
  poller: TaskPoller;
  /** Identity registered in the worker registry (stable for this process). */
  workerId: string;
  /** Normalized capabilities advertised to the registry and capability scheduler. */
  capabilities: string[];
  /** Worker pool derived from platform/GPU profile (e.g. `linux-cpu`, `linux-gpu`). */
  pool: string;
  /** Capabilities reserving this worker for tasks that explicitly require them. */
  reservedFor: string[];
  /** True when DATABASE_URL-backed stores/engine/leases are in use. */
  durable: boolean;
  /** Active workspace isolation backend (container or git worktree). */
  isolation: 'container' | 'git-worktree';
  close(): Promise<void>;
}

const log = {
  info: (msg: string) => console.log(`[worker] ${msg}`),
  warn: (msg: string) => console.warn(`[worker] ${msg}`),
};

/**
 * Resolves local repository checkouts for tasks. Mirrors the api publisher
 * convention: `AITK_REPOSITORY_PATHS` (JSON repoId→path) wins over the
 * single-checkout `AITK_REPOSITORY_ROOT` dev fallback.
 */
export function repositoryPathForFromEnv(
  env: WorkerEnv,
): ((task: TaskSpec) => string | undefined) | undefined {
  const explicit = env.AITK_REPOSITORY_PATHS
    ? (JSON.parse(env.AITK_REPOSITORY_PATHS) as Record<string, string>)
    : undefined;
  const root = env.AITK_REPOSITORY_ROOT;
  if (!explicit && !root) return undefined;
  return task => explicit?.[task.repository.repositoryId] ?? root;
}

/**
 * Composes ModelPorts + a ModelRouter from env. Supported providers:
 * `openai`, `anthropic`, and `fake` (deterministic dev model).
 *
 * Env contract:
 * - `AITK_MODEL_PROVIDER` = openai | anthropic | fake (unset → fake + warning)
 * - `AITK_MODEL_ID` — provider model id (e.g. `gpt-4o`, `claude-sonnet-4-5`)
 * - `AITK_MODEL_BASE_URL` — optional provider endpoint override
 * - API keys: `AITK_<PROVIDER>_API_KEY` falls back to the provider-standard
 *   `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`.
 * - `AITK_MODEL_QUALITY_TIER` (number), `AITK_MODEL_CONTEXT_TOKENS` —
 *   optional descriptor hints.
 */
export function createModelsFromEnv(
  env: WorkerEnv = process.env,
): ModelComposition {
  const provider = env.AITK_MODEL_PROVIDER ?? 'fake';
  const modelId = env.AITK_MODEL_ID ?? 'test-model';
  const modelRef = `${provider}:${modelId}`;
  const qualityTier = env.AITK_MODEL_QUALITY_TIER
    ? Number(env.AITK_MODEL_QUALITY_TIER)
    : undefined;
  const contextWindowTokens = env.AITK_MODEL_CONTEXT_TOKENS
    ? Number(env.AITK_MODEL_CONTEXT_TOKENS)
    : undefined;

  let port: ModelPort;
  if (provider === 'fake') {
    if (!env.AITK_MODEL_PROVIDER) {
      log.warn(
        'AITK_MODEL_PROVIDER unset — using the deterministic fake model (dev only)',
      );
    }
    port = createFakeModelPort({ modelRef });
  } else if (provider === 'openai' || provider === 'anthropic') {
    const upper = provider.toUpperCase();
    const apiKey = env[`AITK_${upper}_API_KEY`] ?? env[`${upper}_API_KEY`];
    if (!apiKey) {
      throw new Error(
        `AITK_MODEL_PROVIDER=${provider} requires AITK_${upper}_API_KEY or ${upper}_API_KEY`,
      );
    }
    const baseURL = env.AITK_MODEL_BASE_URL;
    const sdk =
      provider === 'openai'
        ? createOpenAI({ apiKey, baseURL })
        : createAnthropic({ apiKey, baseURL });
    // Provider model-id unions are closed; env-configured ids are validated
    // by the provider at request time.
    const languageModel = (
      sdk as unknown as { chat(modelId: string): LanguageModelV3 }
    ).chat(modelId);
    port = createAiToolkitModelPort({ model: languageModel, modelRef });
  } else {
    throw new Error(`unsupported AITK_MODEL_PROVIDER '${provider}'`);
  }

  const descriptor: ModelDescriptor = {
    modelRef,
    provider,
    capabilities: {
      text: true,
      tools: true,
      vision: false,
      structuredOutput: false,
      streaming: false,
    },
    limits: { contextWindowTokens },
    cost: {},
    qualityTier,
    healthy: true,
  };
  return {
    models: { [modelRef]: port },
    router: createModelRouter([descriptor]),
    primary: port,
  };
}

/**
 * Verification service from env. `AITK_VERIFICATION_PRIVATE_KEY_PATH` (or
 * `_PRIVATE_KEY` PEM) selects a persistent ed25519 signing key so manifests
 * stay verifiable by the api publisher across restarts; otherwise an
 * ephemeral keypair is generated (dev). `AITK_VERIFICATION_CHECKS` accepts a
 * JSON array of `{id, command, timeoutMs?}` shell checks.
 */
export async function createVerificationFromEnv(
  env: WorkerEnv = process.env,
  options: {
    cacheForTenant?: (tenantId: string) => CheckResultCache | undefined;
    toolchainFingerprint?: Record<string, string>;
  } = {},
): Promise<VerificationService> {
  let signingKey: KeyObject | undefined;
  const keyPath = env.AITK_VERIFICATION_PRIVATE_KEY_PATH;
  const keyPem = env.AITK_VERIFICATION_PRIVATE_KEY;
  if (keyPath) {
    signingKey = createPrivateKey(await readFile(keyPath, 'utf8'));
  } else if (keyPem) {
    signingKey = createPrivateKey(keyPem);
  }
  const checks = env.AITK_VERIFICATION_CHECKS
    ? (JSON.parse(env.AITK_VERIFICATION_CHECKS) as CommandCheck[])
    : undefined;
  // Cross-platform cache isolation: the service always includes OS/arch; the
  // worker adds its Node version, isolation backend and any pinned toolchain
  // identity (`AITK_TOOLCHAIN_FINGERPRINT` JSON object of strings).
  let envFingerprint: Record<string, string> = {};
  if (env.AITK_TOOLCHAIN_FINGERPRINT) {
    const parsed: unknown = JSON.parse(env.AITK_TOOLCHAIN_FINGERPRINT);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Object.values(parsed).some(v => typeof v !== 'string')
    ) {
      throw new Error(
        'AITK_TOOLCHAIN_FINGERPRINT must be a JSON object of string values',
      );
    }
    envFingerprint = parsed as Record<string, string>;
  }
  const toolchainFingerprint = {
    node: process.versions.node,
    ...envFingerprint,
    ...options.toolchainFingerprint,
  };
  return createVerificationService({
    verifierIdentity: env.AITK_VERIFICATION_IDENTITY ?? 'workflow-worker',
    signingKey,
    cacheForTenant: options.cacheForTenant,
    toolchainFingerprint,
    policy:
      checks || env.AITK_VERIFICATION_POLICY_VERSION
        ? {
            policyVersion:
              env.AITK_VERIFICATION_POLICY_VERSION ?? 'env-checks-1',
            checks: checks ?? [],
          }
        : undefined,
  });
}

/**
 * Workspace isolation backend from env (decision D3). Generated code should
 * run with `AITK_WORKSPACE_BACKEND=container`: every command executes in an
 * ephemeral container with `--network none`, `--read-only`, `--tmpfs /tmp`,
 * memory/CPU caps, and only the disposable worktree mounted.
 *
 * Env contract:
 * - `AITK_WORKSPACE_BACKEND` = container | git-worktree (default git-worktree)
 * - `AITK_WORKSPACES_DIR` — optional parent directory for worktrees
 * - `AITK_WORKSPACE_IMAGE` — container image (default alpine:3.20)
 * - `AITK_CONTAINER_NETWORK` = none | bridge (default none; fail closed)
 * - `AITK_CONTAINER_MEMORY_MB`, `AITK_CONTAINER_CPUS` — resource caps
 */
export function createWorkspaceBackendFromEnv(env: WorkerEnv = process.env): {
  backend: WorkspaceBackend;
  isolation: 'container' | 'git-worktree';
} {
  const kind = env.AITK_WORKSPACE_BACKEND ?? 'git-worktree';
  const workspacesDir = env.AITK_WORKSPACES_DIR;
  if (kind === 'git-worktree') {
    return {
      backend: createGitWorktreeBackend({ workspacesDir }),
      isolation: 'git-worktree',
    };
  }
  if (kind === 'container') {
    const network = env.AITK_CONTAINER_NETWORK ?? 'none';
    if (network !== 'none' && network !== 'bridge') {
      throw new Error(
        `unsupported AITK_CONTAINER_NETWORK '${network}' (expected none | bridge)`,
      );
    }
    return {
      backend: createContainerBackend({
        workspacesDir,
        image: env.AITK_WORKSPACE_IMAGE,
        network,
        memoryMb: env.AITK_CONTAINER_MEMORY_MB
          ? Number(env.AITK_CONTAINER_MEMORY_MB)
          : undefined,
        cpus: env.AITK_CONTAINER_CPUS
          ? Number(env.AITK_CONTAINER_CPUS)
          : undefined,
      }),
      isolation: 'container',
    };
  }
  throw new Error(
    `unsupported AITK_WORKSPACE_BACKEND '${kind}' (expected container | git-worktree)`,
  );
}

/**
 * Composition root for the deployed worker process. With `DATABASE_URL` the
 * task store, durable workflow engine, agent-run memo and leases are all
 * Postgres-backed; without it everything is in-memory (single-process dev).
 */
function positiveMs(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number of milliseconds`);
  }
  return parsed;
}

export async function createWorkerFromEnv(
  env: WorkerEnv = process.env,
): Promise<WorkerComposition> {
  const connectionString = env.DATABASE_URL;
  const durable = Boolean(connectionString);
  const workerId = env.AITK_WORKER_ID?.trim() || `worker_${randomUUID()}`;
  const workerVersion = env.AITK_WORKER_VERSION?.trim() || '0.1.0';
  const heartbeatIntervalMs = positiveMs(
    env.AITK_WORKER_HEARTBEAT_MS,
    10_000,
    'AITK_WORKER_HEARTBEAT_MS',
  );
  // The registry TTL is 3× the heartbeat interval (never below the 30s
  // default) so a live worker refreshes well before its row goes stale.
  const workerTtlMs = Math.max(30_000, heartbeatIntervalMs * 3);

  const store = connectionString
    ? createPostgresTaskStore({ connectionString })
    : createInMemoryTaskStore();
  const workerRegistry = connectionString
    ? createPostgresWorkerRegistry({ connectionString })
    : createInMemoryWorkerRegistry();
  const controlPlane = createControlPlane({ store, workerRegistry });

  const models = createModelsFromEnv(env);

  // Phase 5 remote cache for verification checks: enabled via
  // AITK_VERIFICATION_CACHE=1 plus an object store (AITK_OBJECT_STORE /
  // AITK_OBJECT_STORE_ROOT for fs, AITK_S3_* for S3/MinIO). One RemoteCache
  // per projectId keeps tenant isolation inside the shared store.
  let cacheForTenant:
    | ((tenantId: string) => CheckResultCache | undefined)
    | undefined;
  if (env.AITK_VERIFICATION_CACHE === '1') {
    const store = createObjectStoreFromEnv(env);
    if (store) {
      const caches = new Map<string, RemoteCache>();
      cacheForTenant = (tenantId: string) => {
        let cache = caches.get(tenantId);
        if (!cache) {
          cache = createRemoteCache({ store, tenantId });
          caches.set(tenantId, cache);
        }
        return cache;
      };
      log.info('verification check cache enabled (remote)');
    } else {
      log.warn(
        'AITK_VERIFICATION_CACHE=1 but no object store configured — cache disabled',
      );
    }
  }

  const repositoryPathFor = repositoryPathForFromEnv(env);
  const { backend: workspaceBackend, isolation } =
    createWorkspaceBackendFromEnv(env);
  const verification = await createVerificationFromEnv(env, {
    cacheForTenant,
    toolchainFingerprint: { isolation },
  });

  // Test-only crash injection (OPEN-ISSUES #4): AITK_CRASH_AT names a
  // deterministic execution point; the worker SIGKILLs itself on first hit
  // so crash-resume behavior can be exercised against a real process.
  const crashAt = env.AITK_CRASH_AT;
  const crashHook = crashAt
    ? (point: string) => {
        if (point === crashAt) {
          console.error(
            `[worker] AITK_CRASH_AT=${crashAt} reached — simulating crash`,
          );
          process.kill(process.pid, 'SIGKILL');
        }
      }
    : undefined;

  // Model-driven planner is opt-in: AITK_MODEL_PLANNER=1 uses the primary
  // model with the heuristic planner as fallback.
  const planner =
    env.AITK_MODEL_PLANNER === '1' && models.primary
      ? createModelPlanner({
          model: models.primary,
          fallback: createHeuristicPlanner(),
        })
      : undefined;

  const closers: Array<() => Promise<void>> = [];
  if ('close' in workerRegistry) {
    const closable = workerRegistry as { close(): Promise<void> };
    closers.push(() => closable.close());
  }
  let workerDeps: Parameters<typeof createWorkflowWorker>[0];

  if (connectionString) {
    const stack = createDurableWorkerStack({ connectionString, workerId });
    const leases = createPostgresLeaseManager({
      connectionString,
      workerId,
    });
    closers.push(
      () => stack.close(),
      () => leases.close(),
    );
    workerDeps = {
      controlPlane,
      engine: createInMemoryWorkflowEngine(), // unused on the durable path
      durableEngine: stack.durableEngine,
      planLevelExecutor: stack.planLevelExecutor,
      agentRunMemo: stack.agentRunMemo,
      models: models.models,
      router: models.router,
      planner,
      repositoryPathFor,
      verification,
      leases,
      workspaceBackend,
      crashHook,
    };
  } else {
    const leases = createLeaseManager();
    workerDeps = {
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      models: models.models,
      router: models.router,
      planner,
      repositoryPathFor,
      verification,
      leases,
      workspaceBackend,
      crashHook,
    };
  }

  const worker = createWorkflowWorker(workerDeps);

  // Worker identity (blueprint `05` §2–3, roadmap Phase 5): advertise the
  // platform/arch/GPU capability profile in the shared registry, then
  // heartbeat before the TTL expires. The poller claims only tasks whose
  // required capabilities this worker satisfies; specialized pools (GPU,
  // macOS, Windows) are reserved for tasks that explicitly require them.
  const gpuInfo = await detectLocalGpu(env);
  const profile = detectWorkerProfile(env, { isolation, gpu: gpuInfo });
  const registered = await controlPlane.registerWorker({
    workerId,
    capabilities: profile.capabilities,
    version: workerVersion,
    metadata: { ...profile.metadata, pid: String(process.pid) },
    ttlMs: workerTtlMs,
  });
  const capabilities = registered.capabilities;
  const heartbeatTimer = setInterval(() => {
    void controlPlane.heartbeatWorker(workerId, workerTtlMs).catch(error => {
      log.warn(`worker heartbeat failed for ${workerId}: ${String(error)}`);
    });
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();
  log.info(
    `registered ${workerId} in pool ${profile.pool}` +
      (capabilities.length > 0 ? ` (${capabilities.join(', ')})` : ''),
  );

  const poller = createTaskPoller({
    store,
    runTask: (taskId, signal) => worker.runTask(taskId, signal),
    intervalMs: env.AITK_WORKER_POLL_MS
      ? Number(env.AITK_WORKER_POLL_MS)
      : undefined,
    concurrency: env.AITK_WORKER_CONCURRENCY
      ? Number(env.AITK_WORKER_CONCURRENCY)
      : undefined,
    // Capability + pool scheduling: the worker only claims tasks whose
    // requiredCapabilities it satisfies; reserved pools only take tasks that
    // explicitly require them (AITK_WORKER_ACCEPT_GENERAL=1 opts out).
    capabilities,
    reservedFor: profile.reservedFor,
    onError: (taskId, error) =>
      log.warn(`task ${taskId} failed: ${String(error)}`),
  });

  if ('close' in store) {
    closers.push(() => (store as { close(): Promise<void> }).close());
  }
  return {
    controlPlane,
    worker,
    poller,
    workerId,
    capabilities,
    pool: profile.pool,
    reservedFor: profile.reservedFor,
    durable,
    isolation,
    async close() {
      // Drain-before-upgrade: stop claiming work, stop heartbeats, then mark
      // the identity draining so inventory never reports a retired worker as
      // online.
      await poller.stop();
      clearInterval(heartbeatTimer);
      await controlPlane.drainWorker(workerId).catch(error => {
        log.warn(`worker drain failed for ${workerId}: ${String(error)}`);
      });
      for (const close of closers) await close();
    },
  };
}
