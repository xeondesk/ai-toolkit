import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createInMemoryArchitectureGraphStore } from '@ai-toolkit/control-plane';
import {
  buildArchitectureGraph,
  type ArchitectureGraph,
} from '@ai-toolkit/platform-architecture-graph';
import { createRecommendationStore } from '@ai-toolkit/platform-intelligence';
import { createRepositoryIndexer } from '@ai-toolkit/repository-indexer';
import { createScannerFromEnv, scanOnce, type ScanRepo } from './index';

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** Repo with an exported symbol and no test file → coverage findings. */
function makeRepo(): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'aitk-scan-src-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(
    join(repo, 'src.ts'),
    'export function uncovered() {\n  return 42;\n}\n',
  );
  writeFileSync(
    join(repo, 'package.json'),
    '{"name":"fixture","dependencies":{"lodash":"^4.0.0"}}\n',
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function deps() {
  const store = createRecommendationStore();
  const upserted: string[] = [];
  return {
    store,
    upserted,
    deps: {
      indexer: createRepositoryIndexer(),
      upsertRecommendations: async (
        input: Array<Parameters<typeof store.upsert>[0]>,
      ) => {
        upserted.push(...input.map(r => r.dedupeKey));
        return Promise.all(input.map(r => store.upsert(r)));
      },
    },
  };
}

describe('scan runner', () => {
  it('indexes a repo at resolved HEAD and upserts project-stamped recommendations', async () => {
    const { repo, sha } = makeRepo();
    const { store, deps: d } = deps();
    const repos: ScanRepo[] = [
      { repositoryId: 'repo_scan', url: repo, projectId: 'proj_1' },
    ];

    const [report] = await scanOnce(repos, d);
    expect(report!.error).toBeUndefined();
    expect(report!.commitSha).toBe(sha);
    expect(report!.recommendations).toBeGreaterThan(0);

    const listed = await store.list({ repositoryId: 'repo_scan' });
    expect(listed.length).toBe(report!.recommendations);
    expect(listed.every(r => r.projectId === 'proj_1')).toBe(true);
    expect(listed.every(r => r.sourceRevision === sha)).toBe(true);
  });

  it('a failing repo reports an error without blocking the rest', async () => {
    const { repo } = makeRepo();
    const { deps: d } = deps();
    const reports = await scanOnce(
      [
        {
          repositoryId: 'repo_bad',
          url: join(tmpdir(), 'aitk-does-not-exist-xyz'),
        },
        { repositoryId: 'repo_ok', url: repo },
      ],
      d,
    );
    expect(reports[0]!.error).toBeDefined();
    expect(reports[0]!.recommendations).toBe(0);
    expect(reports[1]!.error).toBeUndefined();
    expect(reports[1]!.recommendations).toBeGreaterThan(0);
  });

  it('derives architecture-drift recommendations between consecutive scans', async () => {
    const { repo } = makeRepo();
    const store = createRecommendationStore();
    const previousIndexes = new Map();
    const scanDeps = {
      indexer: createRepositoryIndexer(),
      upsertRecommendations: (
        input: Array<Parameters<typeof store.upsert>[0]>,
      ) => Promise.all(input.map(r => store.upsert(r))),
      previousIndexes,
    };
    const repos: ScanRepo[] = [{ repositoryId: 'repo_drift', url: repo }];

    const [first] = await scanOnce(repos, scanDeps);
    expect(first!.drift ?? 0).toBe(0); // no baseline on first scan

    // Add a dependency → dependency-added drift on the next scan.
    writeFileSync(
      join(repo, 'package.json'),
      '{"name":"fixture","dependencies":{"lodash":"^4.0.0","react":"^19.0.0"}}\n',
    );
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'add react']);

    const [second] = await scanOnce(repos, scanDeps);
    expect(second!.error).toBeUndefined();
    expect(second!.drift).toBeGreaterThan(0);

    const listed = await store.list({
      repositoryId: 'repo_drift',
      kind: 'architecture-drift',
    });
    expect(listed.length).toBeGreaterThan(0);
    expect(
      listed.some(
        r =>
          r.dedupeKey.includes('dependency-added') &&
          r.dedupeKey.includes('react'),
      ),
    ).toBe(true);
    expect(listed[0]!.sourceRevision).toBe(second!.commitSha);
  });

  it('derives security-advisory recommendations via the advisory feed', async () => {
    const { repo } = makeRepo();
    const store = createRecommendationStore();
    const queried: string[] = [];
    const reports = await scanOnce(
      [{ repositoryId: 'repo_sec', url: repo, projectId: 'proj_1' }],
      {
        indexer: createRepositoryIndexer(),
        upsertRecommendations: input =>
          Promise.all(input.map(r => store.upsert(r))),
        queryAdvisories: async ({ name, version }) => {
          queried.push(`${name}@${version ?? ''}`);
          return name === 'lodash'
            ? [
                {
                  id: 'GHSA-test',
                  summary: 'test advisory',
                  severity: 'HIGH',
                  score: 7.5,
                },
              ]
            : [];
        },
      },
    );
    expect(reports[0]!.error).toBeUndefined();
    expect(queried).toContain('lodash@^4.0.0');
    const listed = await store.list({ repositoryId: 'repo_sec' });
    const sec = listed.filter(r => r.kind === 'security-advisory');
    expect(sec).toHaveLength(1);
    expect(sec[0]!.dedupeKey).toBe('security-advisory:lodash');
    expect(sec[0]!.projectId).toBe('proj_1');
    expect(sec[0]!.confidence).toBe('high');
  });

  it('derives evidence-linked test-quality insights from the indexed tests', async () => {
    const { repo } = makeRepo();
    writeFileSync(
      join(repo, 'orphan.test.ts'),
      'export const x = 1;\n' + '// padding\n'.repeat(4_000),
    );
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'add orphan test']);
    const sha = git(repo, ['rev-parse', 'HEAD']);

    const store = createRecommendationStore();
    const [report] = await scanOnce(
      [{ repositoryId: 'repo_quality', url: repo, projectId: 'proj_1' }],
      {
        indexer: createRepositoryIndexer(),
        upsertRecommendations: input =>
          Promise.all(input.map(r => store.upsert(r))),
      },
    );
    expect(report!.error).toBeUndefined();
    expect(report!.testQuality).toBe(2); // oversized + unmapped subject
    const quality = await store.list({
      repositoryId: 'repo_quality',
      kind: 'test-quality',
    });
    expect(quality).toHaveLength(2);
    expect(quality.every(r => r.sourceRevision === sha)).toBe(true);
    expect(quality.every(r => r.evidence.length > 0)).toBe(true);
    expect(quality.map(r => r.dedupeKey)).toContain(
      'test-quality:oversized-test:orphan.test.ts',
    );
    expect(quality.map(r => r.dedupeKey)).toContain(
      'test-quality:unmapped-subject:orphan.test.ts',
    );
  });

  it('persists a revision-pinned architecture graph for project-scoped repos', async () => {
    const { repo, sha } = makeRepo();
    const graphs = createInMemoryArchitectureGraphStore();
    const saved: Array<{ projectId: string; graph: ArchitectureGraph }> = [];
    const [report] = await scanOnce(
      [{ repositoryId: 'repo_graph', url: repo, projectId: 'proj_1' }],
      {
        indexer: createRepositoryIndexer(),
        upsertRecommendations: async () => [],
        saveArchitectureGraph: async input => {
          saved.push(input);
          return graphs.save(input);
        },
      },
    );
    expect(report!.error).toBeUndefined();
    expect(report!.architectureGraph?.nodes).toBeGreaterThan(0);
    expect(report!.architectureGraph?.edges).toBeGreaterThan(0);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.projectId).toBe('proj_1');

    const stored = await graphs.getLatest('proj_1', 'repo_graph');
    expect(stored?.revision).toBe(sha);
    const kinds = new Set(stored!.graph.nodes.map(n => n.kind));
    expect(kinds.has('file')).toBe(true);
    expect(kinds.has('repository')).toBe(true);
    // Graph edges carry revision provenance from the pinned snapshot.
    expect(stored!.graph.edges.every(e => e.provenance.revision === sha)).toBe(
      true,
    );
  });

  it('skips graph persistence without a projectId and isolates save failures', async () => {
    const { repo } = makeRepo();
    const saved: string[] = [];
    const messages: string[] = [];
    const [unscoped] = await scanOnce(
      [{ repositoryId: 'repo_no_project', url: repo }],
      {
        indexer: createRepositoryIndexer(),
        upsertRecommendations: async () => [],
        saveArchitectureGraph: async input => {
          saved.push(input.projectId);
        },
        log: msg => messages.push(msg),
      },
    );
    expect(unscoped!.error).toBeUndefined();
    expect(unscoped!.architectureGraph).toBeUndefined();
    expect(saved).toHaveLength(0);
    expect(
      messages.some(m => m.includes('architecture graph not persisted')),
    ).toBe(true);

    const [failed] = await scanOnce(
      [{ repositoryId: 'repo_graph_fail', url: repo, projectId: 'proj_1' }],
      {
        indexer: createRepositoryIndexer(),
        upsertRecommendations: async () => [],
        saveArchitectureGraph: async () => {
          throw new Error('store down');
        },
        log: msg => messages.push(msg),
      },
    );
    expect(failed!.error).toBeUndefined();
    expect(failed!.architectureGraph).toBeUndefined();
    expect(messages.some(m => m.includes('architecture graph not saved'))).toBe(
      true,
    );
  });

  it('builds the same architecture graph shape the explorer persists', async () => {
    const { repo, sha } = makeRepo();
    const indexer = createRepositoryIndexer();
    const info = await indexer.indexRemote({
      repositoryId: 'repo_shape',
      url: repo,
      commitSha: sha,
    });
    const graph = buildArchitectureGraph(info.index);
    expect(graph.repositoryId).toBe('repo_shape');
    expect(graph.revision).toBe(sha);
    expect(graph.nodes.some(n => n.path === 'src.ts')).toBe(true);
  });

  it('persists findings only when explicitly authorized by the environment', async () => {
    const { repo } = makeRepo();
    const writes: unknown[][] = [];
    const messages: string[] = [];
    const env = {
      AITK_SCAN_REPOS: JSON.stringify([
        { repositoryId: 'repo_auth', url: repo, projectId: 'proj_1' },
      ]),
      AITK_SCAN_SECURITY_WATCH: '0',
    };
    const overrides = {
      log: (msg: string) => messages.push(msg),
      upsertRecommendations: async (input: unknown[]) => {
        writes.push(input);
      },
    };

    const dry = await createScannerFromEnv(env, overrides);
    expect(dry.authorized).toBe(false);
    const [dryReport] = await dry.scanner.scanOnce();
    expect(dryReport!.recommendations).toBeGreaterThan(0);
    expect(writes).toHaveLength(0);
    expect(messages.some(m => m.startsWith('dry-run:'))).toBe(true);
    await dry.close();

    const authorized = await createScannerFromEnv(
      { ...env, AITK_SCAN_AUTHORIZED: '1' },
      overrides,
    );
    expect(authorized.authorized).toBe(true);
    const [authReport] = await authorized.scanner.scanOnce();
    expect(authReport!.recommendations).toBe(dryReport!.recommendations);
    expect(writes).toHaveLength(1);
    await authorized.close();
  });
});
