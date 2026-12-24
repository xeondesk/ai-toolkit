import {
  createControlPlane,
  createInMemoryTaskStore,
  createPostgresArchitectureGraphStore,
  createPostgresIntelligenceStores,
} from '@ai-toolkit/control-plane';
import {
  buildArchitectureGraph,
  type ArchitectureGraph,
} from '@ai-toolkit/platform-architecture-graph';
import { createObjectStoreFromEnv } from '@ai-toolkit/platform-object-store';
import {
  createRecommendationStore,
  deriveDriftRecommendations,
  deriveRecommendations,
  deriveSecurityRecommendations,
  deriveTestQualityRecommendations,
  type SecurityAdvisory,
} from '@ai-toolkit/platform-intelligence';
import type { RepoIndex } from '@ai-toolkit/platform-repo-index';
import { baseVersion, createOsvClient } from './osv';
import {
  createRepositoryIndexer,
  type RepositoryIndexer,
} from '@ai-toolkit/repository-indexer';
import type { EngineeringRecommendation } from '@ai-toolkit/platform-intelligence';

export interface ScanRepo {
  repositoryId: string;
  /**
   * Clone source: https(s), ssh/scp-like, or a local path (dev/test).
   * Trusted configuration only — never agent- or repo-controlled values.
   */
  url: string;
  /** Stamped onto every derived recommendation for tenant-scoped queries. */
  projectId?: string;
  /** Branch or tag to scan; default HEAD. */
  ref?: string;
}

export interface ScanReport {
  repositoryId: string;
  commitSha?: string;
  recommendations: number;
  /** Architecture-drift findings converted to recommendations this scan. */
  drift?: number;
  /** Test-quality insights derived this scan. */
  testQuality?: number;
  /** Architecture graph persisted for the explorer this scan. */
  architectureGraph?: { nodes: number; edges: number };
  error?: string;
}

export interface ScanDeps {
  indexer: RepositoryIndexer;
  /** Persists derived recommendations (dedupe-keyed upsert). */
  upsertRecommendations: (
    input: Array<
      Omit<EngineeringRecommendation, 'createdAt' | 'updatedAt'> & {
        createdAt?: string;
      }
    >,
  ) => Promise<unknown>;
  /**
   * Optional advisory feed lookup for the dependency/security watch
   * (Phase 7). When provided, every declared dependency is queried and
   * `security-advisory` recommendations are derived alongside the static
   * detectors. Absent = security watch disabled.
   */
  queryAdvisories?: (dep: {
    name: string;
    version?: string;
  }) => Promise<SecurityAdvisory[]>;
  /** Max dependencies queried per scan (default 100). */
  maxAdvisoryQueries?: number;
  /**
   * Phase 6 architecture explorer: persists the revision-pinned graph for a
   * project's repository. Skipped when the repo has no `projectId`
   * (graphs are tenant-scoped). Save failures never fail the scan.
   */
  saveArchitectureGraph?: (input: {
    projectId: string;
    graph: ArchitectureGraph;
  }) => Promise<unknown>;
  /**
   * Last successfully scanned index per repository, used as the drift
   * baseline. `createScanner` supplies a shared map by default so
   * consecutive interval scans diff against each other; standalone
   * `scanRepository` calls without it skip drift detection.
   */
  previousIndexes?: Map<string, RepoIndex>;
  log?: (msg: string) => void;
}

const log = {
  info: (msg: string) => console.log(`[scanner] ${msg}`),
  warn: (msg: string) => console.warn(`[scanner] ${msg}`),
};

/** Unique declared dependencies across all manifests in the index. */
function collectDependencies(
  index: import('@ai-toolkit/platform-repo-index').RepoIndex,
): Array<{ name: string; version?: string }> {
  const seen = new Map<string, string | undefined>();
  for (const pkg of index.packages) {
    for (const name of [...pkg.dependencies, ...pkg.devDependencies]) {
      if (!seen.has(name)) {
        seen.set(name, pkg.dependencyVersions?.[name]);
      }
    }
  }
  return [...seen.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, version]) => ({ name, version }));
}

