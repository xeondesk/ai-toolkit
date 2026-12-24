import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { initConfig, loadConfig } from './config';

const USAGE = `aitk — KhulnaSoft AI Toolkit CLI

Usage:
  aitk init [--api-url <url>]           Create .aitk/config.json
  aitk task create --project <id> --repo-id <id> --owner <o> --name <n>
       --base-sha <sha> --objective <text> [--acceptance <text>] [--json]
  aitk task show <task-id> [--json]
  aitk task list --project <id> [--json]
  aitk task logs <task-id> [--follow] [--json]
  aitk task trace <task-id> --project <id> [--json]
  aitk task cancel <task-id> [--json]
  aitk task artifacts <task-id> [--json]
  aitk task approve <task-id> --by <principal> [--expires <iso>] [--json]
  aitk task request-approval <task-id> [--by <who>] [--expires <iso>] [--json]
  aitk task publish <task-id> [--approval <id>] [--json]
  aitk artifact inspect <artifact-id> --task <task-id> [--json]
  aitk verify <task-id> [--json]
  aitk review <task-id> [--json]
  aitk pr create <task-id> --draft [--approval <id>] [--json]
  aitk approvals list [--status <s>] [--task <id>] [--json]
  aitk approvals show <request-id> [--json]
  aitk approvals decide <request-id> --by <principal> [--reject] [--reason <text>] [--expires <iso>] [--json]
  aitk approvals approve <request-id> --by <principal> [--expires <iso>] [--json]
  aitk approvals reject <request-id> --by <principal> [--reason <text>] [--json]
  aitk audit --project <id> [--limit <n>] [--json]
  aitk metrics --project <id> [--json]
  aitk usage --project <id> [--since <iso>] [--until <iso>] [--json]
  aitk policy show --project <id> [--json]
  aitk policy set --project <id> --file <policy.json> [--json]
  aitk policy set --project <id> [--allowed-providers a,b]
       [--allowed-network-policies deny_by_default,allowlist]
       [--required-capabilities os:linux,gpu]
       [--require-approval [true|false]]
       [--max-task-cost-micros <n>] [--max-task-deadline-seconds <n>]
       [--max-concurrent-tasks <n>]
       [--quota-window day|month|total] [--quota-max-tasks <n>]
       [--quota-max-compute-minutes <n>] [--quota-max-tokens <n>]
       [--quota-max-model-spend-micros <n>] [--by <principal>] [--json]
  aitk policy clear --project <id> [--json]
  aitk worker status [--json]
  aitk worker pools [--json]
  aitk architecture list --project <id> [--json]
  aitk architecture graph --project <id> --repository <id> [--json]
  aitk architecture impact --project <id> --repository <id> --paths <a,b> [--json]
  aitk recommendations list [--project <id>] [--repo <id>] [--status <s>] [--kind <k>] [--json]
  aitk recommendations decide <id> --by <principal> (--acted|--dismissed) [--reason <text>] [--json]
  aitk memories list --project <id> [--status <s>] [--json]
  aitk memories revalidate <id> --revision <sha> [--json]
  aitk memories retract <id> [--reason <text>] [--json]
  aitk plan create <task-id> [--json]
  aitk plan show <task-id> [--json]
`;

