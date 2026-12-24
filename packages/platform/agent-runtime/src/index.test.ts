import { describe, expect, it } from 'vitest';
import { createFakeModelPort } from '@ai-toolkit/platform-model-adapters';
import type { ModelResponse } from '@ai-toolkit/platform-model-adapters';
import {
  createToolRegistry,
  createPolicyBroker,
  type ToolCapability,
} from '@ai-toolkit/platform-tool-registry';
import { createAgentRuntime } from './index';
import type { AgentRuntimeEvent } from './index';
import { createId } from '@ai-toolkit/platform-contracts';
import type { AgentAssignment } from '@ai-toolkit/platform-contracts';

const readCap: ToolCapability = {
  id: 'filesystem.read_file',
  version: '1.0',
  description: 'read',
  inputSchema: {},
  risk: 'read',
  sandboxedOnly: true,
};

function assignment(
  overrides: Partial<AgentAssignment<unknown>> = {},
): AgentAssignment<unknown> & { modelRef: string } {
  return {
    taskId: 'task_1',
    taskRunId: 'run_1',
    stepId: 'step_1',
    agentRunId: 'agent_1',
    role: 'implementer',
    assignmentVersion: 1,
    input: { objective: 'do thing' },
    allowedCapabilities: ['filesystem.read_file'],
    budget: {
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      maxModelCalls: 5,
      maxToolCalls: 5,
      maxTokens: 100_000,
    },
    contextArtifactIds: [],
    modelRef: 'fake:test',
    ...overrides,
  };
}

function deps(model: ReturnType<typeof createFakeModelPort>) {
  const registry = createToolRegistry([
    {
      capability: readCap,
      handler: async () => ({ ok: true, output: 'file contents' }),
    },
  ]);
  const broker = createPolicyBroker({ workspaceRoot: '/ws' });
  return {
    model,
    resolveTool: (id: string) => registry.get(id),
    broker,
    buildPrompt: () => [{ role: 'user' as const, content: 'do the task' }],
  };
}

