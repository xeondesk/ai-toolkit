import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  TASK_SCHEMA_VERSION,
  type ApprovalRequest,
  type SubmitTaskRequest,
  type TaskSpec,
} from '@ai-toolkit/platform-contracts';
import {
  AitkApiClient,
  AitkApiError,
  type ApprovalRequestDetail,
} from './client';
import {
  ApprovalBindingError,
  ApprovalStaleError,
  approvalBindingIssues,
  assertApprovalStillBound,
  buildApprovalDecision,
  snapshotApproval,
  type ApprovalSnapshot,
} from './approval';
import { suggestRepositoryFromGit, type GitRepositorySuggestion } from './git';
import {
  buildApprovalNodes,
  buildTaskNodes,
  shortId,
  type ApprovalNode,
  type TaskNode,
} from './view-model';
import {
  renderApprovalWebview,
  renderErrorWebview,
  renderTaskWebview,
} from './webview';

const TOKEN_SECRET_KEY = 'aitk.token';

interface ExtensionSettings {
  apiUrl: string;
  projectId: string;
  decidedBy: string;
  refreshIntervalMs: number;
}

interface GitApiLike {
  repositories: Array<{
    rootUri: { fsPath: string };
    state: {
      HEAD?: { commit?: string; name?: string };
      remotes: Array<{ name: string; fetchUrl?: string; pushUrl?: string }>;
    };
  }>;
}

type AitkTreeNode =
  | {
      kind: 'hint';
      id: string;
      label: string;
      description?: string;
      tooltip?: string;
      icon: string;
      command?: vscode.Command;
    }
  | { kind: 'task'; node: TaskNode }
  | { kind: 'approval'; node: ApprovalNode };

function createNonce(): string {
  return randomBytes(16).toString('base64url');
}

function errorMessage(error: unknown): string {
  if (error instanceof AitkApiError) {
    return `${error.message} (HTTP ${error.status})`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function readSettings(): ExtensionSettings {
  const config = vscode.workspace.getConfiguration('aitk');
  const apiUrl = (
    process.env.AITK_API_URL ||
    config.get<string>('apiUrl') ||
    'http://localhost:8787'
  )
    .trim()
    .replace(/\/+$/, '');
  const projectId = (
    process.env.AITK_PROJECT_ID ||
    config.get<string>('projectId') ||
    ''
  ).trim();
  const refresh = config.get<number>('refreshIntervalMs') ?? 10000;
  return {
    apiUrl,
    projectId,
    decidedBy: (config.get<string>('decidedBy') ?? '').trim(),
    refreshIntervalMs: Math.min(Math.max(refresh, 2000), 300000),
  };
}

function validateHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? undefined
      : 'Use an http(s) URL';
  } catch {
    return 'Enter a valid URL';
  }
}

function validateSha(value: string): string | undefined {
  return /^[0-9a-fA-F]{40}$/.test(value)
    ? undefined
    : 'Enter a 40-character commit SHA';
}

async function promptInput(options: {
  title: string;
  prompt: string;
  value?: string;
  password?: boolean;
  required?: boolean;
  placeholder?: string;
  validate?: (value: string) => string | undefined;
}): Promise<string | undefined> {
  const result = await vscode.window.showInputBox({
    title: options.title,
    prompt: options.prompt,
    value: options.value ?? '',
    password: options.password,
    placeHolder: options.placeholder,
    ignoreFocusOut: true,
    validateInput: value => {
      const trimmed = value.trim();
      if (options.required !== false && !trimmed) return 'A value is required';
      return options.validate?.(trimmed);
    },
  });
  return result === undefined ? undefined : result.trim();
}

