import type {
  ApprovalRequest,
  EventEnvelope,
  TaskArtifact,
  TaskSpec,
} from '@ai-toolkit/platform-contracts';
import type { ApprovalCandidateSummary, PlanSummary } from './client';
import { shortSha } from './approval';
import {
  isCancellableStatus,
  isPublishableStatus,
  shortId,
} from './view-model';

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(
    /[&<>"']/g,
    char =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] as string,
  );
}

function renderList(items: Array<string | undefined>): string {
  const rows = items
    .filter((item): item is string => Boolean(item))
    .map(
      item =>
        `<div class="kv-row"><dt>${escapeHtml(item.split('\t')[0])}</dt><dd>${escapeHtml(item.split('\t').slice(1).join('\t'))}</dd></div>`,
    )
    .join('');
  return `<dl class="kv">${rows}</dl>`;
}

const BASE_STYLES = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    line-height: 1.5;
  }
  main { max-width: 860px; margin: 0 auto; padding: 24px 20px 40px; }
  header { border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 16px; margin-bottom: 20px; }
  .eyebrow { margin: 0 0 6px; color: var(--vscode-descriptionForeground); font-size: 11px; letter-spacing: .08em; text-transform: uppercase; }
  h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; font-weight: 600; }
  h2 { margin: 24px 0 8px; font-size: 13px; letter-spacing: .04em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
  p { margin: 0 0 8px; }
  code, .mono { font-family: var(--vscode-editor-font-family); font-size: 12px; overflow-wrap: anywhere; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--vscode-panel-border); font-size: 12px; }
  .pill.pending, .pill.running, .pill.verifying, .pill.planning, .pill.publishing { border-color: var(--vscode-charts-blue); }
  .pill.verified, .pill.completed, .pill.approved { border-color: var(--vscode-charts-green); }
  .pill.failed, .pill.rejected { border-color: var(--vscode-charts-red); }
  .alert { border-left: 3px solid var(--vscode-charts-orange); background: var(--vscode-inputValidation-warningBackground); padding: 10px 12px; margin: 0 0 16px; }
  .alert.error { border-left-color: var(--vscode-charts-red); background: var(--vscode-inputValidation-errorBackground); }
  .kv { display: grid; grid-template-columns: 160px minmax(0, 1fr); gap: 6px 16px; margin: 0; }
  .kv-row { display: contents; }
  .kv dt { color: var(--vscode-descriptionForeground); }
  .kv dd { margin: 0; overflow-wrap: anywhere; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  caption { text-align: left; color: var(--vscode-descriptionForeground); padding-bottom: 6px; }
  th, td { text-align: left; padding: 6px 10px 6px 0; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; overflow-wrap: anywhere; }
  th { font-weight: 600; color: var(--vscode-descriptionForeground); }
  ul.paths { list-style: none; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 6px; }
  ul.paths li { background: var(--vscode-textCodeBlock-background); padding: 2px 8px; border-radius: 4px; font-family: var(--vscode-editor-font-family); font-size: 12px; overflow-wrap: anywhere; }
  .muted { color: var(--vscode-descriptionForeground); }
  footer { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--vscode-panel-border); }
  button { font: inherit; padding: 7px 14px; border-radius: 2px; cursor: pointer; border: 1px solid var(--vscode-button-border, transparent); background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.danger { background: var(--vscode-button-secondaryBackground); color: var(--vscode-errorForeground); border-color: var(--vscode-errorForeground); }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: .5; cursor: not-allowed; }
  button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  #status { min-height: 1.5em; color: var(--vscode-descriptionForeground); }
`;

function scriptNonce(nonce: string): string {
  return `
  (function () {
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('button[data-action]').forEach(function (button) {
      button.addEventListener('click', function () {
        const action = button.getAttribute('data-action');
        const decision = button.getAttribute('data-decision');
        button.disabled = true;
        vscode.postMessage(decision ? { type: action, decision: decision } : { type: action });
      });
    });
    window.addEventListener('message', function (event) {
      const message = event.data;
      if (message && message.type === 'notice') {
        const status = document.getElementById('status');
        if (status) status.textContent = String(message.text || '');
      }
    });
  })();
  `;
}

function renderDocument(options: {
  title: string;
  nonce: string;
  body: string;
}): string {
  const { title, nonce, body } = options;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${escapeHtml(nonce)}'; script-src 'nonce-${escapeHtml(nonce)}';">
<title>${escapeHtml(title)}</title>
<style nonce="${escapeHtml(nonce)}">${BASE_STYLES}</style>
</head>
<body>
<main>
${body}
</main>
<script nonce="${escapeHtml(nonce)}">${scriptNonce(nonce)}</script>
</body>
</html>`;
}

function noticeHtml(notice: string | undefined): string {
  if (!notice) return '';
  return `<p class="alert error" role="alert">${escapeHtml(notice)}</p>`;
}

function statusPill(status: string): string {
  return `<span class="pill ${escapeHtml(status)}">${escapeHtml(status)}</span>`;
}

