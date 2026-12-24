export { createProviderRequestHeaders, resolveProviderAuth } from './auth';
export { classifyProviderError } from './errors';
export type {
  ProviderErrorCategory,
  ProviderErrorClassification,
} from './errors';
export { instrumentProviderModel } from './instrument';
export { createProviderLifecycle } from './lifecycle';
export { createProviderRegistry } from './registry';
export { providerModelCapabilities } from './types';
export type {
  InstrumentModelOptions,
  ProviderAuthResult,
  ProviderAuthSpec,
  ProviderInstrumentableModel,
  ProviderLifecycle,
  ProviderLifecycleDescriptor,
  ProviderModelCapability,
  ProviderModelDescriptor,
  ProviderModelEntry,
  ProviderRegistry,
  ProviderRequestHeaderOptions,
  ProviderTelemetryEvent,
  ProviderTelemetryPhase,
  ProviderTelemetrySink,
  ResolveProviderAuthOptions,
} from './types';