function treeItemFor(node: AitkTreeNode): vscode.TreeItem {
  if (node.kind === 'hint') {
    const item = new vscode.TreeItem(
      node.label,
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = node.id;
    item.description = node.description;
    item.tooltip = node.tooltip;
    item.iconPath = new vscode.ThemeIcon(node.icon);
    item.command = node.command;
    item.contextValue = 'aitkHint';
    return item;
  }
  if (node.kind === 'task') {
    const item = new vscode.TreeItem(
      node.node.label,
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = `task:${node.node.taskId}`;
    item.description = node.node.description;
    item.tooltip = node.node.tooltip;
    item.iconPath = new vscode.ThemeIcon(node.node.icon);
    item.command = {
      command: 'aitk.openTask',
      title: 'Open Task',
      arguments: [node.node.taskId],
    };
    item.contextValue = 'aitkTask';
    return item;
  }
  const item = new vscode.TreeItem(
    node.node.label,
    vscode.TreeItemCollapsibleState.None,
  );
  item.id = `approval:${node.node.requestId}`;
  item.description = node.node.description;
  item.tooltip = node.node.tooltip;
  item.iconPath = new vscode.ThemeIcon(node.node.icon);
  item.command = {
    command: 'aitk.openApproval',
    title: 'Review Approval',
    arguments: [node.node.requestId],
  };
  item.contextValue = 'aitkApproval';
  return item;
}

class AitkTreeProvider implements vscode.TreeDataProvider<AitkTreeNode> {
  private readonly emitter = new vscode.EventEmitter<
    AitkTreeNode | undefined | void
  >();
  readonly onDidChangeTreeData = this.emitter.event;
  private nodes: AitkTreeNode[] = [];

  setNodes(nodes: AitkTreeNode[]): void {
    this.nodes = nodes;
    this.emitter.fire();
  }

  getTreeItem(element: AitkTreeNode): vscode.TreeItem {
    return treeItemFor(element);
  }

  getChildren(element?: AitkTreeNode): AitkTreeNode[] {
    return element ? [] : this.nodes;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

function hintNode(
  id: string,
  label: string,
  description: string,
  icon: string,
  command?: vscode.Command,
): AitkTreeNode {
  return { kind: 'hint', id, label, description, icon, command };
}

async function readGitSuggestion(): Promise<GitRepositorySuggestion> {
  try {
    const extension = vscode.extensions.getExtension<{
      getAPI(version: number): GitApiLike;
    }>('vscode.git');
    if (!extension) return { provider: 'github' };
    const exports = extension.isActive
      ? extension.exports
      : await extension.activate();
    const api = exports.getAPI(1);
    const repositories = api.repositories ?? [];
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const repository =
      repositories.find(
        repo =>
          folder === repo.rootUri.fsPath ||
          (folder !== undefined &&
            folder.startsWith(`${repo.rootUri.fsPath}/`)),
      ) ?? repositories[0];
    if (!repository) return { provider: 'github' };
    return suggestRepositoryFromGit({
      rootPath: repository.rootUri.fsPath,
      commit: repository.state.HEAD?.commit,
      branch: repository.state.HEAD?.name,
      remotes: repository.state.remotes,
    });
  } catch {
    return { provider: 'github' };
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('AI Toolkit');
  const tasksProvider = new AitkTreeProvider();
  const approvalsProvider = new AitkTreeProvider();
  const taskPanels = new Map<string, vscode.WebviewPanel>();
  const approvalPanels = new Map<string, vscode.WebviewPanel>();
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    50,
  );

  let tasksCache: TaskSpec[] = [];
  let requestsCache: ApprovalRequest[] = [];
  let pollTimer: NodeJS.Timeout | undefined;

  const createClient = async (): Promise<AitkApiClient> => {
    const settings = readSettings();
    const stored = await context.secrets.get(TOKEN_SECRET_KEY);
    const token = stored || process.env.AITK_API_TOKEN || undefined;
    return new AitkApiClient({ apiUrl: settings.apiUrl, token });
  };

  const setConfigValue = async (
    key: 'apiUrl' | 'projectId',
    value: string,
  ): Promise<void> => {
    const target = vscode.workspace.workspaceFolders?.length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    await vscode.workspace.getConfiguration('aitk').update(key, value, target);
  };

  const updateStatusBar = (
    pendingCount: number,
    error: string | undefined,
  ): void => {
    const settings = readSettings();
    const label = settings.projectId || 'not connected';
    const prefix = error ? '$(warning)' : '$(shield)';
    const approvals =
      pendingCount > 0
        ? ` · ${pendingCount} approval${pendingCount === 1 ? '' : 's'}`
        : '';
    statusBar.text = `${prefix} AI Toolkit: ${label}${approvals}`;
    statusBar.tooltip = error
      ? `AI Toolkit API error: ${error}`
      : `API: ${settings.apiUrl}\nProject: ${settings.projectId || '—'}\nClick to review pending approvals`;
    statusBar.command = pendingCount > 0 ? 'aitk.openApproval' : 'aitk.connect';
    statusBar.show();
  };

  const refreshAll = async (
    options: { notify?: boolean } = {},
  ): Promise<void> => {
    const settings = readSettings();
    try {
      const client = await createClient();
      const [tasks, pending] = await Promise.all([
        settings.projectId
          ? client.listTasks(settings.projectId)
          : Promise.resolve<TaskSpec[]>([]),
        client.listApprovalRequests({ status: 'pending' }),
      ]);
      tasksCache = tasks;
      requestsCache = pending;

      if (tasks.length > 0) {
        tasksProvider.setNodes(
          buildTaskNodes(tasks).map(node => ({ kind: 'task', node })),
        );
      } else if (!settings.projectId) {
        tasksProvider.setNodes([
          hintNode(
            'tasks-config',
            'Set a project to see tasks',
            'Run "AI Toolkit: Connect to Platform"',
            'gear',
            { command: 'aitk.connect', title: 'Connect to Platform' },
          ),
        ]);
      } else {
        tasksProvider.setNodes([
          hintNode(
            'tasks-empty',
            'No tasks in this project',
            'Submit a task to get started',
            'inbox',
            { command: 'aitk.submitTask', title: 'Submit Task' },
          ),
        ]);
      }

      approvalsProvider.setNodes(
        pending.length > 0
          ? buildApprovalNodes(pending).map(node => ({
              kind: 'approval',
              node,
            }))
          : [
              hintNode(
                'approvals-empty',
                'No pending approvals',
                'Candidate-bound approval requests appear here',
                'check',
              ),
            ],
      );
      updateStatusBar(pending.length, undefined);
    } catch (error) {
      const message = errorMessage(error);
      tasksProvider.setNodes([
        hintNode('tasks-error', 'Unable to load tasks', message, 'warning'),
      ]);
      approvalsProvider.setNodes([
        hintNode(
          'approvals-error',
          'Unable to load approvals',
          message,
          'warning',
        ),
      ]);
      updateStatusBar(0, message);
      if (options.notify) {
        void vscode.window.showErrorMessage(`AI Toolkit: ${message}`);
      }
    }
  };

  const restartTimer = (): void => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      void refreshAll();
    }, readSettings().refreshIntervalMs);
  };

  const connectCommand = async (): Promise<void> => {
    const settings = readSettings();
    const apiUrl = await promptInput({
      title: 'Connect to AI Toolkit',
      prompt: 'Platform API URL',
      value: settings.apiUrl,
      required: true,
      validate: validateHttpUrl,
    });
    if (!apiUrl) return;
    const token = await vscode.window.showInputBox({
      title: 'Connect to AI Toolkit',
      prompt:
        'Bearer token (stored in VS Code SecretStorage; leave empty for an unauthenticated API or to clear the stored token)',
      password: true,
      value: '',
      ignoreFocusOut: true,
    });
    if (token === undefined) return;
    const projectId = await promptInput({
      title: 'Connect to AI Toolkit',
      prompt: 'Project id',
      value: settings.projectId,
      required: false,
    });
    if (projectId === undefined) return;

    const normalized = apiUrl.replace(/\/+$/, '');
    await setConfigValue('apiUrl', normalized);
    await setConfigValue('projectId', projectId);
    if (token.trim()) {
      await context.secrets.store(TOKEN_SECRET_KEY, token.trim());
    } else {
      await context.secrets.delete(TOKEN_SECRET_KEY);
    }
    void vscode.window.showInformationMessage(
      `AI Toolkit connected to ${normalized}`,
    );
    restartTimer();
    await refreshAll({ notify: true });
  };

  const submitTaskCommand = async (): Promise<void> => {
    const settings = readSettings();
    let projectId = settings.projectId;
    if (!projectId) {
      const value = await promptInput({
        title: 'Submit task',
        prompt: 'Project id',
        required: true,
      });
      if (!value) return;
      projectId = value;
      await setConfigValue('projectId', projectId);
    }
    const objective = await promptInput({
      title: 'Submit task',
      prompt: 'Objective',
      required: true,
      placeholder: 'Describe the change you want delivered and verified',
    });
    if (!objective) return;
    const criterion = await promptInput({
      title: 'Submit task',
      prompt: 'Acceptance criterion',
      value: 'Objective is satisfied',
      required: true,
    });
    if (!criterion) return;

    const suggestion = await readGitSuggestion();
    const repositoryId = await promptInput({
      title: 'Submit task',
      prompt: 'Repository id',
      value: suggestion.repositoryId ?? '',
      required: true,
    });
    if (!repositoryId) return;
    const owner = await promptInput({
      title: 'Submit task',
      prompt: 'Repository owner',
      value: suggestion.owner ?? '',
      required: true,
    });
    if (!owner) return;
    const name = await promptInput({
      title: 'Submit task',
      prompt: 'Repository name',
      value: suggestion.name ?? '',
      required: true,
    });
    if (!name) return;
    const baseSha = await promptInput({
      title: 'Submit task',
      prompt: 'Base commit SHA',
      value: suggestion.baseSha ?? '',
      required: true,
      validate: validateSha,
    });
    if (!baseSha) return;
    const targetBranch = await promptInput({
      title: 'Submit task',
      prompt: 'Target branch (optional)',
      value: suggestion.targetBranch ?? '',
      required: false,
    });
    if (targetBranch === undefined) return;

    const request: SubmitTaskRequest = {
      schemaVersion: TASK_SCHEMA_VERSION,
      projectId,
      repository: {
        repositoryId,
        provider: suggestion.provider || 'github',
        owner,
        name,
        baseSha: baseSha.toLowerCase(),
        ...(targetBranch ? { targetBranch } : {}),
      },
      objective,
      acceptanceCriteria: [
        { id: 'AC-001', description: criterion, verification: 'manual' },
      ],
    };

    try {
      const task = await (await createClient()).submitTask(request);
      void refreshAll();
      const action = await vscode.window.showInformationMessage(
        `Task submitted: ${task.taskId}`,
        'Open task',
      );
      if (action === 'Open task') await openTaskPanel(task.taskId);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Task submission failed: ${errorMessage(error)}`,
      );
    }
  };

  const pickTask = async (): Promise<string | undefined> => {
    const settings = readSettings();
    if (!settings.projectId) {
      const action = await vscode.window.showInformationMessage(
        'AI Toolkit is not connected to a project.',
        'Connect',
      );
      if (action === 'Connect')
        await vscode.commands.executeCommand('aitk.connect');
      return undefined;
    }
    let tasks = tasksCache;
    if (tasks.length === 0) {
      try {
        tasks = await (await createClient()).listTasks(settings.projectId);
      } catch (error) {
        void vscode.window.showErrorMessage(
          `AI Toolkit: ${errorMessage(error)}`,
        );
        return undefined;
      }
    }
    if (tasks.length === 0) {
      void vscode.window.showInformationMessage(
        'No tasks found in this project.',
      );
      return undefined;
    }
    const selection = await vscode.window.showQuickPick(
      buildTaskNodes(tasks).map(node => ({
        label: node.label,
        description: node.description,
        detail: `Task ${node.taskId}`,
        taskId: node.taskId,
      })),
      { title: 'Open AI Toolkit task', placeHolder: 'Select a task' },
    );
    return selection?.taskId;
  };

  const pickApproval = async (): Promise<string | undefined> => {
    let requests = requestsCache.filter(
      request => request.status === 'pending',
    );
    if (requests.length === 0) {
      try {
        requests = await (
          await createClient()
        ).listApprovalRequests({
          status: 'pending',
        });
      } catch (error) {
        void vscode.window.showErrorMessage(
          `AI Toolkit: ${errorMessage(error)}`,
        );
        return undefined;
      }
    }
    if (requests.length === 0) {
      void vscode.window.showInformationMessage(
        'No pending approval requests.',
      );
      return undefined;
    }
    const selection = await vscode.window.showQuickPick(
      buildApprovalNodes(requests).map(node => ({
        label: node.label,
        description: node.description,
        detail: `Request ${node.requestId}`,
        requestId: node.requestId,
      })),
      {
        title: 'Review AI Toolkit approval',
        placeHolder: 'Select an approval request',
      },
    );
    return selection?.requestId;
  };

  const openTaskPanel = async (taskId: string): Promise<void> => {
    const existing = taskPanels.get(taskId);
    if (existing) {
      existing.reveal(vscode.ViewColumn.One);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'aitk.task',
      `AI Toolkit Task ${shortId(taskId)}`,
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    taskPanels.set(taskId, panel);
    let notice: string | undefined;
    let disposed = false;

    const render = async (): Promise<void> => {
      if (disposed) return;
      try {
        const client = await createClient();
        const [detail, plan, artifacts] = await Promise.all([
          client.getTask(taskId),
          client.getPlan(taskId).catch(() => undefined),
          client.listArtifacts(taskId).catch(() => []),
        ]);
        if (disposed) return;
        panel.webview.html = renderTaskWebview({
          task: detail.task,
          events: detail.events,
          plan,
          artifacts,
          notice,
          nonce: createNonce(),
        });
      } catch (error) {
        if (disposed) return;
        panel.webview.html = renderErrorWebview({
          title: `Task ${shortId(taskId)}`,
          message: errorMessage(error),
          hint: 'Check the API URL and token, then retry.',
          nonce: createNonce(),
        });
      }
    };

    panel.onDidDispose(() => {
      disposed = true;
      taskPanels.delete(taskId);
    });
    panel.webview.onDidReceiveMessage(
      async (message: { type?: string } | undefined) => {
        if (!message?.type || disposed) return;
        if (message.type === 'refresh') {
          notice = undefined;
          await render();
          return;
        }
        try {
          const client = await createClient();
          if (message.type === 'cancel') {
            await client.cancelTask(taskId);
            notice = 'Cancellation requested.';
          } else if (message.type === 'publish') {
            const result = await client.publishTask(taskId);
            notice = result.pr.url
              ? `Draft PR created: ${result.pr.url}`
              : `Draft PR created: ${result.pr.prId}`;
          } else {
            return;
          }
        } catch (error) {
          notice = errorMessage(error);
        }
        await render();
        void refreshAll();
      },
    );
    await render();
  };

  const resolveApprover = async (): Promise<string | undefined> => {
    const configured = readSettings().decidedBy;
    if (configured) return configured;
    const value = await vscode.window.showInputBox({
      title: 'Approval principal',
      prompt: 'Your principal id (recorded on the approval decision)',
      ignoreFocusOut: true,
      validateInput: input =>
        input.trim() ? undefined : 'Enter your principal id',
    });
    return value === undefined ? undefined : value.trim();
  };

  const openApprovalPanel = async (requestId: string): Promise<void> => {
    const existing = approvalPanels.get(requestId);
    if (existing) {
      existing.reveal(vscode.ViewColumn.One);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'aitk.approval',
      `AI Toolkit Approval ${shortId(requestId)}`,
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    approvalPanels.set(requestId, panel);
    let notice: string | undefined;
    let shown: ApprovalSnapshot | undefined;
    let disposed = false;

    const render = async (): Promise<void> => {
      if (disposed) return;
      try {
        const client = await createClient();
        const detail: ApprovalRequestDetail =
          await client.getApprovalRequest(requestId);
        if (disposed) return;
        const issues = approvalBindingIssues(detail);
        shown = issues.length === 0 ? snapshotApproval(detail) : undefined;
        panel.webview.html = renderApprovalWebview({
          request: detail.request,
          candidate: detail.candidate,
          bindingIssues: issues,
          notice,
          nonce: createNonce(),
        });
      } catch (error) {
        if (disposed) return;
        shown = undefined;
        panel.webview.html = renderErrorWebview({
          title: `Approval ${shortId(requestId)}`,
          message: errorMessage(error),
          hint: 'Refresh to reload the approval request.',
          nonce: createNonce(),
        });
      }
    };

    panel.onDidDispose(() => {
      disposed = true;
      approvalPanels.delete(requestId);
    });
    panel.webview.onDidReceiveMessage(
      async (message: { type?: string; decision?: string } | undefined) => {
        if (!message?.type || disposed) return;
        if (message.type === 'refresh') {
          notice = undefined;
          await render();
          return;
        }
        if (message.type !== 'decide') return;
        if (
          message.decision !== 'approved' &&
          message.decision !== 'rejected'
        ) {
          return;
        }
        const decision = message.decision;
        const expected = shown;
        if (!expected) {
          notice =
            'Not submitted: the candidate binding was not verified on screen.';
          await render();
          return;
        }
        try {
          const client = await createClient();
          const before = await client.getApprovalRequest(requestId);
          // Fail closed if anything bound to the displayed candidate changed.
          assertApprovalStillBound(expected, before);
          const decidedBy = await resolveApprover();
          if (decidedBy === undefined) {
            notice = 'Decision cancelled (no principal provided).';
            await render();
            return;
          }
          let reason: string | undefined;
          if (decision === 'rejected') {
            reason = await vscode.window.showInputBox({
              title: 'Reject publication',
              prompt: 'Reason (optional)',
              ignoreFocusOut: true,
            });
            if (reason === undefined) {
              notice = 'Decision cancelled.';
              await render();
              return;
            }
          }
          const payload = buildApprovalDecision({
            decision,
            decidedBy,
            reason,
          });
          const updated = await client.decideApprovalRequest(
            requestId,
            payload,
          );
          notice =
            updated.status === 'approved'
              ? `Approved by ${updated.decidedBy ?? decidedBy}.`
              : `Rejected by ${updated.decidedBy ?? decidedBy}.`;
          shown = undefined;
          await render();
          void refreshAll();
        } catch (error) {
          if (
            error instanceof ApprovalStaleError ||
            error instanceof ApprovalBindingError
          ) {
            notice = `Not submitted: ${error.message}. The candidate changed; refresh and review the current candidate.`;
          } else {
            notice = errorMessage(error);
          }
          shown = undefined;
          await render();
        }
      },
    );
    await render();
  };

  const requireProjectId = async (): Promise<string | undefined> => {
    const settings = readSettings();
    if (settings.projectId) return settings.projectId;
    const value = await promptInput({
      title: 'AI Toolkit',
      prompt: 'Project id',
      required: true,
    });
    if (!value) return undefined;
    await setConfigValue('projectId', value);
    return value;
  };

  const showAuditCommand = async (): Promise<void> => {
    const projectId = await requireProjectId();
    if (!projectId) return;
    try {
      const events = await (await createClient()).getAudit(projectId);
      output.clear();
      output.appendLine(
        `Audit for project ${projectId} — ${events.length} event(s), tenant-scoped by the API`,
      );
      for (const event of events) {
        output.appendLine(
          `${event.occurredAt}  ${event.eventType.padEnd(28)} ${event.aggregateType}/${event.aggregateId}`,
        );
      }
      output.show(true);
    } catch (error) {
      void vscode.window.showErrorMessage(`AI Toolkit: ${errorMessage(error)}`);
    }
  };

  const showMetricsCommand = async (): Promise<void> => {
    const projectId = await requireProjectId();
    if (!projectId) return;
    try {
      const metrics = await (await createClient()).getMetrics(projectId);
      output.clear();
      output.appendLine(`Productivity metrics for project ${projectId}`);
      output.appendLine(JSON.stringify(metrics, null, 2));
      output.show(true);
    } catch (error) {
      void vscode.window.showErrorMessage(`AI Toolkit: ${errorMessage(error)}`);
    }
  };

  context.subscriptions.push(
    output,
    statusBar,
    tasksProvider,
    approvalsProvider,
    vscode.window.registerTreeDataProvider('aitk.tasks', tasksProvider),
    vscode.window.registerTreeDataProvider('aitk.approvals', approvalsProvider),
    vscode.commands.registerCommand('aitk.connect', () => connectCommand()),
    vscode.commands.registerCommand('aitk.submitTask', () =>
      submitTaskCommand(),
    ),
    vscode.commands.registerCommand('aitk.refresh', async () => {
      await refreshAll({ notify: true });
    }),
    vscode.commands.registerCommand(
      'aitk.openTask',
      async (taskId?: unknown) => {
        const id = typeof taskId === 'string' ? taskId : await pickTask();
        if (id) await openTaskPanel(id);
      },
    ),
    vscode.commands.registerCommand(
      'aitk.openApproval',
      async (requestId?: unknown) => {
        const id =
          typeof requestId === 'string' ? requestId : await pickApproval();
        if (id) await openApprovalPanel(id);
      },
    ),
    vscode.commands.registerCommand('aitk.showAudit', () => showAuditCommand()),
    vscode.commands.registerCommand('aitk.showMetrics', () =>
      showMetricsCommand(),
    ),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('aitk')) {
        restartTimer();
        void refreshAll();
      }
    }),
    {
      dispose: () => {
        if (pollTimer) clearInterval(pollTimer);
      },
    },
  );

  restartTimer();
  void refreshAll();
}

export function deactivate(): void {
  // Resources are disposed through the extension context subscriptions.
}
