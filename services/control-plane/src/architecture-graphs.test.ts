import { describe, expect, it } from 'vitest';
import type {
  ArchitectureGraph,
  GraphEdge,
  GraphNode,
} from '@ai-toolkit/platform-architecture-graph';
import {
  ArchitectureGraphValidationError,
  computeArchitectureImpact,
  createInMemoryArchitectureGraphStore,
  normalizeImpactPath,
} from './architecture-graphs';
import { createControlPlane } from './control-plane';
import { createInMemoryTaskStore } from './in-memory-task-store';

const REV = '1'.repeat(40);

function node(
  id: string,
  kind: GraphNode['kind'],
  label: string,
  path?: string,
): GraphNode {
  return {
    id,
    kind,
    label,
    ...(path !== undefined ? { path } : {}),
    revision: REV,
  };
}

function edge(from: string, to: string, kind: GraphEdge['kind']): GraphEdge {
  return {
    id: `${from}|${kind}|${to}`,
    from,
    to,
    kind,
    basis: 'static',
    provenance: {
      extractor: 'test',
      revision: REV,
      confidence: 'high',
      observedAt: '2026-01-01T00:00:00.000Z',
    },
  };
}

function fixtureGraph(revision = REV): ArchitectureGraph {
  return {
    schemaVersion: '1.0',
    repositoryId: 'repo_arch',
    revision,
    nodes: [
      node('repo:repo_arch', 'repository', 'repo_arch'),
      node('package:@acme/core', 'package', '@acme/core', 'packages/core'),
      node('package:@acme/web', 'package', '@acme/web', 'packages/web'),
      node(
        'file:packages/core/src/a.ts',
        'file',
        'packages/core/src/a.ts',
        'packages/core/src/a.ts',
      ),
      node(
        'file:packages/core/src/b.ts',
        'file',
        'packages/core/src/b.ts',
        'packages/core/src/b.ts',
      ),
      node(
        'file:packages/web/src/c.ts',
        'file',
        'packages/web/src/c.ts',
        'packages/web/src/c.ts',
      ),
      node(
        'file:packages/web/src/d.ts',
        'file',
        'packages/web/src/d.ts',
        'packages/web/src/d.ts',
      ),
      node(
        'test:packages/core/src/a.test.ts',
        'test',
        'packages/core/src/a.test.ts',
        'packages/core/src/a.test.ts',
      ),
    ],
    edges: [
      edge(
        'file:packages/core/src/b.ts',
        'file:packages/core/src/a.ts',
        'imports',
      ),
      edge(
        'file:packages/web/src/c.ts',
        'file:packages/core/src/b.ts',
        'imports',
      ),
      edge(
        'file:packages/web/src/d.ts',
        'file:packages/web/src/c.ts',
        'imports',
      ),
      edge('package:@acme/web', 'package:@acme/core', 'depends_on'),
      edge(
        'test:packages/core/src/a.test.ts',
        'file:packages/core/src/a.ts',
        'tests',
      ),
    ],
  };
}

describe('architecture graph store', () => {
  it('saves a summary and replaces the graph on a newer revision', async () => {
    const store = createInMemoryArchitectureGraphStore({
      now: () => new Date('2026-02-01T00:00:00.000Z'),
    });
    const first = await store.save({
      projectId: 'proj_1',
      graph: fixtureGraph(),
    });
    expect(first).toEqual({
      projectId: 'proj_1',
      repositoryId: 'repo_arch',
      revision: REV,
      nodeCount: 8,
      edgeCount: 5,
      updatedAt: '2026-02-01T00:00:00.000Z',
    });

    const nextRev = '2'.repeat(40);
    const updated = await store.save({
      projectId: 'proj_1',
      graph: fixtureGraph(nextRev),
      updatedAt: '2026-02-02T00:00:00.000Z',
    });
    expect(updated.revision).toBe(nextRev);
    expect(updated.updatedAt).toBe('2026-02-02T00:00:00.000Z');

    const stored = await store.getLatest('proj_1', 'repo_arch');
    expect(stored?.revision).toBe(nextRev);
    expect(stored?.graph.revision).toBe(nextRev);
  });

  it('isolates graphs per project tenant and lists by project', async () => {
    const store = createInMemoryArchitectureGraphStore();
    await store.save({ projectId: 'proj_a', graph: fixtureGraph() });
    await store.save({ projectId: 'proj_b', graph: fixtureGraph() });

    expect(await store.getLatest('proj_c', 'repo_arch')).toBeUndefined();
    expect(await store.list('proj_a')).toHaveLength(1);
    expect((await store.list('proj_a'))[0]!.projectId).toBe('proj_a');
    expect(await store.list('proj_c')).toEqual([]);
    expect(await store.list()).toHaveLength(2);
  });

  it('clones graphs so callers cannot mutate stored state', async () => {
    const store = createInMemoryArchitectureGraphStore();
    const input = fixtureGraph();
    await store.save({ projectId: 'proj_1', graph: input });
    input.nodes.length = 0;

    const stored = await store.getLatest('proj_1', 'repo_arch');
    expect(stored?.graph.nodes).toHaveLength(8);

    stored!.graph.nodes.length = 0;
    const again = await store.getLatest('proj_1', 'repo_arch');
    expect(again?.graph.nodes).toHaveLength(8);
  });

  it('rejects malformed save input', async () => {
    const store = createInMemoryArchitectureGraphStore();
    await expect(
      store.save({ projectId: '   ', graph: fixtureGraph() }),
    ).rejects.toThrow(ArchitectureGraphValidationError);
    await expect(
      store.save({
        projectId: 'proj_1',
        graph: {
          ...fixtureGraph(),
          nodes: 'nope',
        } as unknown as ArchitectureGraph,
      }),
    ).rejects.toThrow(ArchitectureGraphValidationError);
    await expect(
      store.save({
        projectId: 'proj_1',
        graph: fixtureGraph(),
        updatedAt: 'not-a-date',
      }),
    ).rejects.toThrow(ArchitectureGraphValidationError);
    expect(await store.list()).toEqual([]);
  });

  it('rejects invalid impact paths', () => {
    expect(normalizeImpactPath('./src/a.ts')).toBe('src/a.ts');
    expect(normalizeImpactPath('/src/a.ts')).toBe('src/a.ts');
    expect(normalizeImpactPath('src\\a.ts')).toBe('src/a.ts');
    expect(() => normalizeImpactPath('../secrets.txt')).toThrow(
      ArchitectureGraphValidationError,
    );
    expect(() => normalizeImpactPath('src/../a.ts')).toThrow(
      ArchitectureGraphValidationError,
    );
    expect(() => normalizeImpactPath('')).toThrow(
      ArchitectureGraphValidationError,
    );
  });
});

