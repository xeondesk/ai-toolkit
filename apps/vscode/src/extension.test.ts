import { createServer, type IncomingMessage, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '@ai-toolkit/platform-contracts';
import { activate, deactivate } from './extension';
import {
  createMockExtensionContext,
  mockState,
  resetVscodeMock,
  runCommand,
  type MockTreeProvider,
  type MockWebviewPanel,
} from './test/vscode-stub';

const baseSha = 'a'.repeat(40);
const candidateTreeSha = 'b'.repeat(40);
const serverUrl = { value: '' };
const servers: Server[] = [];

interface MockApiState {
  request: ApprovalRequest;
  candidate: {
    action: string;
    manifestId: string;
    repositoryId: string;
    baseSha: string;
    targetBranch: string;
    candidateTreeSha: string;
    verificationStatus: string;
    verifiedAt: string;
    changedPaths: string[];
    checks: Array<{
      id: string;
      status: string;
      tool: string;
      toolVersion: string;
      exitCode: number;
    }>;
  };
  decisions: Array<Record<string, unknown>>;
  authorizations: Array<string | undefined>;
}

function initialState(): MockApiState {
  return {
    request: {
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
    },
    candidate: {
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
          id: 'tests',
          status: 'passed',
          tool: 'pnpm',
          toolVersion: '10',
          exitCode: 0,
        },
      ],
    },
    decisions: [],
    authorizations: [],
  };
}

const task = {
  schemaVersion: '1.0',
  taskId: 'task_1',
  projectId: 'p1',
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
  version: 2,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:10:00.000Z',
};

function send(
  res: import('node:http').ServerResponse,
  status: number,
  body: unknown,
): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => resolve(body));
  });
}

async function startMockApi(state: MockApiState): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    state.authorizations.push(req.headers.authorization);
    if (req.headers.authorization !== 'Bearer test-token') {
      return send(res, 401, {
        error: {
          code: 'unauthorized',
          message: 'missing or invalid bearer token',
        },
      });
    }
    void readBody(req).then(body => {
      if (req.method === 'GET' && url.pathname === '/v1/tasks') {
        return send(res, 200, { tasks: [task] });
      }
      if (req.method === 'GET' && url.pathname === '/v1/approval-requests') {
        const pending = state.request.status === 'pending';
        return send(res, 200, {
          requests: pending ? [state.request] : [],
        });
      }
      if (
        req.method === 'GET' &&
        url.pathname === '/v1/approval-requests/req_1'
      ) {
        return send(res, 200, {
          request: state.request,
          candidate: state.candidate,
        });
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/v1/approval-requests/req_1/decision'
      ) {
        const decision = JSON.parse(body || '{}') as {
          decision: 'approved' | 'rejected';
          decidedBy: string;
          reason?: string;
        };
        state.decisions.push(decision);
        state.request = {
          ...state.request,
          status: decision.decision,
          decidedBy: decision.decidedBy,
          decidedAt: '2026-12-24T00:20:00.000Z',
          decisionReason: decision.reason,
        };
        return send(res, 200, { request: state.request });
      }
      if (req.method === 'GET' && url.pathname === '/v1/tasks/task_1') {
        return send(res, 200, { task, events: [] });
      }
      if (req.method === 'GET' && url.pathname === '/v1/tasks/task_1/plan') {
        return send(res, 200, {
          plan: {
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
                title: 'Do it',
                dependsOn: [],
              },
            ],
          },
        });
      }
      if (
        req.method === 'GET' &&
        url.pathname === '/v1/tasks/task_1/artifacts'
      ) {
        return send(res, 200, { artifacts: [] });
      }
      return send(res, 404, {
        error: { code: 'not_found', message: 'unknown route' },
      });
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

function setupInputs(): void {
  mockState.onInputBox = options => {
    if (options.prompt === 'Platform API URL') return serverUrl.value;
    if (String(options.prompt).startsWith('Bearer token')) {
      return 'test-token';
    }
    if (options.prompt === 'Project id') return 'p1';
    if (
      options.prompt === 'Your principal id (recorded on the approval decision)'
    ) {
      return 'alice';
    }
    if (options.prompt === 'Reason (optional)') return 'not safe';
    throw new Error(`unexpected prompt: ${options.prompt}`);
  };
}

async function wait(ms = 25): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

let state: MockApiState;
let context: ReturnType<typeof createMockExtensionContext>;

beforeEach(async () => {
  resetVscodeMock();
  state = initialState();
  serverUrl.value = await startMockApi(state);
  setupInputs();
  context = createMockExtensionContext();
  activate(context as never);
  await wait();
});

