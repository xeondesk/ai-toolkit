import {
  createGraphIndex,
  dependentsOf,
  directDependents,
  fileNodeId,
  testsCovering,
  type ArchitectureGraph,
  type GraphNode,
} from '@ai-toolkit/platform-architecture-graph';

/**
 * Phase 6 architecture explorer (blueprint 04 §9): the latest architecture
 * graph per (project, repository), derived from the scanner's pinned
 * RepoIndex. Graphs are tenant-scoped; every stored node/edge carries the
 * revision it was extracted from, so explorer views are revision-pinned.
 */

export interface ArchitectureGraphSaveInput {
  projectId: string;
  graph: ArchitectureGraph;
  updatedAt?: string;
}

export interface StoredArchitectureGraph {
  projectId: string;
  repositoryId: string;
  revision: string;
  graph: ArchitectureGraph;
  updatedAt: string;
}

export interface ArchitectureGraphSummary {
  projectId: string;
  repositoryId: string;
  revision: string;
  nodeCount: number;
  edgeCount: number;
  updatedAt: string;
}

export interface ArchitectureGraphStore {
  save(input: ArchitectureGraphSaveInput): Promise<ArchitectureGraphSummary>;
  getLatest(
    projectId: string,
    repositoryId: string,
  ): Promise<StoredArchitectureGraph | undefined>;
  list(projectId?: string): Promise<ArchitectureGraphSummary[]>;
}

export interface ArchitectureImpactNode {
  id: string;
  kind: GraphNode['kind'];
  label: string;
  path?: string;
}

export interface ArchitecturePathImpact {
  path: string;
  /** False when the requested path has no file node in this graph revision. */
  exists: boolean;
  directDependents: ArchitectureImpactNode[];
  transitiveDependents: ArchitectureImpactNode[];
  coveringTests: ArchitectureImpactNode[];
}

export interface ArchitectureImpact {
  repositoryId: string;
  revision: string;
  paths: string[];
  /** Union of files that transitively depend on any requested path. */
  impactedFiles: string[];
  /** Union of tests covering any requested path. */
  coveringTests: ArchitectureImpactNode[];
  byPath: ArchitecturePathImpact[];
}

export interface ArchitectureImpactReport extends ArchitectureImpact {
  projectId: string;
}

export class ArchitectureGraphValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchitectureGraphValidationError';
  }
}

const MAX_ID_LENGTH = 200;
const MAX_PATH_LENGTH = 1024;
const MAX_IMPACT_PATHS = 100;

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ArchitectureGraphValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ArchitectureGraphValidationError(`${field} is required`);
  }
  if (trimmed.length > MAX_ID_LENGTH) {
    throw new ArchitectureGraphValidationError(
      `${field} exceeds ${MAX_ID_LENGTH} characters`,
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ArchitectureGraphValidationError(
      `${field} must not contain control characters`,
    );
  }
  return trimmed;
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ArchitectureGraphValidationError(
      'updatedAt must be an ISO timestamp string',
    );
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ArchitectureGraphValidationError(
      'updatedAt must be a valid ISO timestamp',
    );
  }
  return new Date(parsed).toISOString();
}

/**
 * Validates the graph payload shape before it is persisted or explored.
 * Content (labels, metadata) is treated as untrusted data; only structure is
 * enforced here so a malformed graph fails closed instead of corrupting the
 * explorer.
 */
function validateGraph(graph: ArchitectureGraph): ArchitectureGraph {
  if (typeof graph !== 'object' || graph === null) {
    throw new ArchitectureGraphValidationError('graph must be an object');
  }
  requireNonEmptyString(graph.schemaVersion, 'graph.schemaVersion');
  requireNonEmptyString(graph.repositoryId, 'graph.repositoryId');
  requireNonEmptyString(graph.revision, 'graph.revision');
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new ArchitectureGraphValidationError(
      'graph.nodes and graph.edges must be arrays',
    );
  }
  for (const node of graph.nodes) {
    if (
      typeof node !== 'object' ||
      node === null ||
      typeof node.id !== 'string' ||
      typeof node.kind !== 'string' ||
      typeof node.label !== 'string' ||
      typeof node.revision !== 'string'
    ) {
      throw new ArchitectureGraphValidationError(
        'each graph node must have id, kind, label, revision strings',
      );
    }
  }
  for (const edge of graph.edges) {
    if (
      typeof edge !== 'object' ||
      edge === null ||
      typeof edge.id !== 'string' ||
      typeof edge.from !== 'string' ||
      typeof edge.to !== 'string' ||
      typeof edge.kind !== 'string'
    ) {
      throw new ArchitectureGraphValidationError(
        'each graph edge must have id, from, to, kind strings',
      );
    }
  }
  return graph;
}

export interface NormalizedArchitectureGraphSave {
  projectId: string;
  repositoryId: string;
  revision: string;
  graph: ArchitectureGraph;
  updatedAt: string;
  nodeCount: number;
  edgeCount: number;
}

export function normalizeArchitectureGraphSave(
  input: ArchitectureGraphSaveInput,
  defaultUpdatedAt: string,
): NormalizedArchitectureGraphSave {
  if (typeof input !== 'object' || input === null) {
    throw new ArchitectureGraphValidationError(
      'architecture graph save input must be an object',
    );
  }
  const projectId = requireNonEmptyString(input.projectId, 'projectId');
  const graph = validateGraph(input.graph);
  const updatedAt =
    input.updatedAt === undefined
      ? defaultUpdatedAt
      : normalizeTimestamp(input.updatedAt);
  return {
    projectId,
    repositoryId: graph.repositoryId.trim(),
    revision: graph.revision.trim(),
    graph,
    updatedAt,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
  };
}

