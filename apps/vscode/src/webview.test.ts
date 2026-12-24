import { describe, expect, it } from 'vitest';
import type {
  ApprovalRequest,
  TaskArtifact,
  TaskSpec,
} from '@ai-toolkit/platform-contracts';
import type { ApprovalCandidateSummary, PlanSummary } from './client';
import {
  escapeHtml,
  renderApprovalWebview,
  renderErrorWebview,
  renderTaskWebview,
} from './webview';

const nonce = 'test-nonce-123';
const baseSha = 'a'.repeat(40);
const candidateTreeSha = 'b'.repeat(40);

const request: ApprovalRequest = {
  requestId: 'req_1',
  taskId: 'task_1',
  action: 'publication',
  status: 'pending',
  repositoryId: 'github:acme/app',
  baseSha,
  candidateTreeSha,
  targetBranch: 'main',
  manifestId: 'man_1',
  requestedBy: 'worker-1',
  requestedAt: '2026-12-24T00:00:00.000Z',
  expiresAt: '2026-12-24T01:00:00.000Z',
};

const candidate: ApprovalCandidateSummary = {
  action: 'publication',
  manifestId: 'man_1',
  repositoryId: 'github:acme/app',
  baseSha,
  targetBranch: 'main',
  candidateTreeSha,
  verificationStatus: 'verified',
  verifiedAt: '2026-12-24T00:05:00.000Z',
  changedPaths: ['src/app.ts', 'src/util.ts'],
  checks: [
    {
      id: 'unit-tests',
      status: 'passed',
      tool: 'pnpm',
      toolVersion: '10.11.0',
      exitCode: 0,
    },
  ],
};

const task: TaskSpec = {
  schemaVersion: '1.0',
  taskId: 'task_1',
  projectId: 'proj_1',
  repository: {
    repositoryId: 'github:acme/app',
    provider: 'github',
    owner: 'acme',
    name: 'app',
    baseSha,
    targetBranch: 'main',
  },
  objective: 'Add correlation IDs',
  acceptanceCriteria: [
    { id: 'AC-1', description: 'IDs propagate', verification: 'unit_test' },
  ],
  status: 'verified',
  version: 3,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:10:00.000Z',
};

const plan: PlanSummary = {
  schemaVersion: '1.0',
  planId: 'plan_1',
  taskId: 'task_1',
  baseSha,
  createdAt: '2026-12-24T00:01:00.000Z',
  steps: [
    {
      stepId: 'step_1',
      kind: 'implement',
      role: 'implementer',
      title: 'Add middleware',
      dependsOn: [],
    },
  ],
};

const artifact: TaskArtifact = {
  schemaVersion: '1.0',
  artifactId: 'art_1',
  taskId: 'task_1',
  kind: 'verification-manifest',
  sha256: 'c'.repeat(64),
  createdAt: '2026-12-24T00:09:00.000Z',
};

const event = {
  eventId: 'evt_1',
  eventType: 'candidate.verified',
  schemaVersion: '1.0',
  occurredAt: '2026-12-24T00:09:00.000Z',
  aggregateType: 'task',
  aggregateId: 'task_1',
  correlationId: 'corr_1',
  producer: { service: 'worker', identity: 'worker-1' },
  payload: {},
};

describe('escapeHtml', () => {
  it('escapes every HTML-sensitive character', () => {
    expect(escapeHtml(`<img src="x" onerror='alert(1)'> &`)).toBe(
      '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp;',
    );
  });
});

describe('renderApprovalWebview', () => {
  it('shows the exact bound candidate and enables decisions when valid', () => {
    const html = renderApprovalWebview({
      request,
      candidate,
      bindingIssues: [],
      nonce,
    });
    expect(html).toContain(candidateTreeSha);
    expect(html).toContain(baseSha);
    expect(html).toContain('main');
    expect(html).toContain('github:acme/app');
    expect(html).toContain('man_1');
    expect(html).toContain('src/app.ts');
    expect(html).toContain('unit-tests');
    expect(html).toContain('data-decision="approved"');
    expect(html).toContain('data-decision="rejected"');
    expect(html).not.toContain('data-decision="approved" disabled');
    expect(html).toContain(
      `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`,
    );
    expect(html).toContain(`script nonce="${nonce}"`);
  });

  it('disables decisions and explains why when the binding is stale', () => {
    const html = renderApprovalWebview({
      request,
      candidate,
      bindingIssues: ['request snapshot baseSha differs from manifest'],
      nonce,
    });
    expect(html).toContain('Decision unavailable');
    expect(html).toContain('request snapshot baseSha differs');
    expect(html).toContain('data-decision="approved" disabled');
    expect(html).toContain('data-decision="rejected" disabled');
  });

  it('disables decisions for an already decided request and shows the decision', () => {
    const html = renderApprovalWebview({
      request: {
        ...request,
        status: 'approved',
        decidedBy: 'alice',
        decidedAt: '2026-12-24T00:20:00.000Z',
        approvalId: 'appr_1',
      },
      candidate,
      bindingIssues: ['approval request is approved, not pending'],
      nonce,
    });
    expect(html).toContain('alice');
    expect(html).toContain('appr_1');
    expect(html).toContain('data-decision="approved" disabled');
  });

  it('escapes untrusted candidate evidence and notices', () => {
    const hostile = `<img src=x onerror=alert(1)>`;
    const html = renderApprovalWebview({
      request: { ...request, requestedBy: hostile },
      candidate: {
        ...candidate,
        changedPaths: [hostile],
        checks: [
          {
            id: hostile,
            status: hostile,
            tool: hostile,
            toolVersion: hostile,
            exitCode: 1,
          },
        ],
      },
      bindingIssues: [],
      notice: hostile,
      nonce,
    });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('role="alert"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });
});

describe('renderTaskWebview', () => {
  it('renders state, plan, artifacts, and events with allowed actions', () => {
    const html = renderTaskWebview({
      task,
      plan,
      artifacts: [artifact],
      events: [event],
      nonce,
    });
    expect(html).toContain('Add correlation IDs');
    expect(html).toContain('verified');
    expect(html).toContain('Add middleware');
    expect(html).toContain('step_1');
    expect(html).toContain('verification-manifest');
    expect(html).toContain('candidate.verified');
    expect(html).toContain('data-action="publish"');
    expect(html).toContain('data-action="cancel"');
    expect(html).toContain(`default-src 'none'`);
  });

  it('omits publish and cancel actions for terminal tasks', () => {
    const html = renderTaskWebview({
      task: { ...task, status: 'completed' },
      events: [],
      nonce,
    });
    expect(html).not.toContain('data-action="publish"');
    expect(html).not.toContain('data-action="cancel"');
    expect(html).toContain('data-action="refresh"');
  });

  it('escapes untrusted task fields', () => {
    const hostile = '<script>alert(1)</script>';
    const html = renderTaskWebview({
      task: {
        ...task,
        objective: hostile,
        acceptanceCriteria: [
          { id: hostile, description: hostile, verification: hostile },
        ],
      },
      events: [{ ...event, eventType: hostile }],
      notice: hostile,
      nonce,
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('renderErrorWebview', () => {
  it('shows a retry action and escapes the error text', () => {
    const html = renderErrorWebview({
      title: 'Task task_1',
      message: '<b>boom</b>',
      hint: 'Retry',
      nonce,
    });
    expect(html).toContain('&lt;b&gt;boom&lt;/b&gt;');
    expect(html).toContain('data-action="refresh"');
    expect(html).toContain(`script-src 'nonce-${nonce}'`);
  });
});