afterEach(() => {
  for (const disposable of context.subscriptions) disposable.dispose();
  deactivate();
  for (const server of servers.splice(0)) server.close();
});

describe('VS Code extension activation', () => {
  it('connects, lists tasks and approvals, and records a bound approval decision', async () => {
    expect(mockState.commands.has('aitk.connect')).toBe(true);
    expect(mockState.commands.has('aitk.submitTask')).toBe(true);
    expect(mockState.commands.has('aitk.openApproval')).toBe(true);

    await runCommand('aitk.connect');
    expect(mockState.configValues.projectId).toBe('p1');
    expect(mockState.secrets.get('aitk.token')).toBe('test-token');
    expect(mockState.statusBar.text).toContain('1 approval');

    const tasksProvider = mockState.treeProviders.get(
      'aitk.tasks',
    ) as MockTreeProvider;
    const approvalsProvider = mockState.treeProviders.get(
      'aitk.approvals',
    ) as MockTreeProvider;
    const taskNodes = tasksProvider.getChildren() as Array<{
      kind: string;
      node: { taskId: string };
    }>;
    expect(taskNodes[0].kind).toBe('task');
    expect(taskNodes[0].node.taskId).toBe('task_1');
    const approvalNodes = approvalsProvider.getChildren() as Array<{
      kind: string;
      node: { requestId: string };
    }>;
    expect(approvalNodes[0].kind).toBe('approval');
    expect(approvalNodes[0].node.requestId).toBe('req_1');

    await runCommand('aitk.openApproval', 'req_1');
    const approvalPanel = mockState.panels.find(
      panel => panel.viewType === 'aitk.approval',
    ) as MockWebviewPanel;
    expect(approvalPanel.webview.html).toContain(candidateTreeSha);
    expect(approvalPanel.webview.html).toContain('data-decision="approved"');
    expect(approvalPanel.webview.html).not.toContain(
      'data-decision="approved" disabled',
    );

    await approvalPanel.handler?.({ type: 'decide', decision: 'approved' });
    await wait(40);
    expect(state.decisions).toEqual([
      { decision: 'approved', decidedBy: 'alice' },
    ]);
    expect(approvalPanel.webview.html).toContain('Approved by alice.');
    expect(approvalPanel.webview.html).toContain(
      'data-decision="approved" disabled',
    );
    expect(mockState.statusBar.text).not.toContain('1 approval');
    expect(
      state.authorizations.every(value => value === 'Bearer test-token'),
    ).toBe(true);
  });

  it('refuses to decide when the candidate changes after it was displayed', async () => {
    await runCommand('aitk.connect');
    await runCommand('aitk.openApproval', 'req_1');
    const approvalPanel = mockState.panels.find(
      panel => panel.viewType === 'aitk.approval',
    ) as MockWebviewPanel;
    expect(approvalPanel.webview.html).toContain(candidateTreeSha);

    state.candidate = {
      ...state.candidate,
      candidateTreeSha: 'c'.repeat(40),
    };
    await approvalPanel.handler?.({ type: 'decide', decision: 'approved' });
    await wait(40);

    expect(state.decisions).toEqual([]);
    expect(approvalPanel.webview.html).toContain('Not submitted');
    expect(approvalPanel.webview.html).toContain(
      'data-decision="approved" disabled',
    );
    expect(mockState.errors).toEqual([]);
  });

  it('sends a rejection with the prompt reason and principal', async () => {
    await runCommand('aitk.connect');
    await runCommand('aitk.openApproval', 'req_1');
    const approvalPanel = mockState.panels.find(
      panel => panel.viewType === 'aitk.approval',
    ) as MockWebviewPanel;

    await approvalPanel.handler?.({ type: 'decide', decision: 'rejected' });
    await wait(40);
    expect(state.decisions).toEqual([
      { decision: 'rejected', decidedBy: 'alice', reason: 'not safe' },
    ]);
    expect(approvalPanel.webview.html).toContain('Rejected by alice.');
  });

  it('renders task state, plan, and actions in the task webview', async () => {
    await runCommand('aitk.connect');
    await runCommand('aitk.openTask', 'task_1');
    const taskPanel = mockState.panels.find(
      panel => panel.viewType === 'aitk.task',
    ) as MockWebviewPanel;
    expect(taskPanel.webview.html).toContain('Add correlation IDs');
    expect(taskPanel.webview.html).toContain('Do it');
    expect(taskPanel.webview.html).toContain('data-action="publish"');
    expect(taskPanel.webview.html).toContain('data-action="cancel"');
  });
});
