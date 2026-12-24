import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { ControlPlane } from '@ai-toolkit/control-plane';
import {
  ApprovalRequestNotFoundError,
  ApprovalRequestStateError,
  ApprovalRequiredError,
  ApprovalStateError,
  ArchitectureGraphValidationError,
  IndependentReviewError,
  PlanCreationConflictError,
  ProjectPolicyValidationError,
  ProjectPolicyViolationError,
  PublicationStateError,
  PublicationUnavailableError,
  TaskNotFoundError,
  VerifiedCandidateNotFoundError,
  workerPoolOf,
} from '@ai-toolkit/control-plane';
import {
  ConcurrencyConflictError,
  InvalidTransitionError,
  ValidationError,
} from '@ai-toolkit/platform-domain';
import type { ApprovalGrantInput } from '@ai-toolkit/control-plane';
import type {
  ApprovalRequestDecision,
  ApprovalRequestStatus,
} from '@ai-toolkit/platform-contracts';
import {
  isTerminalTaskStatus,
  type EventEnvelope,
  type SubmitTaskRequest,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import type { ApprovalRequest } from '@ai-toolkit/platform-contracts';

export interface ApiServerOptions {
  controlPlane: ControlPlane;
  /** When set, /v1/* requests must carry `Authorization: Bearer <token>`. */
  token?: string;
  maxBodyBytes?: number;
}

const MAX_BODY_BYTES = 1024 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  send(res, status, { error: { code, message } });
}

function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function isAuthorized(
  req: IncomingMessage,
  token: string | undefined,
): boolean {
  if (!token) return true;
  const header = req.headers.authorization;
  return header === `Bearer ${token}`;
}

const SSE_POLL_MS = 500;
const SSE_HEARTBEAT_MS = 15_000;

/**
 * Candidate summary bound to an approval request — everything an approval UI
 * must display before a human authorizes publication: the exact action, the
 * verified candidate identity, changed paths, and per-check outcomes.
 */
interface ApprovalCandidateSummary {
  action: string;
  manifestId?: string;
  repositoryId?: string;
  baseSha?: string;
  targetBranch?: string;
  candidateTreeSha?: string;
  verificationStatus?: string;
  verifiedAt?: string;
  changedPaths?: string[];
  checks?: Array<{
    id: string;
    status: string;
    tool: string;
    toolVersion: string;
    exitCode?: number;
  }>;
}

async function approvalCandidateSummary(
  controlPlane: ControlPlane,
  request: ApprovalRequest,
): Promise<ApprovalCandidateSummary> {
  const summary: ApprovalCandidateSummary = {
    action: request.action,
    manifestId: request.manifestId,
    repositoryId: request.repositoryId,
    baseSha: request.baseSha,
    targetBranch: request.targetBranch,
    candidateTreeSha: request.candidateTreeSha,
  };
  try {
    const artifacts = await controlPlane.listArtifacts(request.taskId);
    const artifact = artifacts.find(a => {
      if (a.kind !== 'verification-manifest' || !a.content) return false;
      if (request.manifestId && a.metadata?.manifestId === request.manifestId) {
        return true;
      }
      try {
        const m = JSON.parse(a.content) as VerificationManifest;
        return (
          request.manifestId === undefined ||
          m.manifestId === request.manifestId
        );
      } catch {
        return false;
      }
    });
    if (!artifact?.content) return summary;
    const manifest = JSON.parse(artifact.content) as VerificationManifest;
    summary.manifestId = manifest.manifestId ?? summary.manifestId;
    summary.repositoryId =
      manifest.repository?.repositoryId ?? summary.repositoryId;
    summary.baseSha = manifest.repository?.baseSha ?? summary.baseSha;
    summary.targetBranch =
      manifest.publication?.targetBranch ?? summary.targetBranch;
    summary.candidateTreeSha =
      manifest.repository?.candidateTreeSha ?? summary.candidateTreeSha;
    summary.verificationStatus = manifest.verification?.status;
    summary.verifiedAt = manifest.verification?.verifiedAt;
    summary.changedPaths = manifest.candidate?.changedPaths;
    summary.checks = manifest.checks?.map(c => ({
      id: c.id,
      status: c.status,
      tool: c.tool,
      toolVersion: c.toolVersion,
      exitCode: c.exitCode,
    }));
  } catch {
    // Artifact store unavailable — return the request snapshot alone.
  }
  return summary;
}

