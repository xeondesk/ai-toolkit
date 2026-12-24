export interface AgentUsage {
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export type AgentOutcome<TOutput> =
  | {
      status: 'completed';
      output: TOutput;
      artifactIds: string[];
      evidenceIds: string[];
      usage?: AgentUsage;
    }
  | {
      status: 'needs_input';
      questions: Array<{ id: string; question: string }>;
    }
  | { status: 'blocked'; reason: string; retryable: boolean }
  | { status: 'failed'; code: string; message: string; retryable: boolean }
  | { status: 'cancelled'; reason?: string };

export interface RepositorySnapshotRef {
  repositoryId: string;
  baseSha: string;
  treeSha: string;
  snapshotUri: string;
}

export interface AgentAssignment<TInput> {
  taskId: string;
  taskRunId: string;
  stepId: string;
  agentRunId: string;
  role: string;
  assignmentVersion: number;
  input: TInput;
  repository?: RepositorySnapshotRef;
  allowedCapabilities: string[];
  budget: {
    deadlineAt: string;
    maxModelCalls: number;
    maxTokens?: number;
    maxCostMicros?: number;
    maxToolCalls: number;
  };
  contextArtifactIds: string[];
  traceparent?: string;
}

export interface AgentRuntime {
  run<TInput, TOutput>(
    assignment: AgentAssignment<TInput>,
    signal: AbortSignal,
  ): Promise<AgentOutcome<TOutput>>;
}

export interface ToolRequest<TInput = unknown> {
  invocationId: string;
  taskId: string;
  agentRunId: string;
  capabilityId: string;
  capabilityVersion: string;
  input: TInput;
  idempotencyKey: string;
  requestedAt: string;
  /** W3C traceparent of the tool-call span (canonical task trace). */
  traceparent?: string;
}

export type PolicyDecision =
  | {
      decision: 'allow';
      decisionId: string;
      grantId: string;
      expiresAt: string;
    }
  | { decision: 'deny'; decisionId: string; reasonCode: string }
  | {
      decision: 'require_approval';
      decisionId: string;
      approvalRequestId: string;
    };

export interface EvidenceReference {
  artifactId: string;
  sha256: string;
  mediaType: string;
  sourceRevision?: string;
  uri: string;
}
