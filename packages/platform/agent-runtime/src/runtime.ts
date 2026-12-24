import {
  childTraceContext,
  formatTraceparent,
  type AgentAssignment,
  type AgentOutcome,
  type AgentUsage,
  type ToolRequest,
  type TraceContext,
} from '@ai-toolkit/platform-contracts';
import type {
  ModelMessage,
  ModelPort,
  ModelRequest,
  ModelResponse,
  ModelToolCall,
  ModelToolSpec,
} from '@ai-toolkit/platform-model-adapters';
import type { PolicyBroker } from '@ai-toolkit/platform-tool-registry';
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolResult,
} from '@ai-toolkit/platform-tool-registry';

/** AgentAssignment plus the model-router decision for this run. */
export type RoutedAssignment<TInput> = AgentAssignment<TInput> & {
  modelRef: string;
};

export interface AgentRuntimeDeps {
  model: ModelPort;
  /** Resolves a capability id to a registered tool (post-policy). */
  resolveTool: (capabilityId: string) => RegisteredTool | undefined;
  broker: PolicyBroker;
  /** Builds the initial system+user prompt for the assignment. */
  buildPrompt: (assignment: AgentAssignment<unknown>) => ModelMessage[];
  /** Executes a permitted tool call. Defaults to the registry handler. */
  executeTool?: (
    tool: RegisteredTool,
    input: unknown,
    ctx: ToolExecutionContext,
  ) => Promise<ToolResult>;
  /** Invoked for every model call and tool invocation for audit. */
  onEvent?: (event: AgentRuntimeEvent) => void;
  /** ID generator for tool call ids / invocation ids. */
  createId?: () => string;
  /** Child span factory for model/tool call spans (injectable for tests). */
  traceSpan?: (parent?: string) => TraceContext;
  now?: () => Date;
}

export type AgentRuntimeEvent =
  | {
      type: 'model_call';
      assignment: AgentAssignment<unknown>;
      request: ModelRequest;
      traceparent?: string;
      spanId?: string;
      startedAt: string;
    }
  | {
      type: 'model_result';
      assignment: AgentAssignment<unknown>;
      traceparent?: string;
      spanId?: string;
      modelRef: string;
      finishReason: ModelResponse['finishReason'];
      startedAt: string;
      endedAt: string;
      durationMs: number;
      inputTokens?: number;
      outputTokens?: number;
      costMicros?: number;
    }
  | {
      type: 'tool_request';
      request: ToolRequest;
      decision: string;
      traceparent?: string;
      spanId?: string;
      startedAt: string;
    }
  | {
      type: 'tool_result';
      invocationId: string;
      ok: boolean;
      traceparent?: string;
      spanId?: string;
      endedAt: string;
      durationMs: number;
    }
  | { type: 'budget_exceeded'; which: string; limit: number; used: number }
  | { type: 'cancelled'; reason?: string };

