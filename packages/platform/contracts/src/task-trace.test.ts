import { describe, expect, it } from 'vitest';
import {
  addTraceUsage,
  emptyTraceUsage,
  summarizeTaskTrace,
  type TraceSpan,
} from './task-trace';

function span(overrides: Partial<TraceSpan>): TraceSpan {
  return {
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '1111111111111111',
    kind: 'step',
    name: 'step',
    status: 'completed',
    attributes: {},
    children: [],
    ...overrides,
  };
}

describe('task trace summary', () => {
  it('counts spans by kind and sums run usage once', () => {
    const usage = {
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 100,
      outputTokens: 50,
      costMicros: 12,
    };
    const root = span({
      kind: 'task',
      name: 'task task_1',
      status: 'verified',
      durationMs: 4200,
      children: [
        span({
          kind: 'plan',
          spanId: '2222222222222222',
          children: [
            span({
              kind: 'agent-run',
              spanId: '3333333333333333',
              usage,
              children: [
                span({ kind: 'model-call', spanId: '4444444444444444' }),
                span({ kind: 'tool-call', spanId: '5555555555555555' }),
              ],
            }),
          ],
        }),
        span({
          kind: 'verification',
          status: 'failed',
          spanId: '6666666666666666',
        }),
        span({
          kind: 'verification',
          status: 'verified',
          spanId: '7777777777777777',
        }),
        span({
          kind: 'publication',
          status: 'created',
          spanId: '8888888888888888',
        }),
      ],
    });
    const summary = summarizeTaskTrace(root);
    expect(summary.spanCount).toBe(8);
    expect(summary.kinds).toEqual({
      task: 1,
      plan: 1,
      'agent-run': 1,
      'model-call': 1,
      'tool-call': 1,
      verification: 2,
      publication: 1,
    });
    expect(summary.durationMs).toBe(4200);
    expect(summary.usage).toEqual(usage);
    expect(summary.verificationStatus).toBe('verified');
    expect(summary.publicationStatus).toBe('created');
  });

  it('accumulates usage additively without mutating inputs', () => {
    const total = emptyTraceUsage();
    const extra = {
      modelCalls: 1,
      toolCalls: 2,
      inputTokens: 10,
      outputTokens: 20,
      costMicros: 3,
    };
    addTraceUsage(total, extra);
    expect(total).toEqual(extra);
    expect(emptyTraceUsage()).toEqual({
      modelCalls: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
    });
  });
});
