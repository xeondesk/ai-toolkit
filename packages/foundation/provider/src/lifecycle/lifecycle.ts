import { createProviderRequestHeaders, resolveProviderAuth } from './auth';
import { instrumentProviderModel } from './instrument';
import type {
  InstrumentModelOptions,
  ProviderInstrumentableModel,
  ProviderLifecycle,
  ProviderLifecycleDescriptor,
  ProviderRequestHeaderOptions,
  ResolveProviderAuthOptions,
} from './types';

/**
 * Creates the standard provider lifecycle for a descriptor: auth resolution,
 * request header mapping, model instrumentation (telemetry + error
 * normalization), and discovery metadata.
 */
export function createProviderLifecycle(
  descriptor: ProviderLifecycleDescriptor,
): ProviderLifecycle {
  return {
    descriptor,
    resolveAuth(options?: ResolveProviderAuthOptions) {
      return resolveProviderAuth(descriptor, options);
    },
    createRequestHeaders(options?: ProviderRequestHeaderOptions) {
      return createProviderRequestHeaders(descriptor, options);
    },
    instrumentModel<T extends ProviderInstrumentableModel>(
      model: T,
      options: InstrumentModelOptions,
    ): T {
      return instrumentProviderModel(model, descriptor, options);
    },
  };
}
