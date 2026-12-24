import type { RepoIndex } from '@ai-toolkit/platform-repo-index';
import { finalizeDrafts, type Draft } from './detectors';
import type { EngineeringRecommendation } from './types';

export interface TestQualityOptions {
  /** Test files larger than this many bytes get an insight (default 32768). */
  oversizedTestBytes?: number;
  /** Cap on emitted insights (default 100, highest confidence first). */
  maxRecommendations?: number;
  now?: () => Date;
}

/**
 * Derives evidence-linked test-quality insights from a `RepoIndex` (roadmap
 * Phase 7). Pure and deterministic for a given index: every insight carries
 * `sourceRevision` and evidence pointers into the indexed revision.
 *
 * Complements `deriveRecommendations`, which detects missing coverage on
 * source files; this focuses on the health of the test files themselves.
 * Subject mapping is heuristic, so unmapped-subject insights are low
 * confidence and never mutate the repository.
 */
export function deriveTestQualityRecommendations(
  index: RepoIndex,
  options: TestQualityOptions = {},
): EngineeringRecommendation[] {
  const oversizedTestBytes = options.oversizedTestBytes ?? 32_768;
  const fileByPath = new Map(index.files.map(f => [f.path, f]));
  const drafts: Draft[] = [];

  for (const test of index.tests) {
    const file = fileByPath.get(test.path);
    if (!file || file.generated || file.vendor) continue;

    // 1. Test whose mapped subject is absent from the indexed revision.
    if (test.subjectPath && !fileByPath.has(test.subjectPath)) {
      drafts.push({
        kind: 'test-quality',
        dedupeKey: `test-quality:unmapped-subject:${test.path}`,
        title: `${test.path} has no indexed subject (${test.subjectPath})`,
        rationale:
          'The subject path inferred for this test is not present in the indexed revision — the test may be stale or its target was moved/removed. Subject mapping is heuristic; verify before acting.',
        evidence: [
          {
            kind: 'file',
            path: test.path,
            contentHash: file.sha256,
            detail: `${file.sizeBytes} bytes`,
          },
          {
            kind: 'file',
            name: test.subjectPath,
            detail: 'mapped subject not present in index',
          },
        ],
        confidence: 'low',
      });
    }

    // 2. Monolithic test file — slow feedback and hard-to-isolate failures.
    if (file.sizeBytes > oversizedTestBytes) {
      drafts.push({
        kind: 'test-quality',
        dedupeKey: `test-quality:oversized-test:${test.path}`,
        title: `${test.path} is ${Math.round(file.sizeBytes / 1024)} KiB of test code`,
        rationale: `Test file exceeds the ${Math.round(oversizedTestBytes / 1024)} KiB threshold — consider splitting it to keep feedback fast and failures isolated.`,
        evidence: [
          {
            kind: 'file',
            path: test.path,
            contentHash: file.sha256,
            detail: `${file.sizeBytes} bytes`,
          },
        ],
        confidence: 'medium',
      });
    }
  }

  return finalizeDrafts(index, drafts, {
    maxRecommendations: options.maxRecommendations,
    now: options.now,
  });
}
