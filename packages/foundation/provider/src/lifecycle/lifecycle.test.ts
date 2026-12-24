import { describe, expect, it } from 'vitest';
import { APICallError } from '../errors/api-call-error';
import { InvalidArgumentError } from '../errors/invalid-argument-error';
import { InvalidResponseDataError } from '../errors/invalid-response-data-error';
import { LoadAPIKeyError } from '../errors/load-api-key-error';
import { NoSuchModelError } from '../errors/no-such-model-error';
import { ProviderAuthenticationError } from '../errors/provider-authentication-error';
import {
  classifyProviderError,
  createProviderLifecycle,
  createProviderRegistry,
  type ProviderLifecycleDescriptor,
  type ProviderTelemetryEvent,
} from './index';

const descriptor: ProviderLifecycleDescriptor = {
  id: 'acme',
  displayName: 'Acme AI',
  defaultBaseUrl: 'https://api.acme.test/v1',
  auth: {
    alternatives: [['ACME_API_KEY'], ['ACME_ACCESS_KEY', 'ACME_SECRET_KEY']],
    headers: credentials => ({
      authorization: `Bearer ${credentials.ACME_API_KEY ?? credentials.ACME_ACCESS_KEY}`,
    }),
    staticHeaders: { 'x-acme-version': '2026-01-01' },
  },
  models: [
    { id: 'acme-large', capability: 'language', features: ['streaming'] },
    { id: 'acme-embed', capability: 'embedding' },
    { id: 'acme-large', capability: 'image' },
  ],
  userAgentSuffix: 'ai-toolkit/acme/2.0.0',
};

function apiCallError(statusCode: number, isRetryable?: boolean) {
  return new APICallError({
    message: `HTTP ${statusCode}`,
    url: 'https://api.acme.test/v1/chat',
    requestBodyValues: {},
    statusCode,
    isRetryable,
  });
}

function createMockModel(handlers: {
  doGenerate?: (...args: any[]) => Promise<any>;
  doStream?: (...args: any[]) => Promise<any>;
}) {
  return {
    specificationVersion: 'v3',
    provider: 'acme',
    modelId: 'acme-large',
    ...handlers,
  } as any;
}

describe('provider lifecycle auth', () => {
  it('fails closed when no credential alternative is satisfied', () => {
    const lifecycle = createProviderLifecycle(descriptor);

    try {
      lifecycle.resolveAuth({ env: {} });
      expect.unreachable('resolveAuth should throw');
    } catch (error) {
      expect(ProviderAuthenticationError.isInstance(error)).toBe(true);
      const authError = error as ProviderAuthenticationError;
      expect(authError.providerId).toBe('acme');
      expect(authError.envVarAlternatives).toEqual([
        ['ACME_API_KEY'],
        ['ACME_ACCESS_KEY', 'ACME_SECRET_KEY'],
      ]);
      expect(authError.message).toContain('ACME_API_KEY');
      expect(authError.message).toContain('ACME_SECRET_KEY');
    }
  });

  it('treats empty strings as missing credentials', () => {
    const lifecycle = createProviderLifecycle(descriptor);
    expect(() =>
      lifecycle.resolveAuth({ env: { ACME_API_KEY: '' } }),
    ).toThrow(ProviderAuthenticationError);
  });

  it('resolves the first satisfied alternative', () => {
    const lifecycle = createProviderLifecycle(descriptor);

    const result = lifecycle.resolveAuth({
      env: { ACME_API_KEY: 'key-1', ACME_ACCESS_KEY: 'ak', ACME_SECRET_KEY: 'sk' },
    });

    expect(result.envVars).toEqual(['ACME_API_KEY']);
    expect(result.headers).toEqual({
      'x-acme-version': '2026-01-01',
      authorization: 'Bearer key-1',
    });
  });

  it('falls through to a multi-variable alternative', () => {
    const lifecycle = createProviderLifecycle(descriptor);

    const result = lifecycle.resolveAuth({
      env: { ACME_ACCESS_KEY: 'ak', ACME_SECRET_KEY: 'sk' },
    });

    expect(result.envVars).toEqual(['ACME_ACCESS_KEY', 'ACME_SECRET_KEY']);
    expect(result.headers.authorization).toBe('Bearer ak');
  });

  it('lets explicit credentials override the environment', () => {
    const lifecycle = createProviderLifecycle(descriptor);

    const result = lifecycle.resolveAuth({
      env: { ACME_API_KEY: 'from-env' },
      credentials: { ACME_API_KEY: 'from-config' },
    });

    expect(result.headers.authorization).toBe('Bearer from-config');
  });
});

