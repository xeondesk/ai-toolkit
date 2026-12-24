import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '@ai-toolkit/platform-contracts';
import type { ApprovalCandidateSummary, ApprovalRequestDetail } from './client';
import {
  ApprovalBindingError,
  ApprovalInputError,
  ApprovalStaleError,
  approvalBindingIssues,
  assertApprovalStillBound,
  buildApprovalDecision,
  describeApprovalTarget,
  snapshotApproval,
} from './approval';

const baseSha = 'a'.repeat(40);
const candidateTreeSha = 'b'.repeat(40);

function makeRequest(
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    requestId: 'req_1',
    taskId: 'task_1',
    action: 'publication',
    status: 'pending',
    repositoryId: 'github:acme/app',
    baseSha,
    candidateTreeSha,
    targetBranch: 'main',
    manifestId: 'man_1',
    requestedBy: 'worker',
    requestedAt: '2026-12-24T00:00:00.000Z',
    expiresAt: '2026-12-24T01:00:00.000Z',
    ...overrides,
  };
}

function makeCandidate(
  overrides: Partial<ApprovalCandidateSummary> = {},
): ApprovalCandidateSummary {
  return {
    action: 'publication',
    manifestId: 'man_1',
    repositoryId: 'github:acme/app',
    baseSha,
    targetBranch: 'main',
    candidateTreeSha,
    verificationStatus: 'verified',
    verifiedAt: '2026-12-24T00:05:00.000Z',
    changedPaths: ['src/app.ts'],
    checks: [
      {
        id: 'unit-tests',
        status: 'passed',
        tool: 'pnpm',
        toolVersion: '10.11.0',
        exitCode: 0,
      },
    ],
    ...overrides,
  };
}

function detail(
  requestOverrides: Partial<ApprovalRequest> = {},
  candidateOverrides: Partial<ApprovalCandidateSummary> = {},
): ApprovalRequestDetail {
  return {
    request: makeRequest(requestOverrides),
    candidate: makeCandidate(candidateOverrides),
  };
}

describe('approval binding', () => {
  it('accepts a pending request bound to a verified candidate', () => {
    const current = detail();
    expect(approvalBindingIssues(current)).toEqual([]);
    expect(snapshotApproval(current)).toEqual({
      requestId: 'req_1',
      taskId: 'task_1',
      action: 'publication',
      manifestId: 'man_1',
      repositoryId: 'github:acme/app',
      baseSha,
      targetBranch: 'main',
      candidateTreeSha,
      verificationStatus: 'verified',
    });
  });

  it('reports unresolved requests as not decidable', () => {
    for (const status of [
      'approved',
      'rejected',
      'expired',
      'cancelled',
    ] as const) {
      const issues = approvalBindingIssues(detail({ status }));
      expect(issues.join(' ')).toContain(`not pending`);
      expect(() => snapshotApproval(detail({ status }))).toThrow(
        ApprovalBindingError,
      );
    }
  });

  it('fails closed when required request snapshot fields are missing', () => {
    const issues = approvalBindingIssues(
      detail({ manifestId: undefined, candidateTreeSha: undefined }),
    );
    expect(issues.join(' ')).toContain('missing manifestId');
    expect(issues.join(' ')).toContain('missing candidateTreeSha');
  });

  it('fails closed when verification is not verified', () => {
    const issues = approvalBindingIssues(
      detail({}, { verificationStatus: 'failed' }),
    );
    expect(issues.join(' ')).toContain('verification status is failed');
  });

  it('detects a manifest candidate that differs from the request snapshot', () => {
    const issues = approvalBindingIssues(
      detail({}, { candidateTreeSha: 'c'.repeat(40) }),
    );
    expect(issues.join(' ')).toContain('candidateTreeSha differs');

    const missingManifestCandidate = approvalBindingIssues(
      detail({}, { candidateTreeSha: undefined }),
    );
    expect(missingManifestCandidate.join(' ')).toContain(
      'missing candidateTreeSha',
    );
  });

  it('re-validates the displayed snapshot against a fresh server read', () => {
    const expected = snapshotApproval(detail());
    expect(() => assertApprovalStillBound(expected, detail())).not.toThrow();

    const changedTree = detail({}, { candidateTreeSha: 'c'.repeat(40) });
    expect(() => assertApprovalStillBound(expected, changedTree)).toThrow(
      ApprovalStaleError,
    );

    expect(() =>
      assertApprovalStillBound(expected, detail({ baseSha: 'd'.repeat(40) })),
    ).toThrow(ApprovalStaleError);
    expect(() =>
      assertApprovalStillBound(
        expected,
        detail({ baseSha: 'd'.repeat(40) }, { baseSha: 'd'.repeat(40) }),
      ),
    ).toThrow(/baseSha changed/);
    expect(() =>
      assertApprovalStillBound(expected, detail({ status: 'approved' })),
    ).toThrow(/now approved/);
    expect(() =>
      assertApprovalStillBound(
        expected,
        detail({}, { verificationStatus: 'failed' }),
      ),
    ).toThrow(ApprovalStaleError);
    expect(() =>
      assertApprovalStillBound(
        expected,
        detail({ manifestId: 'man_2' }, { manifestId: 'man_2' }),
      ),
    ).toThrow(/manifestId changed/);
    expect(() =>
      assertApprovalStillBound(
        expected,
        detail({ targetBranch: 'release' }, { targetBranch: 'release' }),
      ),
    ).toThrow(/targetBranch changed/);
  });

  it('rejects a snapshot whose request id changed', () => {
    const expected = snapshotApproval(detail());
    expect(() =>
      assertApprovalStillBound(expected, detail({ requestId: 'req_2' })),
    ).toThrow(/request id changed/);
  });
});

describe('approval decisions', () => {
  it('builds a trimmed decision with optional reason and expiry', () => {
    expect(
      buildApprovalDecision({
        decision: 'approved',
        decidedBy: '  alice  ',
        reason: '  verified locally ',
        expiresAt: '2026-12-24T02:00:00Z',
      }),
    ).toEqual({
      decision: 'approved',
      decidedBy: 'alice',
      reason: 'verified locally',
      expiresAt: '2026-12-24T02:00:00.000Z',
    });

    expect(
      buildApprovalDecision({
        decision: 'rejected',
        decidedBy: 'bob',
        reason: '   ',
      }),
    ).toEqual({ decision: 'rejected', decidedBy: 'bob' });
  });

  it('requires a principal and valid expiry', () => {
    expect(() =>
      buildApprovalDecision({ decision: 'approved', decidedBy: '  ' }),
    ).toThrow(ApprovalInputError);
    expect(() =>
      buildApprovalDecision({
        decision: 'approved',
        decidedBy: 'alice',
        expiresAt: 'not-a-date',
      }),
    ).toThrow(/ISO-8601/);
  });

  it('describes the exact publication target in a human summary', () => {
    const summary = describeApprovalTarget(detail());
    expect(summary).toContain('publication: publish');
    expect(summary).toContain('main');
    expect(summary).toContain('bbbbbbbb');
    expect(summary).toContain('aaaaaaaa');
  });
});
