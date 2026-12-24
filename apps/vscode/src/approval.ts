import type {
  ApprovalRequest,
  ApprovalRequestDecision,
} from '@ai-toolkit/platform-contracts';
import type { ApprovalCandidateSummary, ApprovalRequestDetail } from './client';

/**
 * The identity a reviewer is shown and authorizes. Approval requests bind to
 * a verified candidate; the UI must never submit a decision for a candidate
 * other than the one it displayed.
 */
export interface ApprovalSnapshot {
  requestId: string;
  taskId: string;
  action: string;
  manifestId: string;
  repositoryId: string;
  baseSha: string;
  targetBranch?: string;
  candidateTreeSha: string;
  verificationStatus: string;
}

export class ApprovalBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalBindingError';
  }
}

export class ApprovalStaleError extends ApprovalBindingError {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalStaleError';
  }
}

export class ApprovalInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalInputError';
  }
}

export function shortSha(value: string | undefined): string {
  if (!value) return '—';
  return value.length > 12 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

function nonEmpty(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Lists every reason the shown detail is not a currently-bound, verified
 * candidate. Empty means the approval may be presented for decision.
 */
export function approvalBindingIssues(detail: ApprovalRequestDetail): string[] {
  const { request, candidate } = detail;
  const issues: string[] = [];
  if (request.status !== 'pending') {
    issues.push(`approval request is ${request.status}, not pending`);
  }
  const requestFields: Array<[string, string | undefined]> = [
    ['action', request.action],
    ['manifestId', request.manifestId],
    ['repositoryId', request.repositoryId],
    ['baseSha', request.baseSha],
    ['candidateTreeSha', request.candidateTreeSha],
  ];
  for (const [name, value] of requestFields) {
    if (!nonEmpty(value)) issues.push(`request snapshot is missing ${name}`);
  }
  if (candidate.verificationStatus !== 'verified') {
    issues.push(
      `candidate verification status is ${candidate.verificationStatus ?? 'unknown'}`,
    );
  }
  const mismatches: Array<[string, string | undefined, string | undefined]> = [
    ['manifestId', request.manifestId, candidate.manifestId],
    ['repositoryId', request.repositoryId, candidate.repositoryId],
    ['baseSha', request.baseSha, candidate.baseSha],
    ['targetBranch', request.targetBranch, candidate.targetBranch],
    ['candidateTreeSha', request.candidateTreeSha, candidate.candidateTreeSha],
  ];
  for (const [name, requestValue, candidateValue] of mismatches) {
    if (
      nonEmpty(requestValue) &&
      nonEmpty(candidateValue) &&
      requestValue !== candidateValue
    ) {
      issues.push(
        `request snapshot ${name} differs from the current manifest candidate`,
      );
    }
  }
  if (
    nonEmpty(request.candidateTreeSha) &&
    !nonEmpty(candidate.candidateTreeSha)
  ) {
    issues.push('candidate manifest is missing candidateTreeSha');
  }
  return issues;
}

/** Snapshots the bound candidate, failing closed if it is not bound. */
export function snapshotApproval(
  detail: ApprovalRequestDetail,
): ApprovalSnapshot {
  const issues = approvalBindingIssues(detail);
  if (issues.length > 0) {
    throw new ApprovalBindingError(issues.join('; '));
  }
  const { request, candidate } = detail;
  return {
    requestId: request.requestId,
    taskId: request.taskId,
    action: request.action,
    manifestId: request.manifestId as string,
    repositoryId: request.repositoryId as string,
    baseSha: request.baseSha as string,
    targetBranch: request.targetBranch,
    candidateTreeSha: request.candidateTreeSha as string,
    verificationStatus: candidate.verificationStatus as string,
  };
}

const BOUND_FIELDS: Array<
  keyof Omit<ApprovalSnapshot, 'requestId' | 'taskId'>
> = [
  'action',
  'manifestId',
  'repositoryId',
  'baseSha',
  'targetBranch',
  'candidateTreeSha',
  'verificationStatus',
];

/**
 * Re-validates the latest server detail against the snapshot the reviewer
 * saw. Any change to the request status or bound candidate throws
 * `ApprovalStaleError` and the decision must not be sent.
 */
export function assertApprovalStillBound(
  expected: ApprovalSnapshot,
  latest: ApprovalRequestDetail,
): void {
  if (latest.request.requestId !== expected.requestId) {
    throw new ApprovalStaleError('approval request id changed');
  }
  if (latest.request.taskId !== expected.taskId) {
    throw new ApprovalStaleError('approval request task changed');
  }
  if (latest.request.status !== 'pending') {
    throw new ApprovalStaleError(
      `approval request is now ${latest.request.status}`,
    );
  }
  let current: ApprovalSnapshot;
  try {
    current = snapshotApproval(latest);
  } catch (error) {
    throw new ApprovalStaleError(
      error instanceof Error
        ? error.message
        : 'candidate is no longer bound to this request',
    );
  }
  for (const field of BOUND_FIELDS) {
    if ((current[field] ?? '') !== (expected[field] ?? '')) {
      throw new ApprovalStaleError(
        `candidate ${field} changed after it was displayed`,
      );
    }
  }
}

export interface ApprovalDecisionInput {
  decision: 'approved' | 'rejected';
  decidedBy: string;
  reason?: string;
  expiresAt?: string;
}

export function buildApprovalDecision(
  input: ApprovalDecisionInput,
): ApprovalRequestDecision {
  const decidedBy = input.decidedBy.trim();
  if (!decidedBy) {
    throw new ApprovalInputError(
      'a principal is required to decide an approval',
    );
  }
  if (input.decision !== 'approved' && input.decision !== 'rejected') {
    throw new ApprovalInputError('decision must be approved or rejected');
  }
  const decision: ApprovalRequestDecision = {
    decision: input.decision,
    decidedBy,
  };
  const reason = input.reason?.trim();
  if (reason) decision.reason = reason;
  if (input.expiresAt) {
    const parsed = Date.parse(input.expiresAt);
    if (!Number.isFinite(parsed)) {
      throw new ApprovalInputError('expiresAt must be an ISO-8601 timestamp');
    }
    decision.expiresAt = new Date(parsed).toISOString();
  }
  return decision;
}

export function describeApprovalTarget(
  detail: ApprovalRequestDetail | ApprovalSnapshot,
): string {
  const source = 'request' in detail ? detail.request : detail;
  const targetBranch = source.targetBranch ?? 'target branch';
  return `${source.action}: publish ${shortSha(source.candidateTreeSha)} to ${targetBranch} from base ${shortSha(source.baseSha)}`;
}

export function approvalStatusLabel(
  request: ApprovalRequest,
  candidate: ApprovalCandidateSummary,
): string {
  if (request.status !== 'pending') return `Request ${request.status}`;
  if (candidate.verificationStatus !== 'verified') {
    return `Verification ${candidate.verificationStatus ?? 'unknown'}`;
  }
  return 'Awaiting your decision';
}