/**
 * Scans one repository: resolves the ref to a commit SHA, indexes the
 * pinned snapshot, derives recommendations, and upserts them. Per-repo
 * failures are captured in the report — one bad repo never blocks others.
 */
export async function scanRepository(
  repo: ScanRepo,
  deps: ScanDeps,
): Promise<ScanReport> {
  try {
    const ref = repo.ref ?? 'HEAD';
    const commitSha = await deps.indexer.resolveRemoteHead(
      repo.url,
      ref === 'HEAD' ? 'HEAD' : `refs/heads/${ref}`,
    );
    if (!commitSha) {
      return {
        repositoryId: repo.repositoryId,
        recommendations: 0,
        error: `could not resolve ${ref} for ${repo.url}`,
      };
    }
    const { index } = await deps.indexer.indexRemote({
      repositoryId: repo.repositoryId,
      url: repo.url,
      commitSha,
    });
    const recommendations = deriveRecommendations(index).map(r => ({
      ...r,
      projectId: repo.projectId ?? r.projectId,
    }));

    // Test quality insights: health of the indexed test files themselves.
    const testQualityRecs = deriveTestQualityRecommendations(index).map(r => ({
      ...r,
      projectId: repo.projectId ?? r.projectId,
    }));
    const testQualityCount = testQualityRecs.length;
    recommendations.push(...testQualityRecs);

    // Architecture drift: diff against the previous scan's index when the
    // scanner retains one. First scan (or restart) has no baseline.
    const baseline = deps.previousIndexes?.get(repo.repositoryId);
    let driftCount = 0;
    if (baseline && baseline.commitSha !== index.commitSha) {
      const { recommendations: driftRecs } = deriveDriftRecommendations(
        baseline,
        index,
      );
      driftCount = driftRecs.length;
      recommendations.push(
        ...driftRecs.map(r => ({
          ...r,
          projectId: repo.projectId ?? r.projectId,
        })),
      );
    }

    // Dependency/security watch: query the advisory feed for every
    // declared dependency, then derive security-advisory recommendations.
    if (deps.queryAdvisories) {
      const depsToQuery = collectDependencies(index);
      const cap = deps.maxAdvisoryQueries ?? 100;
      const advisoryMap = new Map<string, SecurityAdvisory[]>();
      for (const dep of depsToQuery.slice(0, cap)) {
        try {
          const hits = await deps.queryAdvisories(dep);
          if (hits.length > 0) advisoryMap.set(dep.name, hits);
        } catch {
          // Feed failures for one dep never block the scan.
        }
      }
      if (advisoryMap.size > 0) {
        recommendations.push(
          ...deriveSecurityRecommendations(index, advisoryMap).map(r => ({
            ...r,
            projectId: repo.projectId ?? r.projectId,
          })),
        );
      }
    }
    if (recommendations.length > 0) {
      await deps.upsertRecommendations(recommendations);
    }

    // Architecture explorer: persist the revision-pinned graph so the
    // explorer can serve it. Graphs are tenant-scoped, so a repo without a
    // projectId is skipped (fail closed). A save failure is isolated.
    let architectureGraph: ScanReport['architectureGraph'];
    if (deps.saveArchitectureGraph) {
      if (!repo.projectId) {
        deps.log?.(
          `${repo.repositoryId}: architecture graph not persisted (no projectId)`,
        );
      } else {
        try {
          const graph = buildArchitectureGraph(index);
          await deps.saveArchitectureGraph({
            projectId: repo.projectId,
            graph,
          });
          architectureGraph = {
            nodes: graph.nodes.length,
            edges: graph.edges.length,
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          deps.log?.(
            `${repo.repositoryId}: architecture graph not saved — ${message}`,
          );
        }
      }
    }

    deps.previousIndexes?.set(repo.repositoryId, index);
    deps.log?.(
      `${repo.repositoryId}@${commitSha.slice(0, 12)}: ${recommendations.length} recommendations` +
        (driftCount > 0 ? ` (${driftCount} drift)` : '') +
        (testQualityCount > 0 ? ` (${testQualityCount} test-quality)` : '') +
        (architectureGraph
          ? ` (graph: ${architectureGraph.nodes}n/${architectureGraph.edges}e)`
          : ''),
    );
    return {
      repositoryId: repo.repositoryId,
      commitSha,
      recommendations: recommendations.length,
      drift: driftCount,
      testQuality: testQualityCount,
      ...(architectureGraph ? { architectureGraph } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.log?.(`${repo.repositoryId}: scan failed — ${message}`);
    return {
      repositoryId: repo.repositoryId,
      recommendations: 0,
      error: message,
    };
  }
}

/** Scans every configured repo sequentially; returns per-repo reports. */
export async function scanOnce(
  repos: ScanRepo[],
  deps: ScanDeps,
): Promise<ScanReport[]> {
  const reports: ScanReport[] = [];
  for (const repo of repos) {
    reports.push(await scanRepository(repo, deps));
  }
  return reports;
}

export interface Scanner {
  scanOnce(): Promise<ScanReport[]>;
  start(): void;
  stop(): Promise<void>;
}

/** Interval-driven scan loop (unref'd timer; sequential per tick). */
export function createScanner(options: {
  repos: ScanRepo[];
  deps: ScanDeps;
  intervalMs?: number;
}): Scanner {
  const intervalMs = options.intervalMs ?? 3_600_000;
  // Shared baseline store so interval scans diff against the previous tick.
  const deps: ScanDeps = {
    ...options.deps,
    previousIndexes: options.deps.previousIndexes ?? new Map(),
  };
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  async function tick(): Promise<void> {
    if (running) return; // never overlap scans
    running = true;
    try {
      await scanOnce(options.repos, deps);
    } finally {
      running = false;
    }
  }

  return {
    scanOnce: () => scanOnce(options.repos, deps),
    start() {
      if (timer) return;
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
    },
    async stop() {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      // Wait for an in-flight scan to settle.
      while (running) await new Promise(r => setTimeout(r, 50));
    },
  };
}

export interface ScannerEnv {
  [key: string]: string | undefined;
}

export interface ScannerEnvOverrides {
  /** Log sink (defaults to console). */
  log?: (msg: string) => void;
  /** Persistence sinks used only when explicitly authorized (test/CI seam). */
  upsertRecommendations?: ScanDeps['upsertRecommendations'];
  saveArchitectureGraph?: ScanDeps['saveArchitectureGraph'];
}

export interface ScannerHandle {
  scanner: Scanner;
  /** True when the environment explicitly authorized persisting findings. */
  authorized: boolean;
  close(): Promise<void>;
}

/**
 * Composition root. Env contract:
 * - `AITK_SCAN_REPOS` — JSON array of `{repositoryId, url, projectId?, ref?}`.
 * - `AITK_SCAN_AUTHORIZED=1` — explicit authorization to persist derived
 *   recommendations. Without it the scanner runs in report-only dry-run mode:
 *   no autonomous side effect occurs (roadmap Phase 7 exit criterion).
 * - `AITK_SCAN_INTERVAL_MS` — scan interval (default 3600000).
 * - `AITK_SCAN_ONCE=1` — run a single scan and exit.
 * - `DATABASE_URL` — Postgres intelligence stores (migration 0007) and
 *   architecture graph store (migration 0009, when authorized);
 *   otherwise in-memory (dev only — recommendations won't persist).
 * - `AITK_OBJECT_STORE*` / `AITK_S3_*` — snapshot tarball cache via
 *   `createObjectStoreFromEnv`.
 */
export async function createScannerFromEnv(
  env: ScannerEnv = process.env,
  overrides: ScannerEnvOverrides = {},
): Promise<ScannerHandle> {
  const repos = env.AITK_SCAN_REPOS
    ? (JSON.parse(env.AITK_SCAN_REPOS) as ScanRepo[])
    : [];
  if (repos.length === 0) {
    throw new Error('AITK_SCAN_REPOS must be a non-empty JSON array');
  }

  const objectStore = createObjectStoreFromEnv(env);
  const indexer = createRepositoryIndexer({ objectStore });
  const logSink = overrides.log ?? log.info;
  const authorized = env.AITK_SCAN_AUTHORIZED === '1';

  const closers: Array<() => Promise<void>> = [];
  let upsertRecommendations: ScanDeps['upsertRecommendations'];
  let saveArchitectureGraph: ScanDeps['saveArchitectureGraph'];
  if (!authorized) {
    // Derivation and reporting still run; persistence is suppressed.
    upsertRecommendations = async input => {
      logSink(
        `dry-run: ${input.length} recommendations not persisted (set AITK_SCAN_AUTHORIZED=1)`,
      );
    };
    saveArchitectureGraph = async input => {
      logSink(
        `dry-run: architecture graph for ${input.graph.repositoryId} not persisted (set AITK_SCAN_AUTHORIZED=1)`,
      );
    };
  } else if (overrides.upsertRecommendations) {
    upsertRecommendations = overrides.upsertRecommendations;
    saveArchitectureGraph = overrides.saveArchitectureGraph;
  } else if (env.DATABASE_URL) {
    const intelligence = createPostgresIntelligenceStores({
      connectionString: env.DATABASE_URL,
    });
    const architectureGraphs = createPostgresArchitectureGraphStore({
      connectionString: env.DATABASE_URL,
    });
    closers.push(
      () => intelligence.close(),
      () => architectureGraphs.close(),
    );
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(), // unused by the scanner
      intelligence: {
        recommendations: intelligence.recommendations,
        memories: intelligence.memories,
      },
      architectureGraphs,
    });
    upsertRecommendations = input => controlPlane.upsertRecommendations(input);
    saveArchitectureGraph =
      overrides.saveArchitectureGraph ??
      (input => controlPlane.recordArchitectureGraph(input));
  } else {
    const store = createRecommendationStore();
    upsertRecommendations = input =>
      Promise.all(input.map(r => store.upsert(r)));
    saveArchitectureGraph = overrides.saveArchitectureGraph;
    log.warn(
      'DATABASE_URL unset — recommendations stored in-memory only (dev)',
    );
  }

  const osv =
    env.AITK_SCAN_SECURITY_WATCH === '0'
      ? undefined
      : createOsvClient({ endpoint: env.AITK_OSV_ENDPOINT });

  const scanner = createScanner({
    repos,
    intervalMs: env.AITK_SCAN_INTERVAL_MS
      ? Number(env.AITK_SCAN_INTERVAL_MS)
      : undefined,
    deps: {
      indexer,
      upsertRecommendations,
      saveArchitectureGraph,
      log: logSink,
      queryAdvisories: osv
        ? ({ name, version }) => osv.query(name, baseVersion(version))
        : undefined,
    },
  });

  return {
    scanner,
    authorized,
    async close() {
      await scanner.stop();
      for (const close of closers) await close();
    },
  };
}

export async function main(): Promise<void> {
  const { scanner, authorized, close } = await createScannerFromEnv();
  if (!authorized) {
    console.log(
      '[scanner] dry-run — set AITK_SCAN_AUTHORIZED=1 to persist recommendations',
    );
  }
  const once = process.env.AITK_SCAN_ONCE === '1';
  if (once) {
    const reports = await scanner.scanOnce();
    for (const r of reports) {
      console.log(
        `${r.repositoryId}: ${r.recommendations} recommendations` +
          (r.drift ? ` (${r.drift} drift)` : '') +
          (r.commitSha ? ` @ ${r.commitSha.slice(0, 12)}` : '') +
          (r.error ? ` (error: ${r.error})` : ''),
      );
    }
    await close();
    return;
  }
  scanner.start();
  console.log('[scanner] scheduled scan loop started');
  process.on('SIGINT', () => void close().then(() => process.exit(0)));
  process.on('SIGTERM', () => void close().then(() => process.exit(0)));
}