describe('provider lifecycle request headers', () => {
  const lifecycle = createProviderLifecycle(descriptor);
  const credentials = { ACME_API_KEY: 'secret-key' };

  it('merges caller headers, auth headers, trace context, and user agent', () => {
    const headers = lifecycle.createRequestHeaders({
      credentials,
      headers: { 'x-request-id': 'req-1', 'user-agent': 'caller/1.0' },
      traceparent: '00-trace-span-01',
      userAgent: 'ai-toolkit/2.0.0',
    });

    expect(headers).toEqual({
      'x-request-id': 'req-1',
      'x-acme-version': '2026-01-01',
      authorization: 'Bearer secret-key',
      traceparent: '00-trace-span-01',
      'user-agent': 'caller/1.0 ai-toolkit/2.0.0 ai-toolkit/acme/2.0.0',
    });
  });

  it('does not let caller headers override auth or trace headers', () => {
    const headers = lifecycle.createRequestHeaders({
      credentials,
      headers: {
        authorization: 'Bearer spoofed',
        traceparent: '00-spoofed-spoofed-01',
      },
      traceparent: '00-real-real-01',
    });

    expect(headers.authorization).toBe('Bearer secret-key');
    expect(headers.traceparent).toBe('00-real-real-01');
  });
});

describe('classifyProviderError', () => {
  it('classifies authentication and rate-limit API errors', () => {
    expect(classifyProviderError(apiCallError(401))).toMatchObject({
      category: 'authentication',
      retryable: false,
      statusCode: 401,
    });
    expect(classifyProviderError(apiCallError(429))).toMatchObject({
      category: 'rate_limit',
      retryable: true,
      statusCode: 429,
    });
  });

  it('classifies server, timeout, and conflict status codes', () => {
    expect(classifyProviderError(apiCallError(503))).toMatchObject({
      category: 'server',
      retryable: true,
    });
    expect(classifyProviderError(apiCallError(408))).toMatchObject({
      category: 'timeout',
      retryable: true,
    });
    expect(classifyProviderError(apiCallError(409))).toMatchObject({
      category: 'conflict',
      retryable: true,
    });
  });

  it('respects provider retryability overrides', () => {
    expect(classifyProviderError(apiCallError(400))).toMatchObject({
      category: 'invalid_request',
      retryable: false,
    });
    expect(classifyProviderError(apiCallError(429, false))).toMatchObject({
      category: 'rate_limit',
      retryable: false,
    });
  });

  it('classifies aborts, timeouts, and network failures', () => {
    expect(
      classifyProviderError(new DOMException('The operation was aborted', 'AbortError')),
    ).toMatchObject({ category: 'aborted', retryable: false });

    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    expect(classifyProviderError(timeout)).toMatchObject({
      category: 'timeout',
      retryable: true,
    });

    const refused = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    expect(classifyProviderError(refused)).toMatchObject({
      category: 'network',
      retryable: true,
    });

    expect(classifyProviderError(new TypeError('fetch failed'))).toMatchObject({
      category: 'network',
      retryable: true,
    });
  });

  it('classifies AI TOOLKIT error types', () => {
    expect(classifyProviderError(new LoadAPIKeyError({ message: 'missing' }))).toMatchObject(
      { category: 'configuration', retryable: false },
    );
    expect(
      classifyProviderError(
        new InvalidArgumentError({ argument: 'x', message: 'bad' }),
      ),
    ).toMatchObject({ category: 'invalid_request', retryable: false });
    expect(
      classifyProviderError(new InvalidResponseDataError({ data: {} })),
    ).toMatchObject({ category: 'invalid_response', retryable: false });
  });

  it('falls back to unknown for unclassified errors', () => {
    expect(classifyProviderError(new Error('something else'))).toMatchObject({
      category: 'unknown',
      retryable: false,
      message: 'something else',
    });
  });
});

