import type {
  ApprovalRequest,
  ApprovalRequestDecision,
  ApprovalRequestStatus,
  EventEnvelope,
  SubmitTaskRequest,
  TaskArtifact,
  TaskSpec,
} from '@ai-toolkit/platform-contracts';

/**
 * Mirrors the API's approval candidate summary: the exact publication target
 * plus evidence a reviewer must see before authorizing a publish.
 */
export interface ApprovalCandidateSummary {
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

export interface ApprovalRequestDetail {
  request: ApprovalRequest;
  candidate: ApprovalCandidateSummary;
}

export interface PlanStepSummary {
  stepId: string;
  kind: string;
  role: string;
  title: string;
  dependsOn?: string[];
  allowedCapabilities?: string[];
}

export interface PlanSummary {
  schemaVersion: string;
  planId: string;
  taskId: string;
  baseSha: string;
  steps: PlanStepSummary[];
  createdAt: string;
}

export interface TaskDetail {
  task: TaskSpec;
  events: EventEnvelope[];
}

export interface PublishedDraftPr {
  prId: string;
  url?: string;
  number?: number;
  headBranch: string;
  baseBranch: string;
  title: string;
  draft: true;
  createdAt: string;
}

export interface PublishResult {
  pr: PublishedDraftPr;
  auditEventId?: string;
}

export class AitkApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'AitkApiError';
    this.status = status;
    this.code = code;
  }
}

export interface AitkApiClientOptions {
  apiUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

function extractError(data: unknown): { message?: string; code?: string } {
  if (typeof data !== 'object' || data === null || !('error' in data)) {
    return {};
  }
  const error = (data as { error?: { message?: unknown; code?: unknown } })
    .error;
  if (!error || typeof error !== 'object') return {};
  return {
    message: typeof error.message === 'string' ? error.message : undefined,
    code: typeof error.code === 'string' ? error.code : undefined,
  };
}

/**
 * Typed client for the platform API (`/v1/*`). Framework-free so it can be
 * unit-tested without VS Code and reused by future surfaces. Every request
 * carries the bearer token in a header; the token never reaches webviews.
 */
export class AitkApiClient {
  private readonly apiUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AitkApiClientOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, '');
    this.token = options.token?.trim() || undefined;
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private headers(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (hasBody) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return headers;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.apiUrl}${path}`, {
      method,
      headers: this.headers(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const error = extractError(data);
      throw new AitkApiError(
        error.message ?? response.statusText ?? `request failed`,
        response.status,
        error.code,
      );
    }
    if (data === undefined) {
      throw new AitkApiError(
        `invalid JSON response from ${method} ${path}`,
        response.status,
        'invalid_response',
      );
    }
    return data as T;
  }

  async submitTask(request: SubmitTaskRequest): Promise<TaskSpec> {
    const data = await this.request<{ task: TaskSpec }>(
      'POST',
      '/v1/tasks',
      request,
    );
    return data.task;
  }

  async listTasks(projectId: string): Promise<TaskSpec[]> {
    const data = await this.request<{ tasks: TaskSpec[] }>(
      'GET',
      `/v1/tasks?projectId=${encodeURIComponent(projectId)}`,
    );
    return data.tasks;
  }

  async getTask(taskId: string): Promise<TaskDetail> {
    return this.request<TaskDetail>(
      'GET',
      `/v1/tasks/${encodeURIComponent(taskId)}`,
    );
  }

  async cancelTask(taskId: string): Promise<TaskSpec> {
    const data = await this.request<{ task: TaskSpec }>(
      'POST',
      `/v1/tasks/${encodeURIComponent(taskId)}/cancel`,
    );
    return data.task;
  }

  async getPlan(taskId: string): Promise<PlanSummary> {
    const data = await this.request<{ plan: PlanSummary }>(
      'GET',
      `/v1/tasks/${encodeURIComponent(taskId)}/plan`,
    );
    return data.plan;
  }

  async listArtifacts(taskId: string): Promise<TaskArtifact[]> {
    const data = await this.request<{ artifacts: TaskArtifact[] }>(
      'GET',
      `/v1/tasks/${encodeURIComponent(taskId)}/artifacts`,
    );
    return data.artifacts;
  }

  async getArtifact(taskId: string, artifactId: string): Promise<TaskArtifact> {
    const data = await this.request<{ artifact: TaskArtifact }>(
      'GET',
      `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}`,
    );
    return data.artifact;
  }

  async listApprovalRequests(
    params: { status?: ApprovalRequestStatus; taskId?: string } = {},
  ): Promise<ApprovalRequest[]> {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.taskId) query.set('taskId', params.taskId);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const data = await this.request<{ requests: ApprovalRequest[] }>(
      'GET',
      `/v1/approval-requests${suffix}`,
    );
    return data.requests;
  }

  async getApprovalRequest(requestId: string): Promise<ApprovalRequestDetail> {
    return this.request<ApprovalRequestDetail>(
      'GET',
      `/v1/approval-requests/${encodeURIComponent(requestId)}`,
    );
  }

  async decideApprovalRequest(
    requestId: string,
    decision: ApprovalRequestDecision,
  ): Promise<ApprovalRequest> {
    const data = await this.request<{ request: ApprovalRequest }>(
      'POST',
      `/v1/approval-requests/${encodeURIComponent(requestId)}/decision`,
      decision,
    );
    return data.request;
  }

  async publishTask(
    taskId: string,
    options: { approvalId?: string } = {},
  ): Promise<PublishResult> {
    return this.request<PublishResult>(
      'POST',
      `/v1/tasks/${encodeURIComponent(taskId)}/publish`,
      options.approvalId ? { approvalId: options.approvalId } : {},
    );
  }

  async getAudit(projectId: string, limit = 200): Promise<EventEnvelope[]> {
    const data = await this.request<{ events: EventEnvelope[] }>(
      'GET',
      `/v1/audit?projectId=${encodeURIComponent(projectId)}&limit=${encodeURIComponent(String(limit))}`,
    );
    return data.events;
  }

  async getMetrics(projectId: string): Promise<Record<string, unknown>> {
    const data = await this.request<{ metrics: Record<string, unknown> }>(
      'GET',
      `/v1/metrics?projectId=${encodeURIComponent(projectId)}`,
    );
    return data.metrics;
  }
}