describe('architecture impact computation', () => {
  it('computes direct/transitive dependents, impacted files and covering tests', () => {
    const impact = computeArchitectureImpact(fixtureGraph(), [
      './packages/core/src/a.ts',
    ]);
    expect(impact.repositoryId).toBe('repo_arch');
    expect(impact.revision).toBe(REV);
    expect(impact.paths).toEqual(['packages/core/src/a.ts']);

    const entry = impact.byPath[0]!;
    expect(entry.exists).toBe(true);
    expect(entry.directDependents.map(n => n.path)).toEqual([
      'packages/core/src/b.ts',
    ]);
    expect(entry.transitiveDependents.map(n => n.path)).toEqual([
      'packages/core/src/b.ts',
      'packages/web/src/c.ts',
      'packages/web/src/d.ts',
    ]);
    expect(entry.coveringTests.map(n => n.path)).toEqual([
      'packages/core/src/a.test.ts',
    ]);
    // The changed file itself is not reported as impacted.
    expect(impact.impactedFiles).toEqual([
      'packages/core/src/b.ts',
      'packages/web/src/c.ts',
      'packages/web/src/d.ts',
    ]);
    expect(impact.coveringTests.map(n => n.path)).toEqual([
      'packages/core/src/a.test.ts',
    ]);
  });

  it('marks unknown paths as absent without failing the query', () => {
    const impact = computeArchitectureImpact(fixtureGraph(), [
      'packages/does-not-exist.ts',
    ]);
    expect(impact.byPath[0]).toEqual({
      path: 'packages/does-not-exist.ts',
      exists: false,
      directDependents: [],
      transitiveDependents: [],
      coveringTests: [],
    });
    expect(impact.impactedFiles).toEqual([]);
  });

  it('deduplicates repeated paths and unions results across paths', () => {
    const impact = computeArchitectureImpact(fixtureGraph(), [
      'packages/core/src/a.ts',
      './packages/core/src/a.ts',
      'packages/core/src/b.ts',
    ]);
    expect(impact.paths).toEqual([
      'packages/core/src/a.ts',
      'packages/core/src/b.ts',
    ]);
    expect(impact.impactedFiles).toEqual([
      'packages/core/src/b.ts',
      'packages/web/src/c.ts',
      'packages/web/src/d.ts',
    ]);
    expect(impact.byPath).toHaveLength(2);
  });

  it('rejects empty or oversized path lists', () => {
    expect(() => computeArchitectureImpact(fixtureGraph(), [])).toThrow(
      ArchitectureGraphValidationError,
    );
    const many = Array.from({ length: 101 }, (_, i) => `src/f${i}.ts`);
    expect(() => computeArchitectureImpact(fixtureGraph(), many)).toThrow(
      ArchitectureGraphValidationError,
    );
  });
});

describe('control plane architecture explorer', () => {
  it('records, lists, serves and answers impact for stored graphs', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
      now: () => new Date('2026-03-01T00:00:00.000Z'),
    });
    const summary = await controlPlane.recordArchitectureGraph({
      projectId: 'proj_1',
      graph: fixtureGraph(),
    });
    expect(summary.repositoryId).toBe('repo_arch');
    expect(summary.updatedAt).toBe('2026-03-01T00:00:00.000Z');

    expect(await controlPlane.listArchitectureGraphs('proj_1')).toEqual([
      summary,
    ]);

    const stored = await controlPlane.getArchitectureGraph({
      projectId: 'proj_1',
      repositoryId: 'repo_arch',
    });
    expect(stored?.graph.nodes).toHaveLength(8);

    const impact = await controlPlane.computeArchitectureImpact({
      projectId: 'proj_1',
      repositoryId: 'repo_arch',
      paths: ['packages/web/src/c.ts'],
    });
    expect(impact?.projectId).toBe('proj_1');
    expect(impact?.impactedFiles).toEqual(['packages/web/src/d.ts']);

    // Cross-tenant lookup fails closed.
    expect(
      await controlPlane.getArchitectureGraph({
        projectId: 'proj_2',
        repositoryId: 'repo_arch',
      }),
    ).toBeUndefined();
    expect(
      await controlPlane.computeArchitectureImpact({
        projectId: 'proj_2',
        repositoryId: 'repo_arch',
        paths: ['packages/web/src/c.ts'],
      }),
    ).toBeUndefined();
  });
});