function parseArgs(argv: string[]): {
  flags: Map<string, string>;
  positional: string[];
} {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, 'true');
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function out(json: boolean, value: unknown): void {
  if (json) {
    console.log(JSON.stringify(value, null, 2));
  } else if (typeof value === 'string') {
    console.log(value);
  } else {
    console.log(JSON.stringify(value));
  }
}

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  const config = loadConfig();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (config.token) headers.authorization = `Bearer ${config.token}`;
  const res = await fetch(`${config.apiUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as unknown;
  if (!res.ok) {
    const message =
      typeof data === 'object' && data !== null && 'error' in data
        ? String(
            (data as { error: { message?: string } }).error.message ??
              res.statusText,
          )
        : res.statusText;
    throw new Error(`${res.status} ${message}`);
  }
  return { status: res.status, data };
}

interface TaskRepositoryRef {
  repositoryId: string;
  baseSha: string;
  targetBranch?: string;
}

interface ArtifactSummary {
  artifactId?: string;
  kind: string;
  content?: string;
}

interface TraceSpanView {
  spanId: string;
  kind: string;
  name: string;
  status: string;
  durationMs?: number;
  children?: TraceSpanView[];
}

interface TaskTraceView {
  traceId: string;
  taskId: string;
  root: TraceSpanView;
  summary?: {
    spanCount: number;
    durationMs?: number;
    usage?: {
      modelCalls: number;
      toolCalls: number;
      inputTokens: number;
      outputTokens: number;
      costMicros: number;
    };
  };
}

/** Renders a task trace tree for the terminal (two-space per level). */
function formatTaskTrace(trace: TaskTraceView): string {
  const lines = [`trace ${trace.traceId} (task ${trace.taskId})`];
  const visit = (span: TraceSpanView, depth: number): void => {
    const duration =
      span.durationMs !== undefined ? ` ${span.durationMs}ms` : '';
    lines.push(
      `${'  '.repeat(depth + 1)}${span.kind} ${span.name} [${span.status}]${duration} (${span.spanId})`,
    );
    for (const child of span.children ?? []) visit(child, depth + 1);
  };
  visit(trace.root, 0);
  const summary = trace.summary;
  if (summary) {
    const usage = summary.usage;
    lines.push(
      `summary: ${summary.spanCount} spans` +
        (summary.durationMs !== undefined ? `, ${summary.durationMs}ms` : '') +
        (usage
          ? `, ${usage.modelCalls} model calls, ${usage.toolCalls} tool calls, ${usage.inputTokens + usage.outputTokens} tokens, ${usage.costMicros} micros`
          : ''),
    );
  }
  return lines.join('\n');
}

function requireFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (!value || value === 'true') {
    throw new Error(`missing required flag --${name}`);
  }
  return value;
}

/** Streams task events over SSE until the API signals `event: end`. */
async function streamEvents(taskId: string): Promise<void> {
  const config = loadConfig();
  const headers: Record<string, string> = { accept: 'text/event-stream' };
  if (config.token) headers.authorization = `Bearer ${config.token}`;
  const res = await fetch(
    `${config.apiUrl}/v1/tasks/${encodeURIComponent(taskId)}/events/stream`,
    { headers },
  );
  if (!res.ok || !res.body) {
    throw new Error(`${res.status} ${res.statusText}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const lines = block.split('\n');
      const dataLine = lines.find(l => l.startsWith('data: '));
      if (dataLine && dataLine.slice(6) !== '{}') {
        console.log(dataLine.slice(6));
      }
      if (lines.includes('event: end')) return;
    }
  }
}

