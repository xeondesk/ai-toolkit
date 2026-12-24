import { classifyProviderError } from './errors';
import type {
  InstrumentModelOptions,
  ProviderInstrumentableModel,
  ProviderLifecycleDescriptor,
  ProviderTelemetryEvent,
} from './types';

type AnyFunction = (...args: any[]) => any;

function now(): number {
  return typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function wrapStream(
  stream: ReadableStream<unknown>,
  handlers: { onEnd: () => void; onError: (error: unknown) => void },
): ReadableStream<unknown> {
  const reader = stream.getReader();

  return new ReadableStream<unknown>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          handlers.onEnd();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        handlers.onError(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

/**
 * Wraps a V3 model so every `do*` call emits lifecycle telemetry
 * (`request` → `response` | `error`, plus `stream_start`/`stream_end` for
 * `doStream`) and provider errors are normalized before propagation.
 */
export function instrumentProviderModel<T extends ProviderInstrumentableModel>(
  model: T,
  descriptor: ProviderLifecycleDescriptor,
  options: InstrumentModelOptions,
): T {
  const traceparent = options.traceparent;

  const emit = (
    event: Omit<
      ProviderTelemetryEvent,
      'providerId' | 'modelId' | 'capability'
    >,
  ) => {
    if (options.telemetry == null) {
      return;
    }
    try {
      options.telemetry.emit({
        providerId: descriptor.id,
        modelId: model.modelId,
        capability: options.capability,
        ...event,
      });
    } catch {
      // Telemetry must never affect provider calls.
    }
  };

  const normalizeError = (error: unknown): unknown =>
    descriptor.mapError ? descriptor.mapError(error) : error;

  return new Proxy(model as ProviderInstrumentableModel, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (
        typeof property !== 'string' ||
        !property.startsWith('do') ||
        typeof value !== 'function'
      ) {
        return value;
      }

      return async (...args: any[]) => {
        const startedAt = now();
        emit({ phase: 'request', traceparent });

        try {
          const result = await (value as AnyFunction).apply(target, args);
          const durationMs = Math.round(now() - startedAt);
          emit({ phase: 'response', durationMs, traceparent });

          if (
            property === 'doStream' &&
            result != null &&
            typeof result === 'object' &&
            result.stream instanceof ReadableStream
          ) {
            emit({ phase: 'stream_start', durationMs, traceparent });
            const wrapped = wrapStream(result.stream, {
              onEnd: () =>
                emit({
                  phase: 'stream_end',
                  durationMs: Math.round(now() - startedAt),
                  traceparent,
                }),
              onError: error =>
                emit({
                  phase: 'error',
                  durationMs: Math.round(now() - startedAt),
                  error: classifyProviderError(error),
                  traceparent,
                }),
            });
            return { ...result, stream: wrapped };
          }

          return result;
        } catch (rawError) {
          const error = normalizeError(rawError);
          const classification = classifyProviderError(error);
          emit({
            phase: 'error',
            durationMs: Math.round(now() - startedAt),
            error: classification,
            statusCode: classification.statusCode,
            traceparent,
          });
          throw error;
        }
      };
    },
  }) as T;
}