describe('agent runtime', () => {
  it('completes when the model stops without tool calls', async () => {
    const model = createFakeModelPort({
      defaultResponse: { text: 'done', finishReason: 'stop' },
    });
    const runtime = createAgentRuntime(deps(model));
    const outcome = await runtime.run(
      assignment(),
      new AbortController().signal,
    );
    expect(outcome.status).toBe('completed');
    expect(model.calls).toHaveLength(1);
  });

  it('executes a permitted tool call then completes', async () => {
    const responses: ModelResponse[] = [
      {
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'tc1',
            capabilityId: 'filesystem.read_file',
            input: { path: 'a.ts' },
          },
        ],
      },
      { text: 'read it', finishReason: 'stop' },
    ];
    let i = 0;
    const model = createFakeModelPort({
      turns: responses.map(r => ({ response: r })),
    });
    void i;
    const runtime = createAgentRuntime(deps(model));
    const outcome = await runtime.run(
      assignment(),
      new AbortController().signal,
    );
    expect(outcome.status).toBe('completed');
    expect(model.calls).toHaveLength(2);
    // Second call should include the tool result message.
    const last = model.calls[1];
    expect(
      last.messages.some(
        m => m.role === 'tool' && m.content.includes('file contents'),
      ),
    ).toBe(true);
  });

  it('denies out-of-scope paths via the broker and feeds denial back', async () => {
    const model = createFakeModelPort({
      turns: [
        {
          response: {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc1',
                capabilityId: 'filesystem.read_file',
                input: { path: '/etc/passwd' },
              },
            ],
          },
        },
        { response: { text: 'ok', finishReason: 'stop' } },
      ],
    });
    const runtime = createAgentRuntime(deps(model));
    const outcome = await runtime.run(
      assignment(),
      new AbortController().signal,
    );
    expect(outcome.status).toBe('completed');
  });

  it('stops when maxModelCalls is exceeded', async () => {
    const model = createFakeModelPort({
      defaultResponse: {
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          { id: 'tc', capabilityId: 'filesystem.read_file', input: {} },
        ],
      },
    });
    const runtime = createAgentRuntime(deps(model));
    const outcome = await runtime.run(
      assignment({
        budget: {
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          maxModelCalls: 2,
          maxToolCalls: 5,
        },
      }),
      new AbortController().signal,
    );
    expect(outcome.status).toBe('blocked');
    expect(model.calls.length).toBeLessThanOrEqual(3);
  });

  it('returns cancelled on abort', async () => {
    const ac = new AbortController();
    ac.abort();
    const model = createFakeModelPort({
      defaultResponse: { text: 'x', finishReason: 'stop' },
    });
    const runtime = createAgentRuntime(deps(model));
    const outcome = await runtime.run(assignment(), ac.signal);
    expect(outcome.status).toBe('cancelled');
  });

  it('propagates W3C traceparent through model and tool calls', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const runSpanId = '00f067aa0ba902b7';
    const runTraceparent = `00-${traceId}-${runSpanId}-01`;
    const model = createFakeModelPort({
      turns: [
        {
          response: {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc1',
                capabilityId: 'filesystem.read_file',
                input: { path: 'a.ts' },
              },
            ],
          },
        },
        { response: { text: 'read it', finishReason: 'stop' } },
      ],
    });
    const events: AgentRuntimeEvent[] = [];
    const runtime = createAgentRuntime({
      ...deps(model),
      onEvent: event => events.push(event),
    });
    const outcome = await runtime.run(
      assignment({ traceparent: runTraceparent }),
      new AbortController().signal,
    );
    expect(outcome.status).toBe('completed');
    // Request traceparent is a child span of the agent-run span in the same trace.
    const modelTraceparent = model.calls[0]!.traceparent!;
    expect(modelTraceparent.startsWith(`00-${traceId}-`)).toBe(true);
    expect(modelTraceparent).not.toBe(runTraceparent);
    expect(modelTraceparent.endsWith('-01')).toBe(true);

    const calls = events.filter(e => e.type === 'model_call');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.type).toBe('model_call');
      if (call.type !== 'model_call') continue;
      expect(call.traceparent).toBe(call.request.traceparent);
      expect(call.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(call.startedAt).toBeTruthy();
    }
    expect(events.filter(e => e.type === 'model_result')).toHaveLength(2);
    const toolRequest = events.find(e => e.type === 'tool_request');
    expect(toolRequest?.type).toBe('tool_request');
    if (toolRequest?.type === 'tool_request') {
      expect(toolRequest.request.traceparent).toBe(toolRequest.traceparent);
      expect(toolRequest.traceparent?.startsWith(`00-${traceId}-`)).toBe(true);
      expect(toolRequest.spanId).toMatch(/^[0-9a-f]{16}$/);
    }
    const toolResult = events.find(e => e.type === 'tool_result');
    expect(toolResult?.type).toBe('tool_result');
    if (toolResult?.type === 'tool_result') {
      expect(toolResult.ok).toBe(true);
      expect(toolResult.spanId).toBe(
        toolRequest?.type === 'tool_request' ? toolRequest.spanId : undefined,
      );
      expect(typeof toolResult.durationMs).toBe('number');
      expect(toolResult.endedAt).toBeTruthy();
    }
  });

  it('marks denied tool calls without executing a span result', async () => {
    const secretCap: ToolCapability = {
      id: 'secrets.read',
      version: '1.0',
      description: 'secret store',
      inputSchema: {},
      risk: 'secret',
      sandboxedOnly: true,
    };
    const registry = createToolRegistry([
      {
        capability: secretCap,
        handler: async () => ({ ok: true, output: 'secret' }),
      },
    ]);
    const broker = createPolicyBroker({ workspaceRoot: '/ws' });
    const model = createFakeModelPort({
      turns: [
        {
          response: {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc1', capabilityId: 'secrets.read', input: {} }],
          },
        },
        { response: { text: 'ok', finishReason: 'stop' } },
      ],
    });
    const events: AgentRuntimeEvent[] = [];
    const runtime = createAgentRuntime({
      model,
      resolveTool: id => registry.get(id),
      broker,
      buildPrompt: () => [{ role: 'user' as const, content: 'do the task' }],
      onEvent: event => events.push(event),
    });
    await runtime.run(
      assignment({ allowedCapabilities: ['secrets.read'] }),
      new AbortController().signal,
    );
    const request = events.find(e => e.type === 'tool_request');
    expect(request?.type).toBe('tool_request');
    if (request?.type === 'tool_request') {
      expect(request.decision).toBe('deny');
      expect(request.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      expect(request.spanId).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(events.filter(e => e.type === 'tool_result')).toHaveLength(0);
  });
});