/** Finds an artifact of `kind` for a task, most recent first. */
async function findArtifact(
  taskId: string,
  kind: string,
): Promise<ArtifactSummary | undefined> {
  const base = `/v1/tasks/${encodeURIComponent(taskId)}`;
  const { data } = await api('GET', `${base}/artifacts`);
  const artifact = ((data as { artifacts?: ArtifactSummary[] }).artifacts ?? [])
    .filter(a => a.kind === kind)
    .reverse()
    .find(a => a.artifactId);
  if (!artifact?.artifactId) return undefined;
  const detail = await api(
    'GET',
    `${base}/artifacts/${encodeURIComponent(artifact.artifactId)}`,
  );
  return (detail.data as { artifact?: ArtifactSummary }).artifact;
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const [command, sub] = argv;
  const rest = argv.slice(
    [
      'task',
      'plan',
      'approvals',
      'recommendations',
      'memories',
      'architecture',
      'policy',
      'artifact',
      'pr',
    ].includes(command ?? '')
      ? 2
      : 1,
  );
  const { flags, positional } = parseArgs(rest);
  const json = flags.has('json');

  if (
    !command ||
    command === '--help' ||
    command === '-h' ||
    command === 'help'
  ) {
    console.log(USAGE);
    return 0;
  }

  if (command === 'init') {
    const path = initConfig(flags.get('api-url'));
    out(json, { created: path });
    return 0;
  }

  if (command === 'task') {
    if (sub === 'create') {
      const { data } = await api('POST', '/v1/tasks', {
        schemaVersion: '1.0',
        projectId: requireFlag(flags, 'project'),
        repository: {
          repositoryId: requireFlag(flags, 'repo-id'),
          provider: flags.get('provider') ?? 'github',
          owner: requireFlag(flags, 'owner'),
          name: requireFlag(flags, 'name'),
          baseSha: requireFlag(flags, 'base-sha'),
        },
        objective: requireFlag(flags, 'objective'),
        acceptanceCriteria: [
          {
            id: 'AC-001',
            description: flags.get('acceptance') ?? 'Objective is satisfied',
            verification: 'manual',
          },
        ],
      });
      out(json, data);
      return 0;
    }
    if (sub === 'show') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const { data } = await api('GET', `/v1/tasks/${encodeURIComponent(id)}`);
      out(json, data);
      return 0;
    }
    if (sub === 'logs') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      if (flags.has('follow')) {
        await streamEvents(id);
        return 0;
      }
      const { data } = await api(
        'GET',
        `/v1/tasks/${encodeURIComponent(id)}/events`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'trace') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const projectId = requireFlag(flags, 'project');
      const { data } = await api(
        'GET',
        `/v1/tasks/${encodeURIComponent(id)}/trace?projectId=${encodeURIComponent(projectId)}`,
      );
      const trace = (data as { trace: TaskTraceView }).trace;
      if (json) {
        out(true, trace);
      } else {
        console.log(formatTaskTrace(trace));
      }
      return 0;
    }
    if (sub === 'list') {
      const projectId = requireFlag(flags, 'project');
      const { data } = await api(
        'GET',
        `/v1/tasks?projectId=${encodeURIComponent(projectId)}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'cancel') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const { data } = await api(
        'POST',
        `/v1/tasks/${encodeURIComponent(id)}/cancel`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'artifacts') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const { data } = await api(
        'GET',
        `/v1/tasks/${encodeURIComponent(id)}/artifacts`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'approve') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const base = `/v1/tasks/${encodeURIComponent(id)}`;
      // Bind the approval to the exact verified candidate: read the task for
      // repository identity and the artifacts for the candidate tree sha.
      const { data: taskData } = await api('GET', base);
      const task = (taskData as { task: { repository: TaskRepositoryRef } })
        .task;
      const { data: artifactData } = await api('GET', `${base}/artifacts`);
      const artifacts =
        (artifactData as { artifacts: ArtifactSummary[] }).artifacts ?? [];
      const manifest = [...artifacts]
        .reverse()
        .map(a => {
          try {
            return a.kind === 'verification-manifest' && a.content
              ? (JSON.parse(a.content) as {
                  verification?: { status?: string };
                  repository?: { candidateTreeSha?: string };
                })
              : undefined;
          } catch {
            return undefined;
          }
        })
        .find(m => m?.verification?.status === 'verified');
      const candidateTreeSha = manifest?.repository?.candidateTreeSha;
      if (!candidateTreeSha) {
        throw new Error('no verified candidate manifest found for task');
      }
      const { data } = await api('POST', `${base}/approvals`, {
        grantedBy: requireFlag(flags, 'by'),
        candidateTreeSha,
        repositoryId: task.repository.repositoryId,
        baseSha: task.repository.baseSha,
        targetBranch: task.repository.targetBranch,
        expiresAt:
          flags.get('expires') ??
          new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        nonce: flags.get('nonce') ?? crypto.randomUUID(),
      });
      out(json, data);
      return 0;
    }
    if (sub === 'request-approval') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const body: Record<string, string> = {};
      const requestedBy = flags.get('by');
      const expires = flags.get('expires');
      if (requestedBy) body.requestedBy = requestedBy;
      if (expires) body.expiresAt = expires;
      const { data } = await api(
        'POST',
        `/v1/tasks/${encodeURIComponent(id)}/approval-requests`,
        Object.keys(body).length ? body : undefined,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'publish') {
      const id = positional[0];
      if (!id) throw new Error('task id required');
      const approvalId = flags.get('approval');
      const { data } = await api(
        'POST',
        `/v1/tasks/${encodeURIComponent(id)}/publish`,
        approvalId ? { approvalId } : {},
      );
      out(json, data);
      return 0;
    }
  }

  if (command === 'approvals') {
    if (sub === 'list') {
      const params = new URLSearchParams();
      if (flags.get('status')) params.set('status', flags.get('status')!);
      if (flags.get('task')) params.set('taskId', flags.get('task')!);
      const qs = params.toString();
      const { data } = await api(
        'GET',
        `/v1/approval-requests${qs ? `?${qs}` : ''}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'show') {
      const id = positional[0];
      if (!id) throw new Error('approval request id required');
      const { data } = await api(
        'GET',
        `/v1/approval-requests/${encodeURIComponent(id)}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'decide' || sub === 'approve' || sub === 'reject') {
      const id = positional[0];
      if (!id) throw new Error('approval request id required');
      const decision =
        sub === 'reject' || (sub === 'decide' && flags.has('reject'))
          ? 'rejected'
          : 'approved';
      const { data } = await api(
        'POST',
        `/v1/approval-requests/${encodeURIComponent(id)}/decision`,
        {
          decision,
          decidedBy: requireFlag(flags, 'by'),
          reason: flags.get('reason'),
          expiresAt: flags.get('expires'),
        },
      );
      out(json, data);
      return 0;
    }
    throw new Error(`unknown approvals subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'artifact') {
    if (sub !== 'inspect') {
      throw new Error(`unknown artifact subcommand: ${sub ?? '(none)'}`);
    }
    const artifactId = positional[0];
    const taskId = requireFlag(flags, 'task');
    if (!artifactId) throw new Error('artifact id required');
    const { data } = await api(
      'GET',
      `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}`,
    );
    out(json, data);
    return 0;
  }

  if (command === 'verify' || command === 'review') {
    const taskId = positional[0];
    if (!taskId) throw new Error('task id required');
    const artifact = await findArtifact(
      taskId,
      command === 'verify' ? 'verification-manifest' : 'agent-review',
    );
    if (!artifact) {
      throw new Error(
        `no ${command === 'verify' ? 'verification manifest' : 'agent review'} artifact for task ${taskId}`,
      );
    }
    // Evidence artifacts are output verbatim; --json wraps them stably.
    let content: unknown = artifact.content;
    if (typeof content === 'string') {
      try {
        content = JSON.parse(content);
      } catch {
        // keep raw text
      }
    }
    out(json, content ?? artifact);
    return 0;
  }

  if (command === 'pr') {
    if (sub !== 'create') {
      throw new Error(`unknown pr subcommand: ${sub ?? '(none)'}`);
    }
    const taskId = positional[0];
    if (!taskId) throw new Error('task id required');
    // Draft PRs are the only supported publication mode (blueprint Phase 3).
    if (!flags.has('draft')) {
      throw new Error('pr create requires --draft (merging is unsupported)');
    }
    const approvalId = flags.get('approval');
    const { data } = await api(
      'POST',
      `/v1/tasks/${encodeURIComponent(taskId)}/publish`,
      approvalId ? { approvalId } : {},
    );
    out(json, data);
    return 0;
  }

  if (command === 'audit') {
    const params = new URLSearchParams();
    params.set('projectId', requireFlag(flags, 'project'));
    if (flags.get('limit')) params.set('limit', flags.get('limit')!);
    const { data } = await api('GET', `/v1/audit?${params.toString()}`);
    out(json, data);
    return 0;
  }

  if (command === 'metrics') {
    const projectId = requireFlag(flags, 'project');
    const { data } = await api(
      'GET',
      `/v1/metrics?projectId=${encodeURIComponent(projectId)}`,
    );
    out(json, data);
    return 0;
  }

  if (command === 'usage') {
    const params = new URLSearchParams();
    params.set('projectId', requireFlag(flags, 'project'));
    if (flags.get('since')) params.set('since', flags.get('since')!);
    if (flags.get('until')) params.set('until', flags.get('until')!);
    const { data } = await api('GET', `/v1/usage?${params.toString()}`);
    out(json, data);
    return 0;
  }

  if (command === 'policy') {
    const projectId = requireFlag(flags, 'project');
    const policyPath = `/v1/policies?projectId=${encodeURIComponent(projectId)}`;
    if (sub === 'show') {
      const { data } = await api('GET', policyPath);
      out(json, data);
      return 0;
    }
    if (sub === 'clear') {
      const { data } = await api('DELETE', policyPath);
      out(json, data);
      return 0;
    }
    if (sub === 'set') {
      let body: Record<string, unknown> = {};
      const file = flags.get('file');
      if (file) {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('policy file must contain a JSON object');
        }
        body = { ...(parsed as Record<string, unknown>) };
      }
      const csv = (value: string | undefined) =>
        value
          ?.split(',')
          .map(item => item.trim())
          .filter(Boolean);
      if (flags.get('allowed-providers')) {
        body.allowedProviders = csv(flags.get('allowed-providers'));
      }
      if (flags.get('allowed-network-policies')) {
        body.allowedNetworkPolicies = csv(
          flags.get('allowed-network-policies'),
        );
      }
      if (flags.get('required-capabilities')) {
        body.requiredWorkerCapabilities = csv(
          flags.get('required-capabilities'),
        );
      }
      if (flags.has('require-approval')) {
        body.requirePublicationApproval =
          flags.get('require-approval') !== 'false';
      }
      for (const [flag, field] of [
        ['max-task-cost-micros', 'maxTaskCostMicros'],
        ['max-task-deadline-seconds', 'maxTaskDeadlineSeconds'],
        ['max-concurrent-tasks', 'maxConcurrentTasks'],
      ] as const) {
        if (flags.get(flag) !== undefined) {
          body[field] = Number(flags.get(flag));
        }
      }
      const quota: Record<string, unknown> = {};
      if (flags.get('quota-window')) quota.window = flags.get('quota-window');
      for (const [flag, field] of [
        ['quota-max-tasks', 'maxTasks'],
        ['quota-max-compute-minutes', 'maxComputeMinutes'],
        ['quota-max-tokens', 'maxTokens'],
        ['quota-max-model-spend-micros', 'maxModelSpendMicros'],
      ] as const) {
        if (flags.get(flag) !== undefined) {
          quota[field] = Number(flags.get(flag));
        }
      }
      if (Object.keys(quota).length > 0) body.quota = quota;
      if (flags.get('by')) body.updatedBy = flags.get('by');
      if (Object.keys(body).length === 0) {
        throw new Error('policy set requires --file or policy flags');
      }
      const { data } = await api('PUT', policyPath, body);
      out(json, data);
      return 0;
    }
    throw new Error(`unknown policy subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'worker') {
    if (sub === 'status') {
      const { data } = await api('GET', '/v1/workers');
      out(json, data);
      return 0;
    }
    if (sub === 'pools') {
      const { data } = await api('GET', '/v1/worker-pools');
      out(json, data);
      return 0;
    }
    throw new Error(`unknown worker subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'architecture') {
    if (sub === 'list') {
      const projectId = requireFlag(flags, 'project');
      const { data } = await api(
        'GET',
        `/v1/architecture?projectId=${encodeURIComponent(projectId)}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'graph' || sub === 'impact') {
      const params = new URLSearchParams();
      params.set('projectId', requireFlag(flags, 'project'));
      params.set('repositoryId', requireFlag(flags, 'repository'));
      if (sub === 'impact') {
        params.set('paths', requireFlag(flags, 'paths'));
      }
      const { data } = await api(
        'GET',
        `/v1/architecture/${sub}?${params.toString()}`,
      );
      out(json, data);
      return 0;
    }
    throw new Error(`unknown architecture subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'recommendations') {
    if (sub === 'list') {
      const params = new URLSearchParams();
      for (const [flag, param] of [
        ['project', 'projectId'],
        ['repo', 'repositoryId'],
        ['status', 'status'],
        ['kind', 'kind'],
      ] as const) {
        if (flags.get(flag)) params.set(param, flags.get(flag)!);
      }
      const qs = params.toString();
      const { data } = await api(
        'GET',
        `/v1/recommendations${qs ? `?${qs}` : ''}`,
      );
      out(json, data);
      return 0;
    }
    if (sub === 'decide') {
      const id = positional[0];
      if (!id) throw new Error('recommendation id required');
      const status = flags.has('acted')
        ? 'acted'
        : flags.has('dismissed')
          ? 'dismissed'
          : undefined;
      if (!status) throw new Error('pass --acted or --dismissed');
      const { data } = await api(
        'POST',
        `/v1/recommendations/${encodeURIComponent(id)}/decision`,
        {
          status,
          decidedBy: requireFlag(flags, 'by'),
          reason: flags.get('reason'),
        },
      );
      out(json, data);
      return 0;
    }
    throw new Error(`unknown recommendations subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'memories') {
    if (sub === 'list') {
      const params = new URLSearchParams();
      params.set('projectId', requireFlag(flags, 'project'));
      if (flags.get('status')) params.set('status', flags.get('status')!);
      const { data } = await api('GET', `/v1/memories?${params.toString()}`);
      out(json, data);
      return 0;
    }
    const id = positional[0];
    if (!id) throw new Error('memory id required');
    if (sub === 'revalidate') {
      const { data } = await api(
        'POST',
        `/v1/memories/${encodeURIComponent(id)}/revalidate`,
        { revision: requireFlag(flags, 'revision') },
      );
      out(json, data);
      return 0;
    }
    if (sub === 'retract') {
      const { data } = await api(
        'POST',
        `/v1/memories/${encodeURIComponent(id)}/retract`,
        { reason: flags.get('reason') },
      );
      out(json, data);
      return 0;
    }
    throw new Error(`unknown memories subcommand: ${sub ?? '(none)'}`);
  }

  if (command === 'plan') {
    const taskId = positional[0];
    if (!taskId) throw new Error('task id required');
    const path = `/v1/tasks/${encodeURIComponent(taskId)}/plan`;
    if (sub === 'create') {
      const { data } = await api('POST', path);
      out(json, data);
      return 0;
    }
    if (sub === 'show') {
      const { data } = await api('GET', path);
      out(json, data);
      return 0;
    }
  }

  console.error(`unknown command: ${command} ${sub ?? ''}\n`);
  console.error(USAGE);
  return 2;
}

let isMain = false;
try {
  isMain =
    Boolean(process.argv[1]) &&
    import.meta.url === pathToFileURL(realpathSync(process.argv[1]!)).href;
} catch {
  isMain = false;
}
if (isMain) {
  runCli()
    .then(code => process.exit(code))
    .catch(error => {
      console.error(
        `aitk: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    });
}