export interface BudgetState {
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

function exceeded(
  assignment: AgentAssignment<unknown>,
  b: BudgetState,
): string | undefined {
  const budget = assignment.budget;
  if (b.modelCalls >= budget.maxModelCalls) return 'maxModelCalls';
  if (b.toolCalls >= budget.maxToolCalls) return 'maxToolCalls';
  if (
    budget.maxTokens !== undefined &&
    b.inputTokens + b.outputTokens > budget.maxTokens
  ) {
    return 'maxTokens';
  }
  if (
    budget.maxCostMicros !== undefined &&
    b.costMicros > budget.maxCostMicros
  ) {
    return 'maxCostMicros';
  }
  return undefined;
}

/**
 * Bounded single-agent loop (blueprint §7): model call → tool requests →
 * policy broker → execute → feed results back → repeat until the model stops
 * or a budget/deadline/abort fires. Every tool invocation has a policy
 * decision recorded by the broker.
 */
export function createAgentRuntime(deps: AgentRuntimeDeps) {
  const now = deps.now ?? (() => new Date());
  const newId =
    deps.createId ?? (() => `call_${Math.random().toString(36).slice(2, 12)}`);
  const newSpan =
    deps.traceSpan ?? ((parent?: string) => childTraceContext(parent));

  return {
    async run<TInput, TOutput>(
      assignment: AgentAssignment<TInput>,
      signal: AbortSignal,
    ): Promise<AgentOutcome<TOutput>> {
      const budget: BudgetState = {
        modelCalls: 0,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
      };
      const messages: ModelMessage[] = deps.buildPrompt(
        assignment as AgentAssignment<unknown>,
      );
      const deadline = new Date(assignment.budget.deadlineAt).getTime();

      const blocked = (
        reason: string,
        retryable: boolean,
      ): AgentOutcome<TOutput> => ({
        status: 'blocked',
        reason,
        retryable,
      });

      while (true) {
        if (signal.aborted) {
          deps.onEvent?.({ type: 'cancelled', reason: 'abort_signal' });
          return { status: 'cancelled', reason: 'abort_signal' };
        }
        if (now().getTime() > deadline) {
          deps.onEvent?.({
            type: 'budget_exceeded',
            which: 'deadlineAt',
            limit: deadline,
            used: now().getTime(),
          });
          return blocked('deadline exceeded', true);
        }
        const over = exceeded(assignment, budget);
        if (over) {
          deps.onEvent?.({
            type: 'budget_exceeded',
            which: over,
            limit: 0,
            used: 0,
          });
          return blocked(`budget exceeded: ${over}`, false);
        }

        // Model call.
        const routed = assignment as AgentAssignment<TInput> & {
          modelRef?: string;
        };
        const tools: ModelToolSpec[] = [];
        for (const capabilityId of assignment.allowedCapabilities) {
          const tool = deps.resolveTool(capabilityId);
          if (tool) {
            tools.push({
              capabilityId,
              description: tool.capability.description,
              inputSchema: tool.capability.inputSchema,
            });
          }
        }
        // Every model call is a child span of the agent run; its traceparent
        // travels in the request to the adapter, gateway and provider.
        const modelSpan = newSpan(assignment.traceparent);
        const modelTraceparent = formatTraceparent(modelSpan);
        const callStartedMs = now().getTime();
        const callStartedAt = new Date(callStartedMs).toISOString();
        const request: ModelRequest = {
          modelRef: routed.modelRef ?? 'unrouted',
          messages: [...messages],
          allowedCapabilities: assignment.allowedCapabilities,
          tools,
          maxTokens: assignment.budget.maxTokens,
          deadlineAt: assignment.budget.deadlineAt,
          traceparent: modelTraceparent,
        };
        deps.onEvent?.({
          type: 'model_call',
          assignment: assignment as AgentAssignment<unknown>,
          request,
          traceparent: modelTraceparent,
          spanId: modelSpan.spanId,
          startedAt: callStartedAt,
        });
        const response = await deps.model.generate(request, signal);
        const callEndedMs = now().getTime();
        deps.onEvent?.({
          type: 'model_result',
          assignment: assignment as AgentAssignment<unknown>,
          traceparent: modelTraceparent,
          spanId: modelSpan.spanId,
          modelRef: request.modelRef,
          finishReason: response.finishReason,
          startedAt: callStartedAt,
          endedAt: new Date(callEndedMs).toISOString(),
          durationMs: Math.max(0, callEndedMs - callStartedMs),
          inputTokens: response.usage?.inputTokens,
          outputTokens: response.usage?.outputTokens,
          costMicros: response.usage?.costMicros,
        });
        budget.modelCalls++;
        budget.inputTokens += response.usage?.inputTokens ?? 0;
        budget.outputTokens += response.usage?.outputTokens ?? 0;
        budget.costMicros += response.usage?.costMicros ?? 0;

        if (signal.aborted || response.finishReason === 'cancelled') {
          return { status: 'cancelled' };
        }
        if (response.finishReason === 'error') {
          return {
            status: 'failed',
            code: 'model_error',
            message: 'model returned error finish',
            retryable: true,
          };
        }

        // Record assistant turn.
        messages.push({
          role: 'assistant',
          content: response.text ?? '',
          toolCalls: response.toolCalls,
        });

        const calls = response.toolCalls ?? [];
        if (calls.length === 0 || response.finishReason !== 'tool_calls') {
          const usage: AgentUsage = {
            modelCalls: budget.modelCalls,
            toolCalls: budget.toolCalls,
            inputTokens: budget.inputTokens,
            outputTokens: budget.outputTokens,
            costMicros: budget.costMicros,
          };
          return {
            status: 'completed',
            output: response.text as TOutput,
            artifactIds: [],
            evidenceIds: [],
            usage,
          };
        }

        // Execute each requested tool through the policy broker.
        for (const call of calls) {
          const tool = deps.resolveTool(call.capabilityId);
          if (!tool) {
            messages.push({
              role: 'tool',
              toolCallId: call.id,
              capabilityId: call.capabilityId,
              content: JSON.stringify({
                error: `unknown capability ${call.capabilityId}`,
              }),
            });
            continue;
          }
          const toolSpan = newSpan(assignment.traceparent);
          const toolTraceparent = formatTraceparent(toolSpan);
          const toolStartedMs = now().getTime();
          const toolStartedAt = new Date(toolStartedMs).toISOString();
          const toolRequest: ToolRequest = {
            invocationId: newId(),
            taskId: assignment.taskId,
            agentRunId: assignment.agentRunId,
            capabilityId: call.capabilityId,
            capabilityVersion: tool.capability.version,
            input: call.input,
            idempotencyKey: `${assignment.agentRunId}:${call.id}`,
            requestedAt: toolStartedAt,
            traceparent: toolTraceparent,
          };
          const { decision } = deps.broker.decide(
            {
              taskId: toolRequest.taskId,
              invocationId: toolRequest.invocationId,
              capabilityId: toolRequest.capabilityId,
              input: call.input,
              principal: 'agent',
              role: assignment.role,
            },
            tool.capability,
          );
          deps.onEvent?.({
            type: 'tool_request',
            request: toolRequest,
            decision: decision.decision,
            traceparent: toolTraceparent,
            spanId: toolSpan.spanId,
            startedAt: toolStartedAt,
          });

          if (decision.decision !== 'allow') {
            messages.push({
              role: 'tool',
              toolCallId: call.id,
              capabilityId: call.capabilityId,
              content: JSON.stringify({
                denied: true,
                reason:
                  decision.decision === 'deny'
                    ? decision.reasonCode
                    : 'approval_required',
              }),
            });
            continue;
          }

          if (signal.aborted) {
            return { status: 'cancelled' };
          }
          if (budget.toolCalls >= assignment.budget.maxToolCalls) {
            deps.onEvent?.({
              type: 'budget_exceeded',
              which: 'maxToolCalls',
              limit: assignment.budget.maxToolCalls,
              used: budget.toolCalls,
            });
            messages.push({
              role: 'tool',
              toolCallId: call.id,
              capabilityId: call.capabilityId,
              content: JSON.stringify({ error: 'tool call budget exceeded' }),
            });
            continue;
          }
          budget.toolCalls++;
          const ctx: ToolExecutionContext = {
            taskId: assignment.taskId,
            workspaceRoot: assignment.repository?.snapshotUri ?? '.',
            signal,
          };
          const result = await (
            deps.executeTool ?? ((t, i, c) => t.handler(i, c))
          )(tool, call.input, ctx);
          const toolEndedMs = now().getTime();
          deps.onEvent?.({
            type: 'tool_result',
            invocationId: toolRequest.invocationId,
            ok: result.ok,
            traceparent: toolTraceparent,
            spanId: toolSpan.spanId,
            endedAt: new Date(toolEndedMs).toISOString(),
            durationMs: Math.max(0, toolEndedMs - toolStartedMs),
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            capabilityId: call.capabilityId,
            content: JSON.stringify(result.ok ? result.output : result.error),
          });
        }
      }
    },
  };
}

export type AgentRuntime = ReturnType<typeof createAgentRuntime>;