/**
 * Server-Sent Events stream of a task's domain events (blueprint `09` §1).
 * Replays stored events, then polls the task store for appends until the task
 * reaches a terminal status or the client disconnects.
 */
async function streamTaskEvents(
  req: IncomingMessage,
  res: ServerResponse,
  controlPlane: ControlPlane,
  taskId: string,
): Promise<void> {
  const stored = await controlPlane.getTask(taskId);
  if (!stored) throw new TaskNotFoundError(taskId);

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  let closed = false;
  let cursor = 0;
  const write = (chunk: string) => {
    if (!closed) res.write(chunk);
  };
  const sendEvent = (event: EventEnvelope) =>
    write(`event: ${event.eventType}\ndata: ${JSON.stringify(event)}\n\n`);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(poll);
    clearInterval(beat);
    res.end();
  };

  for (const event of stored.events) sendEvent(event);
  cursor = stored.events.length;

  const poll = setInterval(() => {
    void (async () => {
      try {
        const current = await controlPlane.getTask(taskId);
        if (!current) {
          write('event: error\ndata: {"message":"task not found"}\n\n');
          cleanup();
          return;
        }
        for (; cursor < current.events.length; cursor++) {
          sendEvent(current.events[cursor]);
        }
        if (isTerminalTaskStatus(current.task.status)) {
          write('event: end\ndata: {}\n\n');
          cleanup();
        }
      } catch {
        // Transient store error — keep streaming; next poll retries.
      }
    })();
  }, SSE_POLL_MS);
  const beat = setInterval(() => write(': ping\n\n'), SSE_HEARTBEAT_MS);
  beat.unref?.();

  req.on('close', cleanup);
}