describe('instrumentProviderModel', () => {
  it('emits request/response telemetry with duration and trace context', async () => {
    const events: ProviderTelemetryEvent[] = [];
    const lifecycle = createProviderLifecycle(descriptor);
    const model = lifecycle.instrumentModel(
      createMockModel({
        doGenerate: async () => ({ content: [] }),
      }),
      {
        capability: 'language',
        telemetry: { emit: event => events.push(event) },
        traceparent: '00-trace-span-01',
      },
    );

    await model.doGenerate({} as any);

    expect(events.map(event => event.phase)).toEqual(['request', 'response']);
    for (const event of events) {
      expect(event.providerId).toBe('acme');
      expect(event.modelId).toBe('acme-large');
      expect(event.capability).toBe('language');
      expect(event.traceparent).toBe('00-trace-span-01');
    }
    expect(events[1]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('emits stream_start and stream_end when the stream is consumed', async () => {
    const events: ProviderTelemetryEvent[] = [];
    const lifecycle = createProviderLifecycle(descriptor);
    const model = lifecycle.instrumentModel(
      createMockModel({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-delta' });
              controller.close();
            },
          }),
        }),
      }),
      {
        capability: 'language',
        telemetry: { emit: event => events.push(event) },
      },
    );

    const result = await model.doStream({} as any);
    expect(events.map(event => event.phase)).toEqual([
      'request',
      'response',
      'stream_start',
    ]);

    const reader = result.stream.getReader();
    await reader.read();
    await reader.read();

    expect(events.map(event => event.phase)).toEqual([
      'request',
      'response',
      'stream_start',
      'stream_end',
    ]);
  });

  it('emits an error event with classification and rethrows', async () => {
    const events: ProviderTelemetryEvent[] = [];
    const lifecycle = createProviderLifecycle(descriptor);
    const failure = apiCallError(429);
    const model = lifecycle.instrumentModel(
      createMockModel({
        doGenerate: async () => {
          throw failure;
        },
      }),
      {
        capability: 'language',
        telemetry: { emit: event => events.push(event) },
      },
    );

    await expect(model.doGenerate({} as any)).rejects.toBe(failure);
    expect(events.map(event => event.phase)).toEqual(['request', 'error']);
    expect(events[1]?.error).toMatchObject({
      category: 'rate_limit',
      retryable: true,
      statusCode: 429,
    });
    expect(events[1]?.statusCode).toBe(429);
  });

  it('applies provider-specific error mapping before classification', async () => {
    const events: ProviderTelemetryEvent[] = [];
    const lifecycle = createProviderLifecycle({
      ...descriptor,
      mapError: error => new InvalidResponseDataError({ data: error }),
    });
    const model = lifecycle.instrumentModel(
      createMockModel({
        doGenerate: async () => {
          throw new Error('weird provider failure');
        },
      }),
      {
        capability: 'language',
        telemetry: { emit: event => events.push(event) },
      },
    );

    await expect(model.doGenerate({} as any)).rejects.toBeInstanceOf(
      InvalidResponseDataError,
    );
    expect(events[1]?.error?.category).toBe('invalid_response');
  });

  it('does not let a failing telemetry sink break provider calls', async () => {
    const lifecycle = createProviderLifecycle(descriptor);
    const model = lifecycle.instrumentModel(
      createMockModel({
        doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      }),
      {
        capability: 'language',
        telemetry: {
          emit() {
            throw new Error('sink offline');
          },
        },
      },
    );

    await expect(model.doGenerate({} as any)).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }],
    });
  });
});

describe('provider registry discovery', () => {
  it('registers descriptors and queries models by capability', () => {
    const registry = createProviderRegistry([descriptor]);

    expect(registry.get('acme')?.descriptor.id).toBe('acme');
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.list().map(item => item.id)).toEqual(['acme']);
    expect(registry.models('language')).toEqual([
      { providerId: 'acme', model: descriptor.models[0] },
    ]);
    expect(registry.models('embedding')).toHaveLength(1);
    expect(registry.models()).toHaveLength(3);
  });

  it('resolves a model descriptor and requires a capability for ambiguous ids', () => {
    const registry = createProviderRegistry([descriptor]);

    expect(registry.getModel('acme', 'acme-large', 'image').capability).toBe(
      'image',
    );
    expect(() => registry.getModel('acme', 'acme-large')).toThrow(
      InvalidArgumentError,
    );
  });

  it('fails closed for unknown providers and models', () => {
    const registry = createProviderRegistry([descriptor]);

    expect(() => registry.getModel('missing', 'acme-large')).toThrow(
      NoSuchModelError,
    );
    expect(() => registry.getModel('acme', 'missing', 'language')).toThrow(
      NoSuchModelError,
    );
  });

  it('rejects duplicate provider ids and duplicate model declarations', () => {
    const registry = createProviderRegistry();
    registry.register(descriptor);
    expect(() => registry.register(descriptor)).toThrow(InvalidArgumentError);

    expect(() =>
      registry.register({
        ...descriptor,
        id: 'dupes',
        models: [
          { id: 'same', capability: 'language' },
          { id: 'same', capability: 'language' },
        ],
      }),
    ).toThrow(InvalidArgumentError);
  });
});
