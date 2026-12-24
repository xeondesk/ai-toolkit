import type { EmbeddingModelV3 } from '../embedding-model/v3/embedding-model-v3';
import type { ImageModelV3 } from '../image-model/v3/image-model-v3';
import type { LanguageModelV3 } from '../language-model/v3/language-model-v3';
import type { RerankingModelV3 } from '../reranking-model/v3/reranking-model-v3';
import type { SpeechModelV3 } from '../speech-model/v3/speech-model-v3';
import type { TranscriptionModelV3 } from '../transcription-model/v3/transcription-model-v3';
import type { VideoModelV3 } from '../video-model/v3/video-model-v3';
import type { ProviderErrorClassification } from './errors';

export type ProviderModelCapability =
  | 'language'
  | 'embedding'
  | 'image'
  | 'speech'
  | 'transcription'
  | 'reranking'
  | 'video';

export const providerModelCapabilities: ReadonlyArray<ProviderModelCapability> = [
  'language',
  'embedding',
  'image',
  'speech',
  'transcription',
  'reranking',
  'video',
];

export type ProviderInstrumentableModel =
  | LanguageModelV3
  | EmbeddingModelV3
  | ImageModelV3
  | SpeechModelV3
  | TranscriptionModelV3
  | RerankingModelV3
  | VideoModelV3;

export interface ProviderModelDescriptor {
  id: string;
  capability: ProviderModelCapability;
  /** Capability tags declared by the provider, e.g. `streaming` or `tool-calling`. */
  features?: ReadonlyArray<string>;
}

export interface ProviderAuthSpec {
  /**
   * Credential requirements. Each entry lists environment variable names that
   * must all be set. Alternatives are checked in order and the first fully
   * satisfied one is used; when none is satisfied authentication fails closed.
   */
  alternatives: ReadonlyArray<ReadonlyArray<string>>;
  /** Maps resolved credential values (keyed by env var name) to request headers. */
  headers: (credentials: Record<string, string>) => Record<string, string>;
  /** Static headers applied with the auth headers, e.g. an API version header. */
  staticHeaders?: Record<string, string>;
}

export interface ProviderAuthResult {
  /** Environment variable names of the satisfied alternative. */
  envVars: Array<string>;
  /** Headers to attach to provider requests. */
  headers: Record<string, string>;
}

export interface ResolveProviderAuthOptions {
  /** Environment to resolve from. Defaults to `process.env` when available. */
  env?: Record<string, string | undefined>;
  /** Explicit credential values keyed by env var name; take precedence over `env`. */
  credentials?: Record<string, string | undefined>;
}

export interface ProviderRequestHeaderOptions extends ResolveProviderAuthOptions {
  /** Caller headers. Auth and trace headers are applied on top of these. */
  headers?: Record<string, string | undefined>;
  /** W3C trace context propagated to the provider. */
  traceparent?: string;
  /** User agent suffix appended to the request `user-agent` header. */
  userAgent?: string;
}

export type ProviderTelemetryPhase =
  | 'request'
  | 'response'
  | 'error'
  | 'stream_start'
  | 'stream_end';

export interface ProviderTelemetryEvent {
  providerId: string;
  modelId: string;
  capability: ProviderModelCapability;
  phase: ProviderTelemetryPhase;
  durationMs?: number;
  statusCode?: number;
  error?: ProviderErrorClassification;
  traceparent?: string;
}

export interface ProviderTelemetrySink {
  emit(event: ProviderTelemetryEvent): void;
}

export interface ProviderLifecycleDescriptor {
  /** Stable provider id, e.g. `openai`. */
  id: string;
  displayName: string;
  defaultBaseUrl?: string;
  auth: ProviderAuthSpec;
  /** Models exposed by the provider's V3 model factories (discovery). */
  models: ReadonlyArray<ProviderModelDescriptor>;
  /** Suffix appended to request user-agent headers, e.g. `ai-toolkit/openai/2.0.0`. */
  userAgentSuffix?: string;
  /** Provider-specific error normalization applied before classification. */
  mapError?: (error: unknown) => unknown;
}

export interface InstrumentModelOptions {
  capability: ProviderModelCapability;
  telemetry?: ProviderTelemetrySink;
  traceparent?: string;
}

export interface ProviderLifecycle {
  readonly descriptor: ProviderLifecycleDescriptor;
  resolveAuth(options?: ResolveProviderAuthOptions): ProviderAuthResult;
  createRequestHeaders(options?: ProviderRequestHeaderOptions): Record<string, string>;
  instrumentModel<T extends ProviderInstrumentableModel>(
    model: T,
    options: InstrumentModelOptions,
  ): T;
}

export interface ProviderModelEntry {
  providerId: string;
  model: ProviderModelDescriptor;
}

export interface ProviderRegistry {
  register(descriptor: ProviderLifecycleDescriptor): void;
  get(providerId: string): ProviderLifecycle | undefined;
  list(): Array<ProviderLifecycleDescriptor>;
  models(capability?: ProviderModelCapability): Array<ProviderModelEntry>;
  getModel(
    providerId: string,
    modelId: string,
    capability?: ProviderModelCapability,
  ): ProviderModelDescriptor;
}