export function createApiServer(options: ApiServerOptions): Server {
  const { controlPlane } = options;
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES;

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      if (path === '/healthz') {
        return send(res, 200, { ok: true });
      }

      if (!path.startsWith('/v1/')) {
        return sendError(res, 404, 'not_found', 'unknown route');
      }
      if (!isAuthorized(req, options.token)) {
        return sendError(
          res,
          401,
          'unauthorized',
          'missing or invalid bearer token',
        );
      }

      // POST /v1/tasks
      if (req.method === 'POST' && path === '/v1/tasks') {
        const body = (await readBody(req, maxBody)) as SubmitTaskRequest;
        const stored = await controlPlane.submitTask(body);
        return send(res, 201, { task: stored.task });
      }

      // GET /v1/tasks?projectId=...
      if (req.method === 'GET' && path === '/v1/tasks') {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId query parameter is required',
          );
        }
        const tasks = await controlPlane.listTasks(projectId);
        return send(res, 200, { tasks: tasks.map(t => t.task) });
      }

      // GET /v1/audit?projectId=...&limit=...
      // Tenant-scoped audit/trace feed: every domain event across the
      // project's tasks, oldest first (blueprint `09` audit access).
      if (req.method === 'GET' && path === '/v1/audit') {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId query parameter is required',
          );
        }
        const limitParam = Number(url.searchParams.get('limit') ?? '200');
        const limit = Number.isFinite(limitParam)
          ? Math.min(Math.max(Math.trunc(limitParam), 1), 1000)
          : 200;
        const tasks = await controlPlane.listTasks(projectId);
        const events = tasks
          .flatMap(t => t.events)
          .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
          .slice(0, limit);
        return send(res, 200, { events });
      }

      // GET /v1/workers — admin worker inventory (blueprint `09` §1): worker
      // identities, advertised capabilities, derived health and pool id.
      if (req.method === 'GET' && path === '/v1/workers') {
        const workers = await controlPlane.listWorkers();
        const pools = await controlPlane.listWorkerPools();
        return send(res, 200, {
          workers: workers.map(worker => ({
            ...worker,
            pool: workerPoolOf(worker).pool,
          })),
          pools,
        });
      }

      // GET /v1/worker-pools — Phase 5 pool inventory (platform/GPU groups).
      if (req.method === 'GET' && path === '/v1/worker-pools') {
        const pools = await controlPlane.listWorkerPools();
        return send(res, 200, { pools });
      }

      // --- Phase 6: project policies and usage reporting ----------------

      // GET/PUT/DELETE /v1/policies?projectId=...
      if (path === '/v1/policies') {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId query parameter is required',
          );
        }
        if (req.method === 'GET') {
          const policy = await controlPlane.getProjectPolicy(projectId);
          return send(res, 200, { policy: policy ?? null });
        }
        if (req.method === 'PUT') {
          const body = (await readBody(req, maxBody)) as
            | Record<string, unknown>
            | undefined;
          if (
            body &&
            typeof body === 'object' &&
            typeof body.projectId === 'string' &&
            body.projectId !== projectId
          ) {
            return sendError(
              res,
              400,
              'bad_request',
              'body projectId does not match query parameter',
            );
          }
          const policy = await controlPlane.putProjectPolicy(projectId, body);
          return send(res, 200, { policy });
        }
        if (req.method === 'DELETE') {
          const deleted = await controlPlane.deleteProjectPolicy(projectId);
          return send(res, 200, { deleted });
        }
        return sendError(res, 404, 'not_found', 'unknown route');
      }

      // GET /v1/usage?projectId=&since=&until= — Phase 6 usage report
      // (compute, model tokens/cost, verification, artifacts + quotas).
      if (req.method === 'GET' && path === '/v1/usage') {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId query parameter is required',
          );
        }
        const since = url.searchParams.get('since') ?? undefined;
        const until = url.searchParams.get('until') ?? undefined;
        if (since && Number.isNaN(Date.parse(since))) {
          return sendError(
            res,
            400,
            'bad_request',
            'since must be an ISO timestamp',
          );
        }
        if (until && Number.isNaN(Date.parse(until))) {
          return sendError(
            res,
            400,
            'bad_request',
            'until must be an ISO timestamp',
          );
        }
        const usage = await controlPlane.getProjectUsage(projectId, {
          since,
          until,
        });
        return send(res, 200, { usage });
      }

      // GET /v1/metrics?projectId=... — Phase 7 productivity metrics over
      // the project's domain-event log (methodology documented in payload).
      if (req.method === 'GET' && path === '/v1/metrics') {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId query parameter is required',
          );
        }
        const metrics = await controlPlane.getProjectMetrics(projectId);
        return send(res, 200, { metrics });
      }

      // --- Phase 7: engineering intelligence -------------------------

      // GET /v1/recommendations?repositoryId=&projectId=&status=&kind=
      if (req.method === 'GET' && path === '/v1/recommendations') {
        const recommendations = await controlPlane.listRecommendations({
          repositoryId: url.searchParams.get('repositoryId') ?? undefined,
          projectId: url.searchParams.get('projectId') ?? undefined,
          status:
            (url.searchParams.get('status') as
              | 'open'
              | 'dismissed'
              | 'acted'
              | null) ?? undefined,
          kind:
            (url.searchParams.get('kind') as
              | 'missing-test-coverage'
              | 'oversized-file'
              | 'unresolved-internal-import'
              | 'unused-dependency'
              | 'security-advisory'
              | 'architecture-drift'
              | 'test-quality'
              | null) ?? undefined,
        });
        return send(res, 200, { recommendations });
      }

      // POST /v1/recommendations — bulk upsert of derived recommendations
      // (scan pipelines push `deriveRecommendations` output here).
      if (req.method === 'POST' && path === '/v1/recommendations') {
        const body = (await readBody(req, maxBody)) as {
          recommendations?: unknown[];
        };
        if (!Array.isArray(body?.recommendations)) {
          return sendError(
            res,
            400,
            'bad_request',
            'body must be { recommendations: [...] }',
          );
        }
        const recommendations = await controlPlane.upsertRecommendations(
          body.recommendations as Parameters<
            ControlPlane['upsertRecommendations']
          >[0],
        );
        return send(res, 201, { recommendations });
      }

      const recMatch = path.match(/^\/v1\/recommendations\/([^/]+)\/decision$/);
      if (req.method === 'POST' && recMatch) {
        const recommendationId = decodeURIComponent(recMatch[1]);
        const body = (await readBody(req, maxBody)) as {
          status?: 'dismissed' | 'acted';
          decidedBy?: string;
          reason?: string;
        };
        if (
          (body?.status !== 'dismissed' && body?.status !== 'acted') ||
          !body.decidedBy
        ) {
          return sendError(
            res,
            400,
            'bad_request',
            'decision requires status "dismissed"|"acted" and decidedBy',
          );
        }
        const recommendation = await controlPlane.decideRecommendation(
          recommendationId,
          {
            status: body.status,
            decidedBy: body.decidedBy,
            reason: body.reason,
          },
        );
        if (!recommendation) {
          return sendError(res, 404, 'not_found', 'recommendation not found');
        }
        return send(res, 200, { recommendation });
      }

      // GET /v1/memories?projectId=&status=
      if (req.method === 'GET' && path === '/v1/memories') {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId query parameter is required',
          );
        }
        const memories = await controlPlane.listMemories(projectId, {
          status:
            (url.searchParams.get('status') as
              | 'active'
              | 'stale'
              | 'retracted'
              | null) ?? undefined,
        });
        return send(res, 200, { memories });
      }

      // POST /v1/memories — explicit memory write (never autonomous).
      if (req.method === 'POST' && path === '/v1/memories') {
        const body = (await readBody(req, maxBody)) as Parameters<
          ControlPlane['addMemory']
        >[0];
        if (!body?.projectId || !body.content || !body.provenance) {
          return sendError(
            res,
            400,
            'bad_request',
            'memory requires projectId, content and provenance',
          );
        }
        const memory = await controlPlane.addMemory(body);
        return send(res, 201, { memory });
      }

      const memMatch = path.match(
        /^\/v1\/memories\/([^/]+)\/(revalidate|retract)$/,
      );
      if (req.method === 'POST' && memMatch) {
        const memoryId = decodeURIComponent(memMatch[1]);
        const action = memMatch[2];
        const body = ((await readBody(req, maxBody)) ?? {}) as {
          revision?: string;
          reason?: string;
        };
        const memory =
          action === 'revalidate'
            ? body.revision
              ? await controlPlane.revalidateMemory(memoryId, body.revision)
              : undefined
            : await controlPlane.retractMemory(memoryId, body.reason);
        if (action === 'revalidate' && !body.revision) {
          return sendError(
            res,
            400,
            'bad_request',
            'revalidate requires { revision }',
          );
        }
        if (!memory) {
          return sendError(res, 404, 'not_found', 'memory not found');
        }
        return send(res, 200, { memory });
      }

      // --- Phase 6: architecture explorer (blueprint 04 §9) -----------

      // GET /v1/architecture?projectId=... — stored graph summaries.
      if (req.method === 'GET' && path === '/v1/architecture') {
        const projectId = url.searchParams.get('projectId');
        if (!projectId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId query parameter is required',
          );
        }
        const graphs = await controlPlane.listArchitectureGraphs(projectId);
        return send(res, 200, { graphs });
      }

      // GET /v1/architecture/graph?projectId=&repositoryId= — latest
      // revision-pinned graph for one repository.
      if (req.method === 'GET' && path === '/v1/architecture/graph') {
        const projectId = url.searchParams.get('projectId');
        const repositoryId = url.searchParams.get('repositoryId');
        if (!projectId || !repositoryId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId and repositoryId query parameters are required',
          );
        }
        const graph = await controlPlane.getArchitectureGraph({
          projectId,
          repositoryId,
        });
        if (!graph) {
          return sendError(
            res,
            404,
            'not_found',
            'architecture graph not found',
          );
        }
        return send(res, 200, { graph });
      }

      // GET /v1/architecture/impact?projectId=&repositoryId=&paths=a,b
      // (repeated `path=` params are also accepted) — change-impact view
      // over static import edges plus covering tests.
      if (req.method === 'GET' && path === '/v1/architecture/impact') {
        const projectId = url.searchParams.get('projectId');
        const repositoryId = url.searchParams.get('repositoryId');
        if (!projectId || !repositoryId) {
          return sendError(
            res,
            400,
            'bad_request',
            'projectId and repositoryId query parameters are required',
          );
        }
        const rawPaths = [
          ...url.searchParams.getAll('path'),
          ...(url.searchParams.get('paths')?.split(',') ?? []),
        ]
          .map(p => p.trim())
          .filter(Boolean);
        if (rawPaths.length === 0) {
          return sendError(
            res,
            400,
            'bad_request',
            'paths query parameter is required',
          );
        }
        const impact = await controlPlane.computeArchitectureImpact({
          projectId,
          repositoryId,
          paths: rawPaths,
        });
        if (!impact) {
          return sendError(
            res,
            404,
            'not_found',
            'architecture graph not found',
          );
        }
        return send(res, 200, { impact });
      }

      // GET /v1/approval-requests?status=pending&taskId=...
      // GET /v1/approval-requests/:id — request + bound candidate summary
      // POST /v1/approval-requests/:id/decision
      const requestMatch = path.match(
        /^\/v1\/approval-requests(?:\/([^/]+)(\/decision)?)?$/,
      );
      if (requestMatch) {
        const requestId = requestMatch[1]
          ? decodeURIComponent(requestMatch[1])
          : undefined;
        const isDecision = Boolean(requestMatch[2]);

        if (req.method === 'GET' && requestId && !isDecision) {
          const request = await controlPlane.getApprovalRequest(requestId);
          if (!request) throw new ApprovalRequestNotFoundError(requestId);
          const candidate = await approvalCandidateSummary(
            controlPlane,
            request,
          );
          return send(res, 200, { request, candidate });
        }

        if (req.method === 'GET' && !requestId) {
          const status = url.searchParams.get('status');
          const taskId = url.searchParams.get('taskId') ?? undefined;
          const requests = await controlPlane.listApprovalRequests({
            taskId,
            status: (status as ApprovalRequestStatus | null) ?? undefined,
          });
          return send(res, 200, { requests });
        }

        if (req.method === 'POST' && requestId && isDecision) {
          const body = (await readBody(
            req,
            maxBody,
          )) as ApprovalRequestDecision;
          const request = await controlPlane.decideApprovalRequest(
            requestId,
            body,
          );
          return send(res, 200, { request });
        }

        return sendError(res, 404, 'not_found', 'unknown route');
      }

      const taskMatch = path.match(
        /^\/v1\/tasks\/([^/]+)(\/(events\/stream|events|cancel|plan|artifacts|approvals|approval-requests|publish|trace))?$/,
      );
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const sub = taskMatch[3];

        if (req.method === 'GET' && !sub) {
          const stored = await controlPlane.getTask(taskId);
          if (!stored) throw new TaskNotFoundError(taskId);
          return send(res, 200, { task: stored.task, events: stored.events });
        }

        if (req.method === 'GET' && sub === 'events') {
          const stored = await controlPlane.getTask(taskId);
          if (!stored) throw new TaskNotFoundError(taskId);
          return send(res, 200, { events: stored.events });
        }

        if (req.method === 'GET' && sub === 'events/stream') {
          await streamTaskEvents(req, res, controlPlane, taskId);
          return;
        }

        if (req.method === 'POST' && sub === 'cancel') {
          const stored = await controlPlane.cancelTask(taskId);
          return send(res, 200, { task: stored.task });
        }

        if (req.method === 'POST' && sub === 'plan') {
          const plan = await controlPlane.createPlan(taskId);
          return send(res, 201, { plan });
        }

        if (req.method === 'GET' && sub === 'plan') {
          const plan = await controlPlane.getPlan(taskId);
          if (!plan) {
            return sendError(res, 404, 'not_found', 'plan not found');
          }
          return send(res, 200, { plan });
        }

        if (req.method === 'GET' && sub === 'trace') {
          // Tenant-scoped canonical task trace. A task from another project
          // is indistinguishable from a missing task (404).
          const projectId = url.searchParams.get('projectId');
          if (!projectId) {
            return sendError(
              res,
              400,
              'bad_request',
              'projectId query parameter is required',
            );
          }
          const trace = await controlPlane.getTaskTrace(projectId, taskId);
          if (!trace) throw new TaskNotFoundError(taskId);
          return send(res, 200, { trace });
        }

        if (req.method === 'GET' && sub === 'artifacts') {
          // GET /v1/tasks/:id/artifacts/:artifactId
          const artifactMatch = path.match(
            /^\/v1\/tasks\/[^/]+\/artifacts\/([^/]+)$/,
          );
          if (artifactMatch) {
            const artifactId = decodeURIComponent(artifactMatch[1]);
            const artifact = await controlPlane.getArtifact(taskId, artifactId);
            if (!artifact) {
              return sendError(res, 404, 'not_found', 'artifact not found');
            }
            return send(res, 200, { artifact });
          }
          const artifacts = await controlPlane.listArtifacts(taskId);
          return send(res, 200, { artifacts });
        }

        if (req.method === 'POST' && sub === 'approvals') {
          const body = (await readBody(req, maxBody)) as ApprovalGrantInput;
          const approval = await controlPlane.grantApproval(taskId, body);
          return send(res, 201, { approval });
        }

        if (req.method === 'GET' && sub === 'approval-requests') {
          const requests = await controlPlane.listApprovalRequests({ taskId });
          return send(res, 200, { requests });
        }

        if (req.method === 'POST' && sub === 'approval-requests') {
          const body = ((await readBody(req, maxBody)) ?? {}) as {
            requestedBy?: string;
            expiresAt?: string;
          };
          const request = await controlPlane.requestApproval(taskId, body);
          return send(res, 201, { request });
        }

        if (req.method === 'POST' && sub === 'publish') {
          const body = ((await readBody(req, maxBody)) ?? {}) as {
            approvalId?: string;
          };
          const result = await controlPlane.publish(taskId, {
            approvalId: body.approvalId,
          });
          if (!result.ok) {
            return sendError(
              res,
              409,
              'publication_rejected',
              result.detail
                ? `${result.reason}: ${result.detail}`
                : result.reason,
            );
          }
          return send(res, 200, {
            pr: result.pr,
            auditEventId: result.auditEventId,
          });
        }
      }

      return sendError(res, 404, 'not_found', 'unknown route');
    } catch (error) {
      if (error instanceof TaskNotFoundError) {
        return sendError(res, 404, 'not_found', error.message);
      }
      if (error instanceof ApprovalRequestNotFoundError) {
        return sendError(res, 404, 'not_found', error.message);
      }
      if (error instanceof PlanCreationConflictError) {
        return sendError(res, 409, 'conflict', error.message);
      }
      if (error instanceof PublicationUnavailableError) {
        return sendError(res, 503, 'publication_unavailable', error.message);
      }
      if (
        error instanceof PublicationStateError ||
        error instanceof ApprovalStateError ||
        error instanceof ApprovalRequestStateError ||
        error instanceof ApprovalRequiredError ||
        error instanceof IndependentReviewError ||
        error instanceof VerifiedCandidateNotFoundError
      ) {
        return sendError(res, 409, 'conflict', error.message);
      }
      if (error instanceof ValidationError) {
        return sendError(res, 400, 'validation_error', error.message);
      }
      if (error instanceof ArchitectureGraphValidationError) {
        return sendError(res, 400, 'validation_error', error.message);
      }
      if (error instanceof ProjectPolicyValidationError) {
        return sendError(res, 400, 'validation_error', error.message);
      }
      if (error instanceof ProjectPolicyViolationError) {
        return error.code === 'quota_exceeded'
          ? sendError(res, 429, 'quota_exceeded', error.message)
          : sendError(res, 403, 'project_policy_violation', error.message);
      }
      if (
        error instanceof InvalidTransitionError ||
        error instanceof ConcurrencyConflictError
      ) {
        return sendError(res, 409, 'conflict', error.message);
      }
      if (error instanceof Error && error.message === 'invalid JSON body') {
        return sendError(res, 400, 'bad_request', error.message);
      }
      if (
        error instanceof Error &&
        error.message === 'request body too large'
      ) {
        return sendError(res, 413, 'payload_too_large', error.message);
      }
      sendError(res, 500, 'internal_error', 'unexpected error');
    }
  });
}
