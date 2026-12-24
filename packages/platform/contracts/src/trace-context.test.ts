import { describe, expect, it } from 'vitest';
import {
  childTraceContext,
  createTraceContext,
  deriveSpanId,
  deriveTraceId,
  formatTraceparent,
  parseTraceparent,
  resolveTraceRoot,
  TRACE_FLAGS_SAMPLED,
} from './trace-context';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';

function sequenceRandomBytes(): (byteLength: number) => Uint8Array {
  let counter = 0;
  return byteLength => {
    const bytes = new Uint8Array(byteLength);
    for (let i = 0; i < byteLength; i++) bytes[i] = (counter++ % 254) + 1;
    return bytes;
  };
}

describe('trace context', () => {
  it('round-trips a valid traceparent', () => {
    const traceparent = `00-${TRACE_ID}-${SPAN_ID}-01`;
    const ctx = parseTraceparent(traceparent);
    expect(ctx).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      traceFlags: '01',
    });
    expect(formatTraceparent(ctx!)).toBe(traceparent);
  });

  it('rejects malformed, zero, uppercase and unsupported traceparents', () => {
    expect(parseTraceparent(undefined)).toBeUndefined();
    expect(parseTraceparent('')).toBeUndefined();
    expect(
      parseTraceparent(`00-${'0'.repeat(32)}-${SPAN_ID}-01`),
    ).toBeUndefined();
    expect(
      parseTraceparent(`00-${TRACE_ID}-${'0'.repeat(16)}-01`),
    ).toBeUndefined();
    expect(
      parseTraceparent(`00-${TRACE_ID.toUpperCase()}-${SPAN_ID}-01`),
    ).toBeUndefined();
    expect(parseTraceparent(`ff-${TRACE_ID}-${SPAN_ID}-01`)).toBeUndefined();
    expect(
      parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01-extra`),
    ).toBeUndefined();
  });

  it('accepts future versions with extra fields but not version 00', () => {
    const ctx = parseTraceparent(`01-${TRACE_ID}-${SPAN_ID}-01-extra`);
    expect(ctx?.traceId).toBe(TRACE_ID);
    expect(
      parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01-extra`),
    ).toBeUndefined();
  });

  it('creates non-zero ids from the injected random source', () => {
    const ctx = createTraceContext({ randomBytes: sequenceRandomBytes() });
    expect(ctx.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(ctx.traceId).not.toBe('0'.repeat(32));
    expect(ctx.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(ctx.traceFlags).toBe(TRACE_FLAGS_SAMPLED);
    expect(parseTraceparent(formatTraceparent(ctx))).toEqual(ctx);
  });

  it('rejects an all-zero random source instead of emitting zero ids', () => {
    const zeros = (n: number) => new Uint8Array(n);
    expect(() =>
      createTraceContext({ randomBytes: zeros, sampled: false }),
    ).toThrow();
  });

  it('derives child spans in the same trace with a fresh span id', () => {
    const parent = `00-${TRACE_ID}-${SPAN_ID}-01`;
    const child = childTraceContext(parent, {
      randomBytes: sequenceRandomBytes(),
    });
    expect(child.traceId).toBe(TRACE_ID);
    expect(child.spanId).not.toBe(SPAN_ID);
    expect(child.traceFlags).toBe('01');
    // Invalid parent starts a fresh trace instead of reusing bad ids.
    const fresh = childTraceContext('not-a-traceparent', {
      randomBytes: sequenceRandomBytes(),
    });
    expect(fresh.traceId).not.toBe(TRACE_ID);
    expect(fresh.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('derives stable non-zero span and trace ids', () => {
    const first = deriveSpanId('step', 'plan_1', 'step_impl');
    const second = deriveSpanId('step', 'plan_1', 'step_impl');
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(first).not.toBe('0'.repeat(16));
    expect(deriveSpanId('step', 'plan_1', 'step_test')).not.toBe(first);
    const traceId = deriveTraceId('task_legacy');
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traceId).not.toBe('0'.repeat(32));
    expect(deriveTraceId('task_legacy')).toBe(traceId);
  });

  it('resolves the trace root from durable events or falls back deterministically', () => {
    const events = [
      { traceId: TRACE_ID, spanId: SPAN_ID },
      { traceId: TRACE_ID, spanId: '1111111111111111' },
    ];
    expect(resolveTraceRoot(events, 'task_1')).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      traceFlags: '01',
    });
    const legacy = resolveTraceRoot([], 'task_1');
    expect(legacy).toEqual(resolveTraceRoot([], 'task_1'));
    expect(legacy.traceId).toBe(deriveTraceId('task_1'));
    expect(legacy.spanId).toBe(deriveSpanId('task-root', 'task_1'));
  });
});