export interface ApprovalWebviewInput {
  request: ApprovalRequest;
  candidate: ApprovalCandidateSummary;
  bindingIssues: string[];
  notice?: string;
  nonce: string;
}

/**
 * Approval UX: displays the exact candidate, repository target, and check
 * evidence the decision authorizes. Decision buttons are disabled unless the
 * request is pending and fully bound to a verified candidate.
 */
export function renderApprovalWebview(input: ApprovalWebviewInput): string {
  const { request, candidate, bindingIssues, notice, nonce } = input;
  const decidable = request.status === 'pending' && bindingIssues.length === 0;
  const disabled = decidable ? '' : ' disabled';
  const paths = candidate.changedPaths ?? [];
  const checks = candidate.checks ?? [];
  const issueAlert =
    bindingIssues.length > 0
      ? `<div class="alert" role="alert"><strong>Decision unavailable.</strong> Refresh and review the current candidate: ${escapeHtml(bindingIssues.join('; '))}.</div>`
      : '';

  const summary = renderList([
    `Request id\t${request.requestId}`,
    `Task id\t${request.taskId}`,
    `Action being authorized\t${candidate.action}`,
    `Manifest id\t${candidate.manifestId ?? '—'}`,
    `Repository\t${candidate.repositoryId ?? '—'}`,
    `Base commit\t${candidate.baseSha ?? '—'}`,
    `Target branch\t${candidate.targetBranch ?? '—'}`,
    `Candidate tree\t${candidate.candidateTreeSha ?? '—'}`,
    `Verification\t${candidate.verificationStatus ?? 'unknown'}`,
    candidate.verifiedAt ? `Verified at\t${candidate.verifiedAt}` : undefined,
    `Requested by\t${request.requestedBy ?? '—'} at ${request.requestedAt}`,
    request.expiresAt ? `Decision deadline\t${request.expiresAt}` : undefined,
    request.decidedBy
      ? `Decided by\t${request.decidedBy} at ${request.decidedAt ?? '—'}`
      : undefined,
    request.decisionReason
      ? `Decision reason\t${request.decisionReason}`
      : undefined,
    request.approvalId ? `Granted approval\t${request.approvalId}` : undefined,
  ]);

  const pathsHtml =
    paths.length > 0
      ? `<ul class="paths">${paths.map(path => `<li>${escapeHtml(path)}</li>`).join('')}</ul>`
      : '<p class="muted">No changed paths reported.</p>';

  const checksHtml =
    checks.length > 0
      ? `<table><caption>Checks evaluated against candidate tree ${escapeHtml(shortSha(candidate.candidateTreeSha))}</caption><thead><tr><th scope="col">Check</th><th scope="col">Status</th><th scope="col">Tool</th><th scope="col">Exit</th></tr></thead><tbody>${checks
          .map(
            check =>
              `<tr><td>${escapeHtml(check.id)}</td><td>${statusPill(check.status)}</td><td>${escapeHtml(check.tool)} ${escapeHtml(check.toolVersion)}</td><td>${escapeHtml(check.exitCode ?? '—')}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<p class="muted">No checks reported in the manifest.</p>';

  const actions = [
    `<button type="button" class="primary" data-action="decide" data-decision="approved"${disabled}>Approve publication</button>`,
    `<button type="button" class="danger" data-action="decide" data-decision="rejected"${disabled}>Reject</button>`,
    '<button type="button" data-action="refresh">Refresh</button>',
  ].join('\n');

  const body = `<header>
<p class="eyebrow">AI Toolkit · publication approval</p>
<h1>Authorize publishing this exact candidate</h1>
<p>Request <code>${escapeHtml(shortId(request.requestId))}</code> ${statusPill(request.status)}</p>
</header>
${noticeHtml(notice)}
${issueAlert}
<section aria-labelledby="authorization-heading">
<h2 id="authorization-heading">What this decision authorizes</h2>
${summary}
</section>
<section aria-labelledby="paths-heading">
<h2 id="paths-heading">Changed paths (${escapeHtml(paths.length)})</h2>
${pathsHtml}
</section>
<section aria-labelledby="checks-heading">
<h2 id="checks-heading">Verification evidence</h2>
${checksHtml}
</section>
<footer>
${actions}
<p id="status" role="status" aria-live="polite"></p>
</footer>`;

  return renderDocument({ title: 'Publication approval', nonce, body });
}

export interface TaskWebviewInput {
  task: TaskSpec;
  events: EventEnvelope[];
  plan?: PlanSummary;
  artifacts?: TaskArtifact[];
  notice?: string;
  nonce: string;
}