export function summarizeArchitectureGraph(
  stored: StoredArchitectureGraph,
): ArchitectureGraphSummary {
  return {
    projectId: stored.projectId,
    repositoryId: stored.repositoryId,
    revision: stored.revision,
    nodeCount: stored.graph.nodes.length,
    edgeCount: stored.graph.edges.length,
    updatedAt: stored.updatedAt,
  };
}

/** Repository-relative posix path normalization for impact queries. */
export function normalizeImpactPath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ArchitectureGraphValidationError('path must be a string');
  }
  const normalized = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!normalized) {
    throw new ArchitectureGraphValidationError('path must not be empty');
  }
  if (normalized.length > MAX_PATH_LENGTH) {
    throw new ArchitectureGraphValidationError(
      `path exceeds ${MAX_PATH_LENGTH} characters`,
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new ArchitectureGraphValidationError(
      'path must not contain control characters',
    );
  }
  if (
    normalized.split('/').some(segment => segment === '..' || segment === '.')
  ) {
    throw new ArchitectureGraphValidationError(
      `path must be repository-relative without dot segments: ${raw}`,
    );
  }
  return normalized;
}

function toImpactNode(node: GraphNode): ArchitectureImpactNode {
  return {
    id: node.id,
    kind: node.kind,
    label: node.label,
    ...(node.path !== undefined ? { path: node.path } : {}),
  };
}

function byId(a: ArchitectureImpactNode, b: ArchitectureImpactNode): number {
  return a.id.localeCompare(b.id);
}

/**
 * Change-impact view for a proposed diff: which files transitively import the
 * changed paths and which tests cover them. Only static `imports` /
 * `depends_on` edges are traversed (runtime flows are never implied).
 */
export function computeArchitectureImpact(
  graph: ArchitectureGraph,
  rawPaths: string[],
): ArchitectureImpact {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new ArchitectureGraphValidationError('at least one path is required');
  }
  if (rawPaths.length > MAX_IMPACT_PATHS) {
    throw new ArchitectureGraphValidationError(
      `at most ${MAX_IMPACT_PATHS} paths are allowed`,
    );
  }
  const validated = validateGraph(graph);
  const paths = [...new Set(rawPaths.map(path => normalizeImpactPath(path)))];
  const index = createGraphIndex(validated);
  const impactedFiles = new Set<string>();
  const coveringTests = new Map<string, ArchitectureImpactNode>();
  const byPath: ArchitecturePathImpact[] = [];

  for (const path of paths) {
    const fileId = fileNodeId(path);
    if (!index.nodesById.has(fileId)) {
      byPath.push({
        path,
        exists: false,
        directDependents: [],
        transitiveDependents: [],
        coveringTests: [],
      });
      continue;
    }

    const direct = directDependents(index, fileId)
      .map(edge => index.nodesById.get(edge.from))
      .filter((node): node is GraphNode => node !== undefined)
      .map(toImpactNode)
      .sort(byId);

    const transitiveIds = dependentsOf(index, fileId);
    transitiveIds.delete(fileId);
    const transitive = [...transitiveIds]
      .map(id => index.nodesById.get(id))
      .filter((node): node is GraphNode => node !== undefined)
      .map(toImpactNode)
      .sort(byId);
    for (const node of transitive) {
      if (node.kind === 'file' && node.path) impactedFiles.add(node.path);
    }

    const tests = testsCovering(index, fileId).map(toImpactNode).sort(byId);
    for (const test of tests) coveringTests.set(test.id, test);

    byPath.push({
      path,
      exists: true,
      directDependents: direct,
      transitiveDependents: transitive,
      coveringTests: tests,
    });
  }

  return {
    repositoryId: validated.repositoryId.trim(),
    revision: validated.revision.trim(),
    paths,
    impactedFiles: [...impactedFiles].sort(),
    coveringTests: [...coveringTests.values()].sort(byId),
    byPath,
  };
}

export interface InMemoryArchitectureGraphStoreOptions {
  now?: () => Date;
}

export function createInMemoryArchitectureGraphStore(
  options: InMemoryArchitectureGraphStoreOptions = {},
): ArchitectureGraphStore {
  const clock = options.now ?? (() => new Date());
  const rows = new Map<string, StoredArchitectureGraph>();
  const keyFor = (projectId: string, repositoryId: string): string =>
    `${projectId}\u0000${repositoryId}`;
  const clone = (graph: ArchitectureGraph): ArchitectureGraph =>
    JSON.parse(JSON.stringify(graph)) as ArchitectureGraph;

  return {
    async save(input) {
      const normalized = normalizeArchitectureGraphSave(
        input,
        clock().toISOString(),
      );
      const stored: StoredArchitectureGraph = {
        projectId: normalized.projectId,
        repositoryId: normalized.repositoryId,
        revision: normalized.revision,
        graph: clone(normalized.graph),
        updatedAt: normalized.updatedAt,
      };
      rows.set(keyFor(stored.projectId, stored.repositoryId), stored);
      return summarizeArchitectureGraph(stored);
    },

    async getLatest(projectId, repositoryId) {
      const p = requireNonEmptyString(projectId, 'projectId');
      const r = requireNonEmptyString(repositoryId, 'repositoryId');
      const stored = rows.get(keyFor(p, r));
      return stored ? { ...stored, graph: clone(stored.graph) } : undefined;
    },

    async list(projectId) {
      const filter =
        projectId === undefined
          ? undefined
          : requireNonEmptyString(projectId, 'projectId');
      return [...rows.values()]
        .filter(row => filter === undefined || row.projectId === filter)
        .map(summarizeArchitectureGraph)
        .sort(
          (a, b) =>
            a.projectId.localeCompare(b.projectId) ||
            a.repositoryId.localeCompare(b.repositoryId),
        );
    },
  };
}
