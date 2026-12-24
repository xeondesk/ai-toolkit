import { describe, expect, it } from 'vitest';
import type { RepoIndex } from '@ai-toolkit/platform-repo-index';
import { deriveTestQualityRecommendations } from './test-quality';
import { createRecommendationStore } from './recommendations';

const REV = 'a'.repeat(40);

function index(overrides: Partial<RepoIndex> = {}): RepoIndex {
  return {
    schemaVersion: '1.0',
    repositoryId: 'repo_1',
    commitSha: REV,
    rootHash: 'root',
    indexedAt: new Date().toISOString(),
    files: [],
    symbols: [],
    imports: [],
    packages: [],
    tests: [],
    stats: {
      fileCount: 0,
      symbolCount: 0,
      importCount: 0,
      packageCount: 0,
      testCount: 0,
      excludedCount: 0,
      byLanguage: {},
    },
    ...overrides,
  };
}

const file = (path: string, sizeBytes = 100) => ({
  path,
  language: 'typescript' as const,
  sizeBytes,
  sha256: `hash-${path}`,
  generated: false,
  vendor: false,
});

describe('deriveTestQualityRecommendations', () => {
  it('flags oversized test files and tests whose mapped subject is absent', () => {
    const recs = deriveTestQualityRecommendations(
      index({
        files: [
          file('src/a.ts'),
          file('src/a.test.ts', 40_000),
          file('src/removed.test.ts', 200),
        ],
        tests: [
          {
            path: 'src/a.test.ts',
            language: 'typescript',
            subjectPath: 'src/a.ts',
          },
          {
            path: 'src/removed.test.ts',
            language: 'typescript',
            subjectPath: 'src/removed.ts',
          },
        ],
      }),
    );

    expect(recs.map(r => r.dedupeKey)).toEqual([
      // medium confidence first (finalizeDrafts sorts by confidence)
      'test-quality:oversized-test:src/a.test.ts',
      'test-quality:unmapped-subject:src/removed.test.ts',
    ]);
    expect(recs.every(r => r.kind === 'test-quality')).toBe(true);
    expect(recs.every(r => r.sourceRevision === REV)).toBe(true);
    expect(recs.every(r => r.evidence.length > 0)).toBe(true);
    expect(recs[0]!.confidence).toBe('medium');
    expect(recs[1]!.confidence).toBe('low');
  });

  it('emits nothing for healthy, within-threshold tests', () => {
    const recs = deriveTestQualityRecommendations(
      index({
        files: [file('src/a.ts'), file('src/a.test.ts')],
        tests: [
          {
            path: 'src/a.test.ts',
            language: 'typescript',
            subjectPath: 'src/a.ts',
          },
        ],
      }),
    );
    expect(recs).toEqual([]);
  });

  it('respects the configured test-size threshold', () => {
    const idx = index({
      files: [file('src/a.ts'), file('src/a.test.ts', 2_000)],
      tests: [
        {
          path: 'src/a.test.ts',
          language: 'typescript',
          subjectPath: 'src/a.ts',
        },
      ],
    });
    expect(deriveTestQualityRecommendations(idx)).toEqual([]);
    expect(
      deriveTestQualityRecommendations(idx, { oversizedTestBytes: 1_000 }),
    ).toHaveLength(1);
  });

  it('supports evidence-linked dismissal through the recommendation store', async () => {
    const store = createRecommendationStore();
    const [rec] = deriveTestQualityRecommendations(
      index({
        files: [file('src/a.test.ts', 40_000)],
        tests: [
          {
            path: 'src/a.test.ts',
            language: 'typescript',
            subjectPath: 'src/a.ts',
          },
        ],
      }),
    );
    await store.upsert(rec!);
    const decided = await store.decide(rec!.recommendationId, {
      status: 'dismissed',
      decidedBy: 'human:reviewer',
      reason: 'split tracked in ticket',
    });
    expect(decided?.status).toBe('dismissed');
    expect(decided?.decidedBy).toBe('human:reviewer');
  });
});
