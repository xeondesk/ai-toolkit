import {
  isTerminalTaskStatus,
  type ApprovalRequest,
  type TaskSpec,
  type TaskStatus,
} from '@ai-toolkit/platform-contracts';
import { shortSha } from './approval';

export interface TaskNode {
  taskId: string;
  label: string;
  description: string;
  tooltip: string;
  status: TaskStatus;
  icon: string;
}

export interface ApprovalNode {
  requestId: string;
  taskId: string;
  label: string;
  description: string;
  tooltip: string;
  status: ApprovalRequest['status'];
  icon: string;
}

const PUBLISHABLE_STATUSES: readonly TaskStatus[] = [
  'verified',
  'awaiting_publication_authorization',
];

export function isPublishableStatus(status: TaskStatus): boolean {
  return PUBLISHABLE_STATUSES.includes(status);
}

export function isCancellableStatus(status: TaskStatus): boolean {
  return !isTerminalTaskStatus(status);
}

export function taskStatusIcon(status: TaskStatus): string {
  switch (status) {
    case 'completed':
    case 'completed_without_publish':
    case 'verified':
      return 'pass';
    case 'rejected':
    case 'failed':
      return 'error';
    case 'cancelled':
      return 'circle-slash';
    case 'needs_changes':
      return 'warning';
    case 'waiting_approval':
    case 'awaiting_publication_authorization':
      return 'shield';
    case 'planning':
    case 'running':
    case 'verifying':
    case 'publishing':
      return 'loading';
    case 'validating':
    case 'queued':
      return 'clock';
    case 'submitted':
    default:
      return 'circle-outline';
  }
}

export function approvalStatusIcon(status: ApprovalRequest['status']): string {
  switch (status) {
    case 'pending':
      return 'shield';
    case 'approved':
      return 'pass';
    case 'rejected':
      return 'error';
    case 'expired':
      return 'clock';
    case 'cancelled':
    default:
      return 'circle-slash';
  }
}

function compactObjective(objective: string, max = 72): string {
  const trimmed = objective.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

function sortByUpdatedDesc(tasks: TaskSpec[]): TaskSpec[] {
  return [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function buildTaskNodes(tasks: TaskSpec[]): TaskNode[] {
  return sortByUpdatedDesc(tasks).map(task => ({
    taskId: task.taskId,
    label: compactObjective(task.objective) || task.taskId,
    description: `${shortId(task.taskId)} · ${task.status}`,
    tooltip: [
      `Task ${task.taskId}`,
      `Status: ${task.status}`,
      `Objective: ${task.objective}`,
      `Repository: ${task.repository.repositoryId}`,
      `Base: ${task.repository.baseSha}`,
      `Updated: ${task.updatedAt}`,
    ].join('\n'),
    status: task.status,
    icon: taskStatusIcon(task.status),
  }));
}

function approvalSortKey(request: ApprovalRequest): [number, number] {
  const pending = request.status === 'pending' ? 0 : 1;
  return [pending, -Date.parse(request.requestedAt || '') || 0];
}

export function buildApprovalNodes(
  requests: ApprovalRequest[],
): ApprovalNode[] {
  return [...requests]
    .sort((a, b) => {
      const [aPending, aTime] = approvalSortKey(a);
      const [bPending, bTime] = approvalSortKey(b);
      return aPending - bPending || aTime - bTime;
    })
    .map(request => ({
      requestId: request.requestId,
      taskId: request.taskId,
      label: `${request.action === 'publication' ? 'Publish' : request.action} · ${shortId(request.taskId)}`,
      description: `${request.status} · ${shortSha(request.candidateTreeSha)} → ${request.targetBranch ?? 'branch'}`,
      tooltip: [
        `Request ${request.requestId}`,
        `Task: ${request.taskId}`,
        `Action: ${request.action}`,
        `Status: ${request.status}`,
        `Repository: ${request.repositoryId ?? '—'}`,
        `Candidate: ${request.candidateTreeSha ?? '—'}`,
        `Base: ${request.baseSha ?? '—'}`,
        `Target: ${request.targetBranch ?? '—'}`,
        request.expiresAt ? `Expires: ${request.expiresAt}` : undefined,
      ]
        .filter((line): line is string => Boolean(line))
        .join('\n'),
      status: request.status,
      icon: approvalStatusIcon(request.status),
    }));
}

export function shortId(value: string | undefined): string {
  if (!value) return '—';
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}
