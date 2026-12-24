import { safeParseJSON } from '@ai-toolkit/provider-utils';
import type {
  LanguageModelV3,
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3ToolChoice,
} from '@ai-toolkit/provider';
import type {
  ModelMessage,
  ModelPort,
  ModelRequest,
  ModelResponse,
  ModelToolCall,
} from './types';

export const AI_TOOLKIT_ADAPTER_SCHEMA_VERSION = '1.1' as const;

export interface AiToolkitModelPortOptions {
  /**
   * A resolved ai-toolkit language model implementing the V3 provider
   * interface, e.g. `openai('gpt-5')` from `@ai-toolkit/openai`. Provider
   * packages stay outside this package — callers wire them in.
   */
  model: LanguageModelV3;
  /** Platform-facing model ref recorded on the port (e.g. 'openai/gpt-5'). */
  modelRef?: string;
}

/** Provider tool names must be [a-zA-Z0-9_-]; capability ids use dots. */
function toolNameFor(capabilityId: string): string {
  return capabilityId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

async function toV3Prompt(
  messages: ModelMessage[],
  nameToCapability: Map<string, string>,
): Promise<LanguageModelV3Prompt> {
  const out: LanguageModelV3Message[] = [];
  for (const m of messages) {
    switch (m.role) {
      case 'system':
        out.push({ role: 'system', content: m.content });
        break;
      case 'user':
        out.push({
          role: 'user',
          content: [{ type: 'text', text: m.content }],
        });
        break;
      case 'assistant': {
        const parts: Array<
          | { type: 'text'; text: string }
          | {
              type: 'tool-call';
              toolCallId: string;
              toolName: string;
              input: unknown;
            }
        > = [];
        if (m.content) parts.push({ type: 'text', text: m.content });
        for (const c of m.toolCalls ?? []) {
          const toolName = toolNameFor(c.capabilityId);
          nameToCapability.set(toolName, c.capabilityId);
          parts.push({
            type: 'tool-call',
            toolCallId: c.id,
            toolName,
            input: c.input,
          });
        }
        out.push({ role: 'assistant', content: parts });
        break;
      }
      case 'tool': {
        const toolName =
          (m.capabilityId && toolNameFor(m.capabilityId)) ?? 'unknown_tool';
        const parsed = await safeParseJSON({ text: m.content });
        const output =
          parsed.success && parsed.value !== undefined
            ? ({ type: 'json', value: parsed.value } as const)
            : ({ type: 'text', value: m.content } as const);
        out.push({
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: m.toolCallId ?? '',
              toolName,
              output,
            },
          ],
        });
        break;
      }
    }
  }
  return out;
}

function mapFinishReason(unified: string): ModelResponse['finishReason'] {
  switch (unified) {
    case 'stop':
      return 'stop';
    case 'tool-calls':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'error':
    case 'content-filter':
      return 'error';
    default:
      return 'stop';
  }
}

/**
 * ModelPort over the ai-toolkit provider interface (ADR-0003 real adapter).
 * One `doGenerate` call per ModelPort.generate — the agent-runtime owns the
 * tool loop, so capabilities are declared as function tools and any tool
 * calls come back for the policy broker to authorize; nothing executes
 * provider-side.
 */
export function createAiToolkitModelPort(
  options: AiToolkitModelPortOptions,
): ModelPort {
  const modelRef =
    options.modelRef ?? `${options.model.provider}/${options.model.modelId}`;
  return {
    modelRef,
    async generate(request: ModelRequest, signal: AbortSignal) {
      if (signal.aborted) {
        return { text: '', finishReason: 'cancelled' };
      }
      const nameToCapability = new Map<string, string>();
      const toolSpecs = request.tools ?? [];
      const tools: LanguageModelV3FunctionTool[] = toolSpecs.map(spec => {
        const name = toolNameFor(spec.capabilityId);
        nameToCapability.set(name, spec.capabilityId);
        return {
          type: 'function',
          name,
          description: spec.description,
          inputSchema:
            spec.inputSchema as LanguageModelV3FunctionTool['inputSchema'],
        };
      });
      const toolChoice: LanguageModelV3ToolChoice | undefined = tools.length
        ? { type: 'auto' }
        : undefined;

      // Compose caller abort with the request deadline.
      const abort = new AbortController();
      const onAbort = () => abort.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (request.deadlineAt) {
        const remaining = new Date(request.deadlineAt).getTime() - Date.now();
        timer = setTimeout(() => abort.abort(), Math.max(1, remaining));
        timer.unref?.();
      }

      try {
        const result = await options.model.doGenerate({
          prompt: await toV3Prompt(request.messages, nameToCapability),
          tools: tools.length ? tools : undefined,
          toolChoice,
          maxOutputTokens: request.maxTokens,
          temperature: request.temperature,
          abortSignal: abort.signal,
          // Propagate W3C trace context across the provider boundary — SDK
          // providers and the gateway forward request headers upstream.
          ...(request.traceparent
            ? { headers: { traceparent: request.traceparent } }
            : {}),
        });

        // A provider may resolve normally after honoring the abort signal —
        // the composed abort (caller or deadline) still means cancelled.
        if (abort.signal.aborted) {
          return { text: '', finishReason: 'cancelled' };
        }

        let text = '';
        const toolCalls: ModelToolCall[] = [];
        for (const part of result.content) {
          if (part.type === 'text') {
            text += part.text;
          } else if (part.type === 'tool-call') {
            // Providers may return tool input as a JSON string or already
            // parsed — only strings need parsing; anything else passes
            // through unchanged.
            let input: unknown = part.input;
            if (typeof input === 'string') {
              const parsed = await safeParseJSON({ text: input });
              input = parsed.success ? parsed.value : input;
            }
            toolCalls.push({
              id: part.toolCallId,
              capabilityId:
                nameToCapability.get(part.toolName) ?? part.toolName,
              input,
            });
          }
        }

        return {
          text,
          toolCalls: toolCalls.length ? toolCalls : undefined,
          finishReason: mapFinishReason(result.finishReason.unified),
          usage: {
            inputTokens: result.usage.inputTokens.total ?? undefined,
            outputTokens: result.usage.outputTokens.total ?? undefined,
          },
        } satisfies ModelResponse;
      } catch (err) {
        if (signal.aborted || abort.signal.aborted) {
          return { text: '', finishReason: 'cancelled' };
        }
        return {
          text: `model error: ${err instanceof Error ? err.message : String(err)}`,
          finishReason: 'error',
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (timer) clearTimeout(timer);
      }
    },
  };
}