/** Task visualization: state, target, plan steps, artifacts, and events. */
export function renderTaskWebview(input: TaskWebviewInput): string {
  const { task, events, plan, artifacts, notice, nonce } = input;
  const criteria = task.acceptanceCriteria
    .map(
      item =>
        `<li><code>${escapeHtml(item.id)}</code> ${escapeHtml(item.description)} <span class="muted">(${escapeHtml(item.verification)})</span></li>`,
    )
    .join('');

  const summary = renderList([
    `Task id\t${task.taskId}`,
    `Status\t${task.status}`,
    `Objective\t${task.objective}`,
    `Repository\t${task.repository.repositoryId} (${task.repository.provider}: ${task.repository.owner}/${task.repository.name})`,
    `Base commit\t${task.repository.baseSha}`,
    task.repository.targetBranch
      ? `Target branch\t${task.repository.targetBranch}`
      : undefined,
    `Schema version\t${task.schemaVersion}`,
    `Version\t${task.version}`,
    `Created\t${task.createdAt}`,
    `Updated\t${task.updatedAt}`,
  ]);

  const planHtml = plan
    ? `<table><caption>Plan ${escapeHtml(plan.planId)} pinned to base ${escapeHtml(shortSha(plan.baseSha))}</caption><thead><tr><th scope="col">Step</th><th scope="col">Title</th><th scope="col">Kind</th><th scope="col">Role</th><th scope="col">Depends on</th></tr></thead><tbody>${plan.steps
        .map(
          step =>
            `<tr><td><code>${escapeHtml(step.stepId)}</code></td><td>${escapeHtml(step.title)}</td><td>${escapeHtml(step.kind)}</td><td>${escapeHtml(step.role)}</td><td>${escapeHtml((step.dependsOn ?? []).join(', ') || '—')}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="muted">No plan recorded yet.</p>';

  const artifactList = artifacts ?? [];
  const artifactsHtml =
    artifactList.length > 0
      ? `<table><caption>Evidence and outputs recorded for this task</caption><thead><tr><th scope="col">Kind</th><th scope="col">Artifact</th><th scope="col">Created</th><th scope="col">sha256</th></tr></thead><tbody>${artifactList
          .map(
            artifact =>
              `<tr><td>${escapeHtml(artifact.kind)}</td><td><code>${escapeHtml(artifact.artifactId)}</code></td><td>${escapeHtml(artifact.createdAt)}</td><td>${escapeHtml(artifact.sha256 ? shortSha(artifact.sha256) : '—')}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<p class="muted">No artifacts recorded yet.</p>';

  const eventsHtml =
    events.length > 0
      ? `<table><caption>${escapeHtml(events.length)} domain events, oldest first</caption><thead><tr><th scope="col">Occurred</th><th scope="col">Event</th></tr></thead><tbody>${events
          .map(
            event =>
              `<tr><td class="mono">${escapeHtml(event.occurredAt)}</td><td>${escapeHtml(event.eventType)}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<p class="muted">No events recorded yet.</p>';

  const actions = [
    '<button type="button" data-action="refresh">Refresh</button>',
  ];
  if (isPublishableStatus(task.status)) {
    actions.unshift(
      '<button type="button" class="primary" data-action="publish">Publish draft PR</button>',
    );
  }
  if (isCancellableStatus(task.status)) {
    actions.push(
      '<button type="button" class="danger" data-action="cancel">Cancel task</button>',
    );
  }

  const body = `<header>
<p class="eyebrow">AI Toolkit · task</p>
<h1>${escapeHtml(task.objective || task.taskId)}</h1>
<p><code>${escapeHtml(task.taskId)}</code> ${statusPill(task.status)}</p>
</header>
${noticeHtml(notice)}
<section aria-labelledby="target-heading">
<h2 id="target-heading">Task state</h2>
${summary}
</section>
<section aria-labelledby="criteria-heading">
<h2 id="criteria-heading">Acceptance criteria</h2>
<ul>${criteria}</ul>
</section>
<section aria-labelledby="plan-heading">
<h2 id="plan-heading">Plan</h2>
${planHtml}
</section>
<section aria-labelledby="evidence-heading">
<h2 id="evidence-heading">Artifacts</h2>
${artifactsHtml}
</section>
<section aria-labelledby="events-heading">
<h2 id="events-heading">Event log</h2>
${eventsHtml}
</section>
<footer>
${actions.join('\n')}
<p id="status" role="status" aria-live="polite"></p>
</footer>`;

  return renderDocument({
    title: `Task ${shortId(task.taskId)}`,
    nonce,
    body,
  });
}

export function renderErrorWebview(options: {
  title: string;
  message: string;
  hint?: string;
  nonce: string;
}): string {
  const { title, message, hint, nonce } = options;
  const body = `<header>
<p class="eyebrow">AI Toolkit</p>
<h1>${escapeHtml(title)}</h1>
</header>
<p class="alert error" role="alert">${escapeHtml(message)}</p>
${hint ? `<p class="muted">${escapeHtml(hint)}</p>` : ''}
<footer>
<button type="button" data-action="refresh">Retry</button>
<p id="status" role="status" aria-live="polite"></p>
</footer>`;
  return renderDocument({ title, nonce, body });
}
