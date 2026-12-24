/**
 * Single-page console UI (vanilla JS, no build step). Talks to the API
 * through the console server's /v1 proxy — no CORS, token stays server-side.
 */
export const CONSOLE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Toolkit Console</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
         background: #0d1117; color: #c9d1d9; }
  header { display: flex; gap: 8px; align-items: center; padding: 10px 16px;
           background: #161b22; border-bottom: 1px solid #30363d; }
  header h1 { font-size: 15px; margin: 0; font-weight: 600; }
  input, button { font: inherit; background: #0d1117; color: #c9d1d9;
                  border: 1px solid #30363d; border-radius: 6px; padding: 5px 9px; }
  button { cursor: pointer; background: #238636; border-color: #238636; color: #fff; }
  button.secondary { background: #21262d; border-color: #30363d; color: #c9d1d9; }
  button.danger { background: #da3633; border-color: #da3633; }
  main { display: grid; grid-template-columns: 340px 1fr; gap: 0; min-height: calc(100vh - 49px); }
  nav { border-right: 1px solid #30363d; overflow-y: auto; }
  nav h2, section h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em;
                       color: #8b949e; margin: 14px 12px 6px; }
  .item { padding: 8px 12px; border-bottom: 1px solid #21262d; cursor: pointer; }
  .item:hover, .item.active { background: #161b22; }
  .item .id { color: #58a6ff; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 10px; font-size: 11px;
           background: #21262d; border: 1px solid #30363d; margin-left: 6px; }
  .badge.verified, .badge.completed, .badge.approved { color: #3fb950; border-color: #238636; }
  .badge.failed, .badge.rejected { color: #f85149; border-color: #da3633; }
  .badge.pending, .badge.running, .badge.needs_changes { color: #d29922; border-color: #9e6a03; }
  section { padding: 16px 20px; overflow-y: auto; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px;
          padding: 14px 16px; margin-bottom: 14px; }
  .kv { display: grid; grid-template-columns: 160px 1fr; gap: 4px 12px; font-size: 13px; }
  .kv dt { color: #8b949e; } .kv dd { margin: 0; word-break: break-all; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #21262d; }
  th { color: #8b949e; font-weight: 600; }
  .paths span { display: inline-block; background: #21262d; border-radius: 4px;
                padding: 1px 6px; margin: 2px 4px 2px 0; font-size: 12px; }
  .muted { color: #8b949e; }
  .err { color: #f85149; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
</style>
</head>
<body>
<header>
  <h1>AI Toolkit Console</h1>
  <input id="project" placeholder="project id" size="18">
  <button id="load">Load</button>
  <span class="muted" id="status"></span>
</header>
<main>
  <nav>
    <h2>Tasks</h2><div id="tasks"></div>
    <h2>Pending approvals</h2><div id="approvals"></div>
    <h2>Audit</h2><div id="audit"></div>
    <h2>Recommendations</h2><div id="recs"></div>
    <h2>Memories</h2><div id="memories"></div>
    <h2>Project</h2>
    <div class="item" id="policy-link">Project policies</div>
    <div class="item" id="usage-link">Usage report</div>
    <h2>Insights</h2>
    <div class="item" id="metrics-link">Productivity metrics</div>
    <div class="item" id="architecture-link">Architecture explorer</div>
    <div class="item" id="new-task-link">+ New task</div>
  </nav>
  <section id="detail"><p class="muted">Select a task or approval request.</p></section>
</main>
<script>
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const short = s => s && s.length > 14 ? s.slice(0, 8) + '…' + s.slice(-4) : (s ?? '');
let projectId = localStorage.getItem('aitk.project') || '';
let selectedTask = null;
let pollTimer = null;

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || res.statusText);
  return data;
}

function badge(status) {
  return '<span class="badge ' + esc(status) + '">' + esc(status) + '</span>';
}

async function loadTasks() {
  if (!projectId) return;
  const { tasks } = await api('/v1/tasks?projectId=' + encodeURIComponent(projectId));
  $('#tasks').innerHTML = tasks.map(t =>
    '<div class="item" data-task="' + esc(t.taskId) + '">' +
    '<span class="id">' + esc(short(t.taskId)) + '</span>' + badge(t.status) +
    '<div class="muted">' + esc((t.objective || '').slice(0, 60)) + '</div></div>').join('');
  document.querySelectorAll('#tasks .item').forEach(el =>
    el.onclick = () => selectTask(el.dataset.task));
}

async function loadApprovals() {
  const { requests } = await api('/v1/approval-requests?status=pending');
  $('#approvals').innerHTML = requests.length ? requests.map(r =>
    '<div class="item" data-req="' + esc(r.requestId) + '">' +
    '<span class="id">' + esc(short(r.requestId)) + '</span>' + badge(r.status) +
    '<div class="muted">' + esc(r.action) + ' · ' + esc(short(r.candidateTreeSha)) + '</div></div>').join('')
    : '<div class="item muted">none pending</div>';
  document.querySelectorAll('#approvals .item[data-req]').forEach(el =>
    el.onclick = () => selectRequest(el.dataset.req));
}

async function loadAudit() {
  if (!projectId) return;
  const { events } = await api('/v1/audit?projectId=' + encodeURIComponent(projectId) + '&limit=50');
  $('#audit').innerHTML = events.slice().reverse().map(e =>
    '<div class="item"><span class="muted">' + esc(e.occurredAt.slice(11, 19)) + '</span> ' +
    '<span class="id">' + esc(e.eventType) + '</span> ' +
    '<div class="muted">' + esc(short(e.aggregateId)) + '</div></div>').join('');
}

async function loadRecs() {
  const qs = projectId ? '?projectId=' + encodeURIComponent(projectId) : '';
  const { recommendations } = await api('/v1/recommendations' + qs);
  $('#recs').innerHTML = recommendations.length ? recommendations.map(r =>
    '<div class="item" data-rec="' + esc(r.recommendationId) + '">' +
    '<span class="id">' + esc(r.kind) + '</span>' + badge(r.status) +
    '<div class="muted">' + esc((r.title || '').slice(0, 60)) + '</div></div>').join('')
    : '<div class="item muted">none</div>';
  document.querySelectorAll('#recs .item[data-rec]').forEach(el =>
    el.onclick = () => selectRec(el.dataset.rec));
}

async function loadMemories() {
  if (!projectId) { $('#memories').innerHTML = '<div class="item muted">set project id</div>'; return; }
  const { memories } = await api('/v1/memories?projectId=' + encodeURIComponent(projectId));
  $('#memories').innerHTML = memories.length ? memories.map(m =>
    '<div class="item" data-mem="' + esc(m.memoryId) + '">' +
    '<span class="id">' + esc(m.kind) + '</span>' + badge(m.status) +
    '<div class="muted">' + esc((m.content || '').slice(0, 60)) + '</div></div>').join('')
    : '<div class="item muted">none</div>';
  document.querySelectorAll('#memories .item[data-mem]').forEach(el =>
    el.onclick = () => selectMemory(el.dataset.mem));
}

async function selectRec(recommendationId) {
  const d = $('#detail');
  d.innerHTML = '<p class="muted">loading…</p>';
  try {
    const qs = projectId ? '?projectId=' + encodeURIComponent(projectId) : '';
    const { recommendations } = await api('/v1/recommendations' + qs);
    const r = recommendations.find(x => x.recommendationId === recommendationId);
    if (!r) throw new Error('recommendation not found');
    const ev = (r.evidence || []).map(e =>
      '<tr><td>' + esc(e.kind) + '</td><td>' + esc(e.path || e.name || '') + '</td><td class="muted">' +
      esc(e.detail || short(e.contentHash)) + '</td></tr>').join('');
    d.innerHTML =
      '<div class="card"><dl class="kv">' +
      '<dt>kind</dt><dd>' + badge(r.kind) + ' ' + esc(r.confidence) + '</dd>' +
      '<dt>title</dt><dd>' + esc(r.title) + '</dd>' +
      '<dt>rationale</dt><dd>' + esc(r.rationale) + '</dd>' +
      '<dt>repository</dt><dd>' + esc(r.repositoryId) + '</dd>' +
      '<dt>source revision</dt><dd>' + esc(short(r.sourceRevision)) + '</dd>' +
      '<dt>status</dt><dd>' + badge(r.status) + (r.decidedBy ? ' by ' + esc(r.decidedBy) : '') + '</dd>' +
      '</dl>' +
      (ev ? '<h2>Evidence</h2><table><tr><th>kind</th><th>ref</th><th>detail</th></tr>' + ev + '</table>' : '') +
      (r.status === 'open'
        ? '<div class="row" style="margin-top:14px"><button id="rec-act">Mark acted</button>' +
          '<button id="rec-dismiss" class="danger">Dismiss</button>' +
          '<span class="muted" id="rec-status"></span></div>'
        : '') + '</div>';
    if (r.status === 'open') {
      $('#rec-act').onclick = () => recDecision(r.recommendationId, 'acted');
      $('#rec-dismiss').onclick = () => recDecision(r.recommendationId, 'dismissed');
    }
  } catch (e) {
    d.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }
}

async function recDecision(recommendationId, status) {
  const who = prompt('Decide as (principal):', 'console-user');
  if (!who) return;
  const reason = prompt('Reason (optional):', '');
  try {
    await api('/v1/recommendations/' + encodeURIComponent(recommendationId) + '/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status, decidedBy: who, reason: reason || undefined }),
    });
    await loadRecs();
  } catch (e) {
    alert(e.message);
  }
}

async function selectMemory(memoryId) {
  const d = $('#detail');
  d.innerHTML = '<p class="muted">loading…</p>';
  try {
    const { memories } = await api('/v1/memories?projectId=' + encodeURIComponent(projectId));
    const m = memories.find(x => x.memoryId === memoryId);
    if (!m) throw new Error('memory not found');
    d.innerHTML =
      '<div class="card"><dl class="kv">' +
      '<dt>kind</dt><dd>' + esc(m.kind) + '</dd>' +
      '<dt>status</dt><dd>' + badge(m.status) + '</dd>' +
      '<dt>content</dt><dd>' + esc(m.content) + '</dd>' +
      '<dt>source</dt><dd>' + esc(m.provenance.sourcePath || '—') + ' @ ' + esc(short(m.provenance.sourceRevision)) + '</dd>' +
      '<dt>policy</dt><dd>' + esc(m.revalidation.policy.type) + '</dd>' +
      '<dt>last validated</dt><dd>' + esc(m.revalidation.lastValidatedAt || 'never') + '</dd>' +
      (m.retractionReason ? '<dt>retraction</dt><dd>' + esc(m.retractionReason) + '</dd>' : '') +
      '</dl>' +
      (m.status !== 'retracted'
        ? '<div class="row" style="margin-top:14px">' +
          '<button id="mem-reval">Revalidate</button>' +
          '<button id="mem-retract" class="danger">Retract</button></div>'
        : '') + '</div>';
    const rev = $('#mem-reval');
    if (rev) rev.onclick = async () => {
      const revision = prompt('Validated against revision:', m.provenance.sourceRevision);
      if (!revision) return;
      try {
        await api('/v1/memories/' + encodeURIComponent(m.memoryId) + '/revalidate', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ revision }),
        });
        await loadMemories();
      } catch (e) { alert(e.message); }
    };
    const ret = $('#mem-retract');
    if (ret) ret.onclick = async () => {
      const reason = prompt('Retract reason:', '');
      try {
        await api('/v1/memories/' + encodeURIComponent(m.memoryId) + '/retract', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: reason || undefined }),
        });
        await loadMemories();
      } catch (e) { alert(e.message); }
    };
  } catch (e) {
    d.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }
}

async function showMetrics() {
  const d = $('#detail');
  if (!projectId) { d.innerHTML = '<p class="muted">set project id first</p>'; return; }
  d.innerHTML = '<p class="muted">loading…</p>';
  try {
    const { metrics: m } = await api('/v1/metrics?projectId=' + encodeURIComponent(projectId));
    const fmt = ms => ms == null ? '—' : (ms >= 60000 ? (ms / 60000).toFixed(1) + 'm' : Math.round(ms / 1000) + 's');
    const rows = Object.entries(m.byStatus).map(([s, n]) =>
      '<tr><td>' + badge(s) + '</td><td>' + n + '</td></tr>').join('');
    d.innerHTML =
      '<div class="card"><dl class="kv">' +
      '<dt>tasks</dt><dd>' + m.tasks + ' (' + m.terminalTasks + ' terminal)</dd>' +
      '<dt>verified</dt><dd>' + m.verifiedTasks + '</dd>' +
      '<dt>published</dt><dd>' + m.publishedTasks + '</dd>' +
      '<dt>failed</dt><dd>' + m.failedTasks + '</dd>' +
      '<dt>avg duration</dt><dd>' + fmt(m.avgDurationMs) + '</dd>' +
      '<dt>max duration</dt><dd>' + fmt(m.maxDurationMs) + '</dd>' +
      '<dt>repair cycles</dt><dd>' + m.totalRepairCycles + ' total, max ' + m.maxRepairCycles + '</dd>' +
      '<dt>verification</dt><dd>' + m.verificationPasses + '/' + m.verificationRuns +
        (m.verificationPassRate != null ? ' (' + Math.round(m.verificationPassRate * 100) + '%)' : '') + '</dd>' +
      '</dl>' +
      '<h2>By status</h2><table>' + rows + '</table>' +
      '<p class="muted" style="font-size:12px">' + esc(m.methodology) + '</p></div>';
  } catch (e) {
    d.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }
}

async function showArchitecture() {
  const d = $('#detail');
  if (!projectId) { d.innerHTML = '<p class="muted">set project id first</p>'; return; }
  d.innerHTML = '<p class="muted">loading…</p>';
  try {
    const { graphs } = await api('/v1/architecture?projectId=' + encodeURIComponent(projectId));
    if (!graphs.length) {
      d.innerHTML = '<div class="card"><h2>Architecture explorer</h2>' +
        '<p class="muted">No architecture graphs stored for this project yet — run the scanner with AITK_SCAN_AUTHORIZED=1.</p></div>';
      return;
    }
    d.innerHTML = '<div class="card"><h2>Architecture explorer</h2><table>' +
      '<tr><th>repository</th><th>revision</th><th>nodes</th><th>edges</th><th>updated</th></tr>' +
      graphs.map(g => '<tr><td><button class="secondary" data-graph="' + esc(g.repositoryId) + '">' +
        esc(g.repositoryId) + '</button></td><td class="muted">' + esc(short(g.revision)) + '</td>' +
        '<td>' + g.nodeCount + '</td><td>' + g.edgeCount + '</td>' +
        '<td class="muted">' + esc(g.updatedAt.slice(0, 19)) + '</td></tr>').join('') +
      '</table></div><div id="arch-detail"></div>';
    document.querySelectorAll('[data-graph]').forEach(el =>
      el.onclick = () => showArchitectureGraph(el.dataset.graph));
  } catch (e) {
    d.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }
}

async function showArchitectureGraph(repositoryId) {
  const host = $('#arch-detail') || $('#detail');
  host.innerHTML = '<p class="muted">loading…</p>';
  try {
    const qs = 'projectId=' + encodeURIComponent(projectId) +
      '&repositoryId=' + encodeURIComponent(repositoryId);
    const { graph: stored } = await api('/v1/architecture/graph?' + qs);
    const nodes = stored.graph.nodes || [];
    const edges = stored.graph.edges || [];
    const packages = nodes.filter(n => n.kind === 'package');
    const deps = edges.filter(e => e.kind === 'depends_on' && e.to.startsWith('package:'));
    const counts = {};
    for (const n of nodes) counts[n.kind] = (counts[n.kind] || 0) + 1;
    host.innerHTML =
      '<div class="card"><dl class="kv">' +
      '<dt>repository</dt><dd>' + esc(stored.repositoryId) + '</dd>' +
      '<dt>revision</dt><dd>' + esc(stored.revision) + '</dd>' +
      '<dt>schema</dt><dd>' + esc(stored.graph.schemaVersion) + '</dd>' +
      '<dt>nodes / edges</dt><dd>' + nodes.length + ' / ' + edges.length + '</dd>' +
      '<dt>by kind</dt><dd>' + Object.entries(counts).sort().map(([k, v]) => esc(k) + ': ' + v).join(', ') + '</dd>' +
      '</dl></div>' +
      '<div class="card"><h2>Packages &amp; internal dependencies</h2>' +
      (packages.length ? '<table><tr><th>package</th><th>path</th><th>depends on</th></tr>' +
        packages.map(p => {
          const out = deps.filter(e => e.from === p.id).map(e => e.to.slice('package:'.length));
          return '<tr><td>' + esc(p.label) + '</td><td class="muted">' + esc(p.path || '—') + '</td><td>' +
            (out.length ? esc(out.sort().join(', ')) : '—') + '</td></tr>';
        }).join('') + '</table>' : '<p class="muted">no package nodes</p>') +
      '</div>' +
      '<div class="card"><h2>Change impact</h2>' +
      '<label for="impact-paths">Changed paths (comma separated, repository-relative)</label>' +
      '<div class="row" style="margin-top:6px">' +
      '<input id="impact-paths" size="48" placeholder="src/a.ts, src/b.ts">' +
      '<button id="impact-run">Show impact</button><span class="muted" id="impact-status"></span></div>' +
      '<div id="impact-result" aria-live="polite"></div></div>';
    $('#impact-run').onclick = () => runImpact(stored.repositoryId);
  } catch (e) {
    host.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }
}

async function runImpact(repositoryId) {
  const raw = $('#impact-paths').value.trim();
  if (!raw) { $('#impact-status').textContent = 'enter at least one path'; return; }
  const params = new URLSearchParams();
  params.set('projectId', projectId);
  params.set('repositoryId', repositoryId);
  params.set('paths', raw);
  $('#impact-status').textContent = 'computing…';
  try {
    const { impact } = await api('/v1/architecture/impact?' + params.toString());
    $('#impact-status').textContent = '';
    const rows = impact.byPath.map(p =>
      '<tr><td>' + esc(p.path) + '</td><td>' + (p.exists ? 'found' : 'not in graph') + '</td>' +
      '<td>' + p.directDependents.length + '</td><td>' + p.transitiveDependents.length + '</td>' +
      '<td>' + p.coveringTests.length + '</td></tr>').join('');
    $('#impact-result').innerHTML =
      '<table><tr><th>path</th><th>status</th><th>direct dependents</th><th>transitive dependents</th><th>tests</th></tr>' +
      rows + '</table>' +
      '<div class="paths" style="margin-top:8px">' +
      impact.impactedFiles.map(f => '<span>' + esc(f) + '</span>').join('') + '</div>' +
      '<p class="muted">' + esc(impact.repositoryId) + ' @ ' + esc(short(impact.revision)) + '</p>';
  } catch (e) {
    $('#impact-status').innerHTML = '<span class="err">' + esc(e.message) + '</span>';
  }
}

function showNewTaskForm() {
  const d = $('#detail');
  d.innerHTML =
    '<div class="card"><h2>Submit task</h2>' +
    '<div class="kv">' +
    '<dt>project</dt><dd><input id="f-project" value="' + esc(projectId) + '" size="30"></dd>' +
    '<dt>repository id</dt><dd><input id="f-repo" placeholder="repo_…" size="30"></dd>' +
    '<dt>owner / name</dt><dd><input id="f-owner" placeholder="owner" size="14"> / <input id="f-name" placeholder="repo" size="14"></dd>' +
    '<dt>base sha</dt><dd><input id="f-sha" placeholder="40-hex commit" size="46"></dd>' +
    '<dt>objective</dt><dd><textarea id="f-objective" rows="3" style="width:100%" placeholder="What should the agent do?"></textarea></dd>' +
    '<dt>acceptance</dt><dd><input id="f-accept" placeholder="criterion description" size="46"></dd>' +
    '</div>' +
    '<div class="row" style="margin-top:12px"><button id="f-submit">Submit</button>' +
    '<span class="muted" id="f-status"></span></div></div>';
  $('#f-submit').onclick = async () => {
    const body = {
      schemaVersion: '1.0',
      projectId: $('#f-project').value.trim(),
      repository: {
        repositoryId: $('#f-repo').value.trim(),
        provider: 'github',
        owner: $('#f-owner').value.trim(),
        name: $('#f-name').value.trim(),
        baseSha: $('#f-sha').value.trim(),
      },
      objective: $('#f-objective').value.trim(),
      acceptanceCriteria: [{
        id: 'AC-001',
        description: $('#f-accept').value.trim() || 'Objective is satisfied',
        verification: 'manual',
      }],
    };
    try {
      const res = await api('/v1/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      $('#f-status').innerHTML = '<span style="color:#3fb950">submitted ' +
        esc(res.task?.taskId || '') + '</span>';
      projectId = body.projectId;
      localStorage.setItem('aitk.project', projectId);
      $('#project').value = projectId;
      await loadTasks();
    } catch (e) {
      $('#f-status').innerHTML = '<span class="err">' + esc(e.message) + '</span>';
    }
  };
}

function renderTrace(trace) {
  const rows = [];
  const visit = (span, depth) => {
    const duration = span.durationMs !== undefined ? ' <span class="muted">' + esc(span.durationMs) + 'ms</span>' : '';
    const indent = '&nbsp;'.repeat(depth * 3);
    const usage = span.usage
      ? ' <span class="muted">(' + esc(span.usage.modelCalls) + ' model, ' + esc(span.usage.toolCalls) + ' tool, ' + esc(span.usage.inputTokens + span.usage.outputTokens) + ' tok)</span>'
      : '';
    rows.push(
      '<tr><td>' + indent + '<span class="muted">' + esc(span.kind) + '</span> ' + esc(span.name) + '</td>' +
      '<td>' + badge(span.status) + '</td>' + '<td>' + duration + usage + '</td></tr>'
    );
    for (const child of span.children || []) visit(child, depth + 1);
  };
  visit(trace.root, 0);
  const s = trace.summary || {};
  return '<div class="muted">trace ' + esc(trace.traceId) + ' · ' + esc(s.spanCount || 0) + ' spans' +
    (s.durationMs !== undefined ? ' · ' + esc(s.durationMs) + 'ms' : '') + '</div>' +
    '<table>' + rows.join('') + '</table>';
}

async function selectTask(taskId) {
  selectedTask = taskId;
  document.querySelectorAll('#tasks .item').forEach(el =>
    el.classList.toggle('active', el.dataset.task === taskId));
  const d = $('#detail');
  d.innerHTML = '<p class="muted">loading…</p>';
  try {
    const [{ task, events }, planRes, artRes] = await Promise.all([
      api('/v1/tasks/' + encodeURIComponent(taskId)),
      api('/v1/tasks/' + encodeURIComponent(taskId) + '/plan').catch(() => null),
      api('/v1/tasks/' + encodeURIComponent(taskId) + '/artifacts').catch(() => null),
    ]);
    const steps = planRes?.plan?.steps?.map(s =>
      '<tr><td>' + esc(s.stepId) + '</td><td>' + esc(s.role) + '</td><td>' + esc(s.kind) + '</td></tr>').join('') || '';
    d.innerHTML =
      '<div class="card"><dl class="kv">' +
      '<dt>task</dt><dd>' + esc(task.taskId) + '</dd>' +
      '<dt>status</dt><dd>' + badge(task.status) + '</dd>' +
      '<dt>objective</dt><dd>' + esc(task.objective) + '</dd>' +
      '<dt>repo</dt><dd>' + esc(task.repository.repositoryId) + ' @ ' + esc(short(task.repository.baseSha)) + '</dd>' +
      '</dl></div>' +
      (steps ? '<div class="card"><h2>Plan</h2><table><tr><th>step</th><th>role</th><th>kind</th></tr>' + steps + '</table></div>' : '') +
      '<div class="card"><h2>Events</h2><table>' +
      events.map(e => '<tr><td class="muted">' + esc(e.occurredAt.slice(11, 19)) + '</td><td>' + esc(e.eventType) + '</td></tr>').join('') +
      '</table></div>' +
      '<div class="card"><h2>Task trace</h2><div id="task-trace" class="muted">loading…</div></div>';
    const traceRes = projectId
      ? await api('/v1/tasks/' + encodeURIComponent(taskId) + '/trace?projectId=' + encodeURIComponent(projectId)).catch(() => null)
      : null;
    const traceEl = $('#task-trace');
    if (traceEl) {
      traceEl.innerHTML = traceRes?.trace
        ? renderTrace(traceRes.trace)
        : '<span class="muted">trace unavailable for this project</span>';
    }
  } catch (e) {
    d.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }
}

async function selectRequest(requestId) {
  const d = $('#detail');
  d.innerHTML = '<p class="muted">loading…</p>';
  try {
    const { request, candidate } = await api('/v1/approval-requests/' + encodeURIComponent(requestId));
    const checks = (candidate.checks || []).map(c =>
      '<tr><td>' + esc(c.id) + '</td><td>' + badge(c.status) + '</td><td>' + esc(c.tool) + ' ' + esc(c.toolVersion) + '</td></tr>').join('');
    d.innerHTML =
      '<div class="card"><dl class="kv">' +
      '<dt>action</dt><dd>' + esc(candidate.action) + '</dd>' +
      '<dt>status</dt><dd>' + badge(request.status) + '</dd>' +
      '<dt>repository</dt><dd>' + esc(candidate.repositoryId) + '</dd>' +
      '<dt>base → target</dt><dd>' + esc(short(candidate.baseSha)) + ' → ' + esc(candidate.targetBranch) + '</dd>' +
      '<dt>candidate tree</dt><dd>' + esc(candidate.candidateTreeSha) + '</dd>' +
      '<dt>verification</dt><dd>' + badge(candidate.verificationStatus || 'unknown') + ' ' + esc(candidate.verifiedAt || '') + '</dd>' +
      '</dl>' +
      '<h2>Changed paths</h2><div class="paths">' +
      (candidate.changedPaths || []).map(p => '<span>' + esc(p) + '</span>').join('') + '</div>' +
      (checks ? '<h2>Checks</h2><table><tr><th>check</th><th>status</th><th>tool</th></tr>' + checks + '</table>' : '') +
      '<div class="row" style="margin-top:14px">' +
      '<button id="approve">Approve</button>' +
      '<button id="reject" class="danger">Reject</button>' +
      '<span class="muted" id="decide-status"></span></div></div>';
    $('#approve').onclick = () => decide(requestId, 'approved');
    $('#reject').onclick = () => decide(requestId, 'rejected');
  } catch (e) {
    d.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }
}

async function decide(requestId, decision) {
  const who = prompt('Decide as (principal):', 'console-user');
  if (!who) return;
  const reason = decision === 'rejected' ? prompt('Reason:', '') : undefined;
  try {
    await api('/v1/approval-requests/' + encodeURIComponent(requestId) + '/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision, decidedBy: who, reason: reason || undefined }),
    });
    $('#decide-status').textContent = decision + ' — reload pending list';
    await loadApprovals();
  } catch (e) {
    $('#decide-status').innerHTML = '<span class="err">' + esc(e.message) + '</span>';
  }
}

function csv(value) {
  return String(value || '').split(',').map(v => v.trim()).filter(Boolean);
}
function numOrUndef(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return undefined;
  return Number(trimmed);
}
function usd(micros) {
  return '$' + (Number(micros || 0) / 1000000).toFixed(4);
}

async function showPolicy() {
  const d = $('#detail');
  if (!projectId) { d.innerHTML = '<p class="muted">Enter a project id first.</p>'; return; }
  try {
    const data = await api('/v1/policies?projectId=' + encodeURIComponent(projectId));
    const p = data.policy || {};
    const q = p.quota || {};
    const approval = p.requirePublicationApproval === true ? 'true' : (p.requirePublicationApproval === false ? 'false' : '');
    d.innerHTML = '<div class="card"><h2>Project policies</h2>' +
      '<p class="muted">Guardrails enforced on task submission and publication for ' + esc(projectId) + '.</p>' +
      '<div class="kv">' +
      '<dt>allowed providers</dt><dd><input id="pol-providers" size="44" placeholder="openai,anthropic (empty = no restriction)" value="' + esc((p.allowedProviders || []).join(', ')) + '"></dd>' +
      '<dt>allowed network</dt><dd><input id="pol-network" size="44" placeholder="deny_by_default,allowlist" value="' + esc((p.allowedNetworkPolicies || []).join(', ')) + '"></dd>' +
      '<dt>required capabilities</dt><dd><input id="pol-caps" size="44" placeholder="os:linux,sandbox:container" value="' + esc((p.requiredWorkerCapabilities || []).join(', ')) + '"></dd>' +
      '<dt>publication approval</dt><dd><select id="pol-approval"><option value=""' + (approval === '' ? ' selected' : '') + '>inherit task policy</option><option value="true"' + (approval === 'true' ? ' selected' : '') + '>always require</option><option value="false"' + (approval === 'false' ? ' selected' : '') + '>not required</option></select></dd>' +
      '<dt>max task cost (micros)</dt><dd><input id="pol-cost" size="18" value="' + esc(p.maxTaskCostMicros ?? '') + '"></dd>' +
      '<dt>max deadline (seconds)</dt><dd><input id="pol-deadline" size="18" value="' + esc(p.maxTaskDeadlineSeconds ?? '') + '"></dd>' +
      '<dt>max concurrent tasks</dt><dd><input id="pol-concurrent" size="18" value="' + esc(p.maxConcurrentTasks ?? '') + '"></dd>' +
      '<dt>quota window</dt><dd><select id="pol-qwindow"><option value=""' + (!q.window ? ' selected' : '') + '>month (default)</option><option value="day"' + (q.window === 'day' ? ' selected' : '') + '>day (rolling 24h)</option><option value="month"' + (q.window === 'month' ? ' selected' : '') + '>month (rolling 30d)</option><option value="total"' + (q.window === 'total' ? ' selected' : '') + '>total</option></select></dd>' +
      '<dt>quota max tasks</dt><dd><input id="pol-qtasks" size="18" value="' + esc(q.maxTasks ?? '') + '"></dd>' +
      '<dt>quota max compute min</dt><dd><input id="pol-qcompute" size="18" value="' + esc(q.maxComputeMinutes ?? '') + '"></dd>' +
      '<dt>quota max tokens</dt><dd><input id="pol-qtokens" size="18" value="' + esc(q.maxTokens ?? '') + '"></dd>' +
      '<dt>quota max spend (micros)</dt><dd><input id="pol-qspend" size="18" value="' + esc(q.maxModelSpendMicros ?? '') + '"></dd>' +
      '<dt>updated by</dt><dd><input id="pol-by" size="24" placeholder="principal" value="' + esc(p.updatedBy || '') + '"></dd>' +
      '</div><div class="row" style="margin-top:12px"><button id="pol-save">Save policy</button>' +
      '<button id="pol-clear" class="secondary">Clear policy</button>' +
      '<span class="muted" id="pol-status"></span></div></div>';
    $('#pol-save').onclick = async () => {
      const body = {};
      const providers = csv($('#pol-providers').value);
      const network = csv($('#pol-network').value);
      const caps = csv($('#pol-caps').value);
      if (providers.length) body.allowedProviders = providers;
      if (network.length) body.allowedNetworkPolicies = network;
      if (caps.length) body.requiredWorkerCapabilities = caps;
      const approvalValue = $('#pol-approval').value;
      if (approvalValue === 'true') body.requirePublicationApproval = true;
      if (approvalValue === 'false') body.requirePublicationApproval = false;
      const cost = numOrUndef($('#pol-cost').value);
      const deadline = numOrUndef($('#pol-deadline').value);
      const concurrent = numOrUndef($('#pol-concurrent').value);
      if (cost !== undefined) body.maxTaskCostMicros = cost;
      if (deadline !== undefined) body.maxTaskDeadlineSeconds = deadline;
      if (concurrent !== undefined) body.maxConcurrentTasks = concurrent;
      const quota = {};
      const qwindow = $('#pol-qwindow').value;
      if (qwindow) quota.window = qwindow;
      const qtasks = numOrUndef($('#pol-qtasks').value);
      const qcompute = numOrUndef($('#pol-qcompute').value);
      const qtokens = numOrUndef($('#pol-qtokens').value);
      const qspend = numOrUndef($('#pol-qspend').value);
      if (qtasks !== undefined) quota.maxTasks = qtasks;
      if (qcompute !== undefined) quota.maxComputeMinutes = qcompute;
      if (qtokens !== undefined) quota.maxTokens = qtokens;
      if (qspend !== undefined) quota.maxModelSpendMicros = qspend;
      if (Object.keys(quota).length) body.quota = quota;
      const by = $('#pol-by').value.trim();
      if (by) body.updatedBy = by;
      try {
        await api('/v1/policies?projectId=' + encodeURIComponent(projectId), {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        await showPolicy();
        $('#pol-status').textContent = 'saved';
      } catch (e) {
        $('#pol-status').innerHTML = '<span class="err">' + esc(e.message) + '</span>';
      }
    };
    $('#pol-clear').onclick = async () => {
      try {
        await api('/v1/policies?projectId=' + encodeURIComponent(projectId), { method: 'DELETE' });
        await showPolicy();
      } catch (e) {
        $('#pol-status').innerHTML = '<span class="err">' + esc(e.message) + '</span>';
      }
    };
  } catch (e) {
    d.innerHTML = '<div class="card"><span class="err">' + esc(e.message) + '</span></div>';
  }
}

async function showUsage() {
  const d = $('#detail');
  if (!projectId) { d.innerHTML = '<p class="muted">Enter a project id first.</p>'; return; }
  try {
    const data = await api('/v1/usage?projectId=' + encodeURIComponent(projectId));
    const u = data.usage;
    const models = Object.entries(u.models.byModel || {}).map(([name, m]) =>
      '<tr><td>' + esc(name) + '</td><td>' + m.agentRuns + '</td><td>' + m.modelCalls + '</td><td>' + m.toolCalls +
      '</td><td>' + m.inputTokens + '</td><td>' + m.outputTokens + '</td><td>' + usd(m.costMicros) + '</td></tr>').join('');
    const tasks = (u.perTask || []).map(t =>
      '<tr><td>' + esc(short(t.taskId)) + '</td><td>' + badge(t.status) + '</td><td>' + (t.durationMs === undefined ? '—' : Math.round(t.durationMs / 1000) + 's') +
      '</td><td>' + t.agentRuns + '</td><td>' + (t.inputTokens + t.outputTokens) + '</td><td>' + usd(t.costMicros) +
      '</td><td>' + t.artifacts + '</td></tr>').join('');
    const quota = u.quota ? '<div class="card"><h2>Quota (' + esc(u.quota.window) + ')</h2>' +
      '<div class="kv"><dt>tasks</dt><dd>' + u.quota.used.tasks + ' / ' + (u.quota.limits.maxTasks ?? '∞') + '</dd>' +
      '<dt>compute minutes</dt><dd>' + u.quota.used.computeMinutes + ' / ' + (u.quota.limits.maxComputeMinutes ?? '∞') + '</dd>' +
      '<dt>tokens</dt><dd>' + u.quota.used.totalTokens + ' / ' + (u.quota.limits.maxTokens ?? '∞') + '</dd>' +
      '<dt>model spend</dt><dd>' + usd(u.quota.used.modelSpendMicros) + ' / ' + (u.quota.limits.maxModelSpendMicros === undefined ? '∞' : usd(u.quota.limits.maxModelSpendMicros)) + '</dd>' +
      '<dt>status</dt><dd>' + (u.quota.exceeded.length ? '<span class="err">exhausted: ' + esc(u.quota.exceeded.join(', ')) + '</span>' : 'ok') + '</dd></div></div>' : '';
    d.innerHTML = '<div class="card"><h2>Usage report</h2>' +
      '<div class="kv">' +
      '<dt>window</dt><dd>' + esc(u.window.since || 'all time') + ' → ' + esc(u.window.until) + '</dd>' +
      '<dt>tasks</dt><dd>' + u.tasks.total + ' total · ' + u.tasks.active + ' active · ' + u.tasks.terminal + ' terminal</dd>' +
      '<dt>compute</dt><dd>' + u.compute.totalMinutes + ' min (terminal ' + u.compute.terminalMs + 'ms, active ' + u.compute.activeMs + 'ms)</dd>' +
      '<dt>agent runs</dt><dd>' + u.models.agentRuns + ' (' + u.models.runsWithUsage + ' with usage evidence)</dd>' +
      '<dt>model / tool calls</dt><dd>' + u.models.modelCalls + ' / ' + u.models.toolCalls + '</dd>' +
      '<dt>tokens</dt><dd>' + u.models.inputTokens + ' in · ' + u.models.outputTokens + ' out</dd>' +
      '<dt>model spend</dt><dd>' + usd(u.models.costMicros) + '</dd>' +
      '<dt>verification</dt><dd>' + u.verification.runs + ' runs · ' + u.verification.passes + ' passes · ' + u.verification.checks.total + ' checks</dd>' +
      '<dt>publication</dt><dd>' + u.publication.draftPrsCreated + ' draft PRs · ' + u.publication.rejected + ' rejected</dd>' +
      '<dt>artifacts</dt><dd>' + u.artifacts.count + ' · ' + u.artifacts.inlineBytes + ' bytes inline</dd>' +
      '</div><p class="muted">' + esc(u.methodology) + '</p></div>' +
      quota +
      '<div class="card"><h2>By model</h2><table><tr><th>model</th><th>runs</th><th>model calls</th><th>tool calls</th><th>in</th><th>out</th><th>cost</th></tr>' + (models || '<tr><td colspan="7" class="muted">No agent runs yet.</td></tr>') + '</table></div>' +
      '<div class="card"><h2>Per task</h2><table><tr><th>task</th><th>status</th><th>time</th><th>runs</th><th>tokens</th><th>cost</th><th>artifacts</th></tr>' + (tasks || '<tr><td colspan="7" class="muted">No tasks in window.</td></tr>') + '</table></div>';
  } catch (e) {
    d.innerHTML = '<div class="card"><span class="err">' + esc(e.message) + '</span></div>';
  }
}

async function refresh() {
  $('#status').textContent = '';
  try {
    await Promise.all([loadTasks(), loadApprovals(), loadAudit(), loadRecs(), loadMemories()]);
    if (selectedTask) await selectTask(selectedTask);
  } catch (e) {
    $('#status').innerHTML = '<span class="err">' + esc(e.message) + '</span>';
  }
}

$('#load').onclick = () => {
  projectId = $('#project').value.trim();
  localStorage.setItem('aitk.project', projectId);
  refresh();
};
$('#project').value = projectId;
$('#metrics-link').onclick = showMetrics;
$('#architecture-link').onclick = showArchitecture;
$('#policy-link').onclick = showPolicy;
$('#usage-link').onclick = showUsage;
$('#new-task-link').onclick = showNewTaskForm;
refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>`;
