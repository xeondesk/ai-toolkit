/**
 * Continuous engineering intelligence contracts (roadmap Phase 7).
 *
 * Invariants:
 * - Every recommendation carries evidence refs bound to the source
 *   revision it was derived from — nothing is asserted without provenance.
 * - Recommendations are proposals only: `dismiss`/`act` are explicit human
 *   (or authorized-agent) decisions; derivation never mutates the repo.
 * - Memories carry `sourceRevision` + a revalidation policy; staleness is
 *   computed, never silently trusted.
 */

export type RecommendationKind =
  /** Source file with exported symbols but no mapped test subject. */
  | 'missing-test-coverage'
  /** File whose content size exceeds the configured threshold. */
  | 'oversized-file'
  /** Relative import specifier that did not resolve inside the repo. */
  | 'unresolved-internal-import'
  /** Package manifest dependency never imported anywhere in the repo. */
  | 'unused-dependency'
  /** Declared dependency with known security advisories (OSV feed). */
  | 'security-advisory'
  /** Structural change between consecutive repository scans (Phase 7 drift). */
  | 'architecture-drift'
  /** Test-suite health insight (Phase 7 test quality). */
  | 'test-quality';

export type RecommendationConfidence = 'high' | 'medium' | 'low';

export type RecommendationStatus = 'open' | 'dismissed' | 'acted';

/** Pointer back into the indexed revision — evidence, not prose. */
export interface EvidenceRef {
  kind: 'file' | 'symbol' | 'import' | 'package' | 'stat';
  /** Repo-relative posix path when applicable. */
  path?: string;
  /** Symbol name / import specifier / package name when applicable. */
  name?: string;
  /** Content hash of the evidence source at `revision`. */
  contentHash?: string;
  detail?: string;
}

export interface EngineeringRecommendation {
  recommendationId: string;
  repositoryId: string;
  /** Owning project when known — set by the caller at upsert time (the
   *  index itself is repository-scoped). Used for tenant-scoped queries. */
  projectId?: string;
  /** Stable dedupe key — re-derivation upserts instead of duplicating. */
  dedupeKey: string;
  kind: RecommendationKind;
  title: string;
  rationale: string;
  evidence: EvidenceRef[];
  confidence: RecommendationConfidence;
  /** Index commit sha the recommendation was derived from. */
  sourceRevision: string;
  status: RecommendationStatus;
  /** Human/agent disposition, when not `open`. */
  decidedBy?: string;
  decidedAt?: string;
  decisionReason?: string;
  createdAt: string;
  updatedAt: string;
}

export type MemoryKind =
  | 'fact'
  | 'decision'
  | 'preference'
  | 'finding'
  | 'convention';

/**
 * How a memory entry is revalidated against newer revisions:
 * - `until-revision-change`: valid only while `sourceRevision` matches the
 *   current indexed revision — any commit touching it marks the memory stale.
 * - `ttl`: valid until `expiresAt` regardless of revision.
 * - `manual`: never auto-stales; `revalidate` must be called explicitly.
 */
export type RevalidationPolicy =
  | { type: 'until-revision-change' }
  | { type: 'ttl'; expiresAt: string }
  | { type: 'manual' };

export type MemoryStatus = 'active' | 'stale' | 'retracted';

export interface MemoryEntry {
  memoryId: string;
  projectId: string;
  kind: MemoryKind;
  content: string;
  /** Provenance — where this memory claim came from. */
  provenance: {
    /** Revision the claim was observed at; compared for staleness. */
    sourceRevision: string;
    sourcePath?: string;
    extractor?: string;
    note?: string;
  };
  revalidation: {
    policy: RevalidationPolicy;
    lastValidatedAt?: string;
    lastValidatedRevision?: string;
  };
  status: MemoryStatus;
  retractionReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryStore {
  add(input: {
    projectId: string;
    kind: MemoryKind;
    content: string;
    provenance: MemoryEntry['provenance'];
    revalidation: MemoryEntry['revalidation'];
  }): Promise<MemoryEntry>;
  get(memoryId: string): Promise<MemoryEntry | undefined>;
  list(
    projectId: string,
    filter?: { status?: MemoryStatus },
  ): Promise<MemoryEntry[]>;
  /**
   * Marks a memory validated against `revision` — refreshes
   * `lastValidatedAt`/`lastValidatedRevision` and reactivates stale entries
   * whose revalidation now passes.
   */
  revalidate(
    memoryId: string,
    revision: string,
  ): Promise<MemoryEntry | undefined>;
  retract(memoryId: string, reason?: string): Promise<MemoryEntry | undefined>;
}

export interface RecommendationStore {
  /** Insert or update by `dedupeKey`; preserves human dispositions. */
  upsert(
    rec: Omit<EngineeringRecommendation, 'createdAt' | 'updatedAt'> & {
      createdAt?: string;
    },
  ): Promise<EngineeringRecommendation>;
  get(recommendationId: string): Promise<EngineeringRecommendation | undefined>;
  list(filter?: {
    repositoryId?: string;
    projectId?: string;
    status?: RecommendationStatus;
    kind?: RecommendationKind;
  }): Promise<EngineeringRecommendation[]>;
  /** Explicit human/agent disposition — the only way status leaves `open`. */
  decide(
    recommendationId: string,
    decision: {
      status: Exclude<RecommendationStatus, 'open'>;
      decidedBy: string;
      reason?: string;
    },
  ): Promise<EngineeringRecommendation | undefined>;
}
