/**
 * W3C Trace Context (`traceparent`) helpers shared across the control plane,
 * worker, agent runtime, gateway and provider boundaries. Trace identifiers
 * are correlation ids rather than secrets, but they are still drawn from a
 * CSPRNG so traces cannot be guessed or collided across runs.
 */

export const TRACE_FLAGS_SAMPLED = '01';
export const TRACE_FLAGS_UNSAMPLED = '00';

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: string;
}

/** Injectable byte source so trace ids are deterministic in tests. */
export type TraceRandomBytes = (byteLength: number) => Uint8Array;

export interface TraceContextOptions {
  sampled?: boolean;
  randomBytes?: TraceRandomBytes;
}

const TRACEPARENT_V0 = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const TRACEPARENT_FUTURE =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.+)?$/;
const HEX_32 = /^[0-9a-f]{32}$/;
const HEX_16 = /^[0-9a-f]{16}$/;
const HEX_2 = /^[0-9a-f]{2}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

export function isValidTraceId(value: unknown): value is string {
  return (
    typeof value === 'string' && HEX_32.test(value) && value !== ZERO_TRACE_ID
  );
}

export function isValidSpanId(value: unknown): value is string {
  return (
    typeof value === 'string' && HEX_16.test(value) && value !== ZERO_SPAN_ID
  );
}

export function isValidTraceFlags(value: unknown): value is string {
  return typeof value === 'string' && HEX_2.test(value);
}

function normalized(ctx: TraceContext): TraceContext | undefined {
  if (
    !isValidTraceId(ctx.traceId) ||
    !isValidSpanId(ctx.spanId) ||
    !isValidTraceFlags(ctx.traceFlags)
  ) {
    return undefined;
  }
  return ctx;
}

/**
 * Parses a W3C `traceparent` header value. Version `00` must use the exact
 * 55-character layout; future versions may append fields but `ff` is invalid.
 * Returns `undefined` for malformed, uppercase, all-zero or unknown-version
 * values (callers fail closed by treating the trace as absent).
 */
export function parseTraceparent(value: unknown): TraceContext | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const v0 = TRACEPARENT_V0.exec(trimmed);
  if (v0) {
    return normalized({
      traceId: v0[1]!,
      spanId: v0[2]!,
      traceFlags: v0[3]!,
    });
  }
  const future = TRACEPARENT_FUTURE.exec(trimmed);
  if (!future) return undefined;
  if (future[1] === '00' || future[1] === 'ff') return undefined;
  return normalized({
    traceId: future[2]!,
    spanId: future[3]!,
    traceFlags: future[4]!,
  });
}

/** Formats a trace context as a W3C `traceparent` header value. */
export function formatTraceparent(ctx: TraceContext): string {
  if (!normalized(ctx)) {
    throw new Error('invalid trace context: expected lowercase W3C ids');
  }
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

function defaultRandomBytes(byteLength: number): Uint8Array {
  const source = (
    globalThis as {
      crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
    }
  ).crypto;
  if (!source?.getRandomValues) {
    throw new Error(
      'trace context requires globalThis.crypto.getRandomValues for random ids',
    );
  }
  const bytes = new Uint8Array(byteLength);
  source.getRandomValues(bytes);
  return bytes;
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function randomHex(
  byteLength: number,
  valid: (hex: string) => boolean,
  randomBytes: TraceRandomBytes,
): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const hex = toHex(randomBytes(byteLength));
    if (valid(hex)) return hex;
  }
  throw new Error('could not generate a valid trace identifier');
}

/** Creates a new root trace context (new trace id + root span id). */
export function createTraceContext(
  options: TraceContextOptions = {},
): TraceContext {
  const randomBytes = options.randomBytes ?? defaultRandomBytes;
  return {
    traceId: randomHex(16, isValidTraceId, randomBytes),
    spanId: randomHex(8, isValidSpanId, randomBytes),
    traceFlags:
      options.sampled === false ? TRACE_FLAGS_UNSAMPLED : TRACE_FLAGS_SAMPLED,
  };
}

/**
 * Creates a child span in the parent's trace. An absent or malformed parent
 * starts a new trace (never reuses an invalid id); the optional `sampled`
 * flag overrides the inherited trace flags.
 */
export function childTraceContext(
  parent: string | TraceContext | undefined,
  options: TraceContextOptions = {},
): TraceContext {
  const parsed =
    typeof parent === 'string' || parent === undefined
      ? parseTraceparent(parent)
      : normalized(parent);
  if (!parsed) return createTraceContext(options);
  const randomBytes = options.randomBytes ?? defaultRandomBytes;
  return {
    traceId: parsed.traceId,
    spanId: randomHex(8, isValidSpanId, randomBytes),
    traceFlags:
      options.sampled === undefined
        ? parsed.traceFlags
        : options.sampled
          ? TRACE_FLAGS_SAMPLED
          : TRACE_FLAGS_UNSAMPLED,
  };
}

function fnv1a(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Deterministic 16-hex span id derived from span coordinates. Used for
 * canonical trace spans (plan/step/agent-run/check) so the worker and the
 * control plane derive the same ids without sharing random state. These ids
 * are correlation labels, not security tokens.
 */
export function deriveSpanId(
  ...parts: Array<string | number | undefined>
): string {
  const key = parts
    .map(part => (part === undefined ? '' : String(part)))
    .join('\u001f');
  let id = `${fnv1a(key, 0x811c9dc5)}${fnv1a(key, 0x9e3779b9)}`;
  if (id === ZERO_SPAN_ID) id = '0000000000000001';
  return id;
}

/** Deterministic 32-hex trace id derived from a seed (legacy records only). */
export function deriveTraceId(seed: string): string {
  let id =
    `${fnv1a(seed, 0x243f6a88)}` +
    `${fnv1a(seed, 0x85a308d3)}` +
    `${fnv1a(seed, 0x13198a2e)}` +
    `${fnv1a(seed, 0x03707344)}`;
  if (id === ZERO_TRACE_ID) id = '00000000000000000000000000000001';
  return id;
}

/**
 * Resolves the task's root trace context from its durable event log: the
 * first event carrying a valid `traceId` + `spanId` is the submitted root
 * span. Legacy tasks created before trace propagation get a deterministic
 * trace derived from `seed` (the task id) so the trace stays stable.
 */
export function resolveTraceRoot(
  events: ReadonlyArray<{ traceId?: string; spanId?: string }>,
  seed: string,
): TraceContext {
  for (const event of events) {
    if (isValidTraceId(event.traceId) && isValidSpanId(event.spanId)) {
      return {
        traceId: event.traceId,
        spanId: event.spanId,
        traceFlags: TRACE_FLAGS_SAMPLED,
      };
    }
  }
  return {
    traceId: deriveTraceId(seed),
    spanId: deriveSpanId('task-root', seed),
    traceFlags: TRACE_FLAGS_SAMPLED,
  };
}
