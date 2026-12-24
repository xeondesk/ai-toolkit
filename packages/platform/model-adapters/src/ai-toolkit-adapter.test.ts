import { describe, expect, it } from 'vitest';
import type { LanguageModelV3 } from '@ai-toolkit/provider';
import { createAiToolkitModelPort } from './ai-toolkit-adapter';
import { createFakeModelPort } from './fake';
import type { ModelRequest } from './types';

function stubModel(
  content: Array<Record<string, unknown>>,
  finishReason: 'stop' | 'tool-calls' = 'stop',
): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'stub',
    modelId: 'stub-1',
    supportedUrls: {},
    async doGenerate() {
      return {
        content: content as never,
        finishReason: { unified: finishReason, raw: undefined },
        usage: {
          inputTokens: {
            total: 11,
            noCache: 11,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 7,
            text: 7,
            reasoning: undefined,
          },
        },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not implemented');
    },
  };
}

const baseRequest: ModelRequest = {
  modelRef: 'stub/stub-1',
  messages: [{ role: 'user', content: 'hello' }],
};

describe('createAiToolkitModelPort', () => {
  it('maps a text response to ModelResponse', async () => {
    const port = createAiToolkitModelPort({
      model: stubModel([{ type: 'text', text: 'hi there' }]),
      modelRef: 'stub/stub-1',
    });
    const res = await port.generate(baseRequest, new AbortController().signal);
    expect(res.text).toBe('hi there');
    expect(res.finishReason).toBe('stop');
    expect(res.usage).toEqual({ inputTokens: 11, outputTokens: 7 });
    expect(res.toolCalls).toBeUndefined();
  });

  it('returns tool calls without executing them', async () => {
    const port = createAiToolkitModelPort({
      model: stubModel(
        [
          { type: 'text', text: 'checking' },
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'filesystem_read_file',
            input: JSON.stringify({ path: 'a.txt' }),
          },
        ],
        'tool-calls',
      ),
      modelRef: 'stub/stub-1',
    });
    const res = await port.generate(
      {
        ...baseRequest,
        tools: [
          {
            capabilityId: 'filesystem.read_file',
            description: 'read a file',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
            },
          },
        ],
      },
      new AbortController().signal,
    );
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls).toEqual([
      {
        id: 'call_1',
        capabilityId: 'filesystem.read_file',
        input: { path: 'a.txt' },
      },
    ]);
  });

  it('returns cancelled when the signal is already aborted', async () => {
    const port = createAiToolkitModelPort({
      model: stubModel([{ type: 'text', text: 'x' }]),
    });
    const ac = new AbortController();
    ac.abort();
    const res = await port.generate(baseRequest, ac.signal);
    expect(res.finishReason).toBe('cancelled');
  });

  it('keeps malformed tool-call arguments as raw strings', async () => {
    const port = createAiToolkitModelPort({
      model: stubModel(
        [
          {
            type: 'tool-call',
            toolCallId: 'call_bad',
            toolName: 'filesystem_read_file',
            input: '{not valid json',
          },
        ],
        'tool-calls',
      ),
    });
    const res = await port.generate(
      {
        ...baseRequest,
        tools: [
          {
            capabilityId: 'filesystem.read_file',
            description: 'read',
            inputSchema: { type: 'object' },
          },
        ],
      },
      new AbortController().signal,
    );
    expect(res.toolCalls).toEqual([
      {
        id: 'call_bad',
        capabilityId: 'filesystem.read_file',
        input: '{not valid json',
      },
    ]);
  });

  it('passes through already-parsed tool-call input', async () => {
    const port = createAiToolkitModelPort({
      model: stubModel(
        [
          {
            type: 'tool-call',
            toolCallId: 'call_obj',
            toolName: 'filesystem_read_file',
            input: { path: 'b.txt', recursive: true },
          },
        ],
        'tool-calls',
      ),
    });
    const res = await port.generate(baseRequest, new AbortController().signal);
    expect(res.toolCalls?.[0]?.input).toEqual({
      path: 'b.txt',
      recursive: true,
    });
  });

  it('forwards the request traceparent to the provider as a header', async () => {
    let seenHeaders: Record<string, string | undefined> | undefined;
    const model: LanguageModelV3 = {
      ...stubModel([{ type: 'text', text: 'ok' }], 'stop'),
      async doGenerate(options) {
        seenHeaders = options.headers;
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: {
              total: 1,
              noCache: 1,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        } as never;
      },
    };
    const port = createAiToolkitModelPort({ model });
    const traceparent =
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    await port.generate(
      { ...baseRequest, traceparent },
      new AbortController().signal,
    );
    expect(seenHeaders).toEqual({ traceparent });

    seenHeaders = { stale: 'value' };
    await port.generate(baseRequest, new AbortController().signal);
    expect(seenHeaders).toBeUndefined();
  });

  it('preserves unknown tool names for the policy broker to reject', async () => {
    const port = createAiToolkitModelPort({
      model: stubModel(
        [
          {
            type: 'tool-call',
            toolCallId: 'call_x',
            toolName: 'shell_run_command',
            input: '{}',
          },
        ],
        'tool-calls',
      ),
    });
    // No tools declared — the model hallucinated a call anyway.
    const res = await port.generate(baseRequest, new AbortController().signal);
    expect(res.toolCalls?.[0]?.capabilityId).toBe('shell_run_command');
  });

  it('returns cancelled when the caller aborts mid-request', async () => {
    const ac = new AbortController();
    const model: LanguageModelV3 = {
      ...stubModel([{ type: 'text', text: 'never' }]),
      async doGenerate(options) {
        // Simulate a provider honoring the abort signal.
        // Use a short timeout to avoid hanging if the abort doesn't fire.
        await Promise.race([
          new Promise((_, reject) => {
            options.abortSignal?.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          }),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('abort timeout')), 100),
          ),
        ]);
        throw new Error('unreachable');
      },
    };
    const port = createAiToolkitModelPort({ model });
    const pending = port.generate(baseRequest, ac.signal);
    ac.abort();
    const res = await pending;
    expect(res.finishReason).toBe('cancelled');
  });

  it('cancels on deadlineAt expiry', async () => {
    let sawAbort = false;
    const model: LanguageModelV3 = {
      ...stubModel([{ type: 'text', text: 'x' }]),
      async doGenerate(options) {
        await new Promise(resolve =>
          options.abortSignal?.addEventListener('abort', () => {
            sawAbort = true;
            resolve(undefined);
          }),
        );
        return {
          content: [],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: {
              total: 0,
              noCache: 0,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 0, text: 0, reasoning: undefined },
          },
          warnings: [],
        } as never;
      },
    };
    const port = createAiToolkitModelPort({ model });
    const res = await port.generate(
      { ...baseRequest, deadlineAt: new Date(Date.now() + 5).toISOString() },
      new AbortController().signal,
    );
    expect(sawAbort).toBe(true);
    // Deadline abort → adapter reports cancelled (not an error).
    expect(res.finishReason).toBe('cancelled');
  });

  it('fake port still satisfies ModelPort', async () => {
    const port = createFakeModelPort({
      defaultResponse: { text: 'ok', finishReason: 'stop' },
    });
    const res = await port.generate(baseRequest, new AbortController().signal);
    expect(res.text).toBe('ok');
  });
});
