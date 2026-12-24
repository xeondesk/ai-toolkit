import { describe, expect, it } from 'vitest';
import {
  TASK_STATUSES,
  type ApprovalRequest,
  type TaskSpec,
} from '@ai-toolkit/platform-contracts';
import {
  buildApprovalNodes,
  buildTaskNodes,
  isCancellableStatus,
  isPublishableStatus,
  taskStatusIcon,
} from './view-model';

const baseSha = 'a'.repeat(40);

function makeTask(overrides: Partial<TaskSpec> = {}): TaskSpec {
  return {
    schemaVersion: '1.0',
    taskId: 'task_1',
    projectId: 'proj_1',
    repository: {
      repositoryId: 'github:acme/app',
      provider: 'github',
      owner: 'acme',
      name: 'app',
      baseSha,
    },
    objective: 'Add correlation IDs',
    acceptanceCriteria: [
      { id: 'AC-1', description: 'IDs propagate', verification: 'unit_test' },
    ],
    status: 'submitted',
    version: 1,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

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
    candidateTreeSha: 'b'.repeat(40),
    targetBranch: 'main',
    requestedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

describe('task view model', () => {
  it('sorts tasks by most recently updated and compacts long objectives', () => {
    const nodes = buildTaskNodes([
      makeTask({
        taskId: 'task_old',
        updatedAt: '2026-12-23T00:00:00.000Z',
      }),
      makeTask({
        taskId: 'task_new',
        objective: 'x'.repeat(90),
        updatedAt: '2026-12-24T12:00:00.000Z',
      }),
    ]);
    expect(nodes.map(node => node.taskId)).toEqual(['task_new', 'task_old']);
    expect(nodes[0].label.length).toBeLessThanOrEqual(72);
    expect(nodes[0].description).toContain('submitted');
    expect(nodes[0].tooltip).toContain('github:acme/app');
    expect(nodes[0].tooltip).toContain(baseSha);
  });

  it('maps every task status to an icon and keeps publish/cancel guards tight', () => {
    for (const status of TASK_STATUSES) {
      expect(taskStatusIcon(status)).toBeTruthy();
    }
    expect(isPublishableStatus('verified')).toBe(true);
    expect(isPublishableStatus('awaiting_publication_authorization')).toBe(
      true,
    );
    expect(isPublishableStatus('running')).toBe(false);
    expect(isCancellableStatus('completed')).toBe(false);
    expect(isCancellableStatus('failed')).toBe(false);
    expect(isCancellableStatus('verifying')).toBe(true);
  });
});

describe('approval view model', () => {
  it('lists pending approvals first, newest first, then resolved requests', () => {
    const nodes = buildApprovalNodes([
      makeRequest({
        requestId: 'req_done',
        status: 'approved',
        requestedAt: '2026-12-24T05:00:00.000Z',
      }),
      makeRequest({
        requestId: 'req_old',
        requestedAt: '2026-12-24T01:00:00.000Z',
      }),
      makeRequest({
        requestId: 'req_new',
        requestedAt: '2026-12-24T02:00:00.000Z',
      }),
    ]);
    expect(nodes.map(node => node.requestId)).toEqual([
      'req_new',
      'req_old',
      'req_done',
    ]);
    expect(nodes[0].description).toContain('pending');
    expect(nodes[0].tooltip).toContain('b'.repeat(40));
    expect(nodes[0].tooltip).toContain('main');
  });
});
