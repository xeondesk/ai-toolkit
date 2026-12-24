import type { RuntimeTarget } from '@ai-toolkit/runtime';

export type ModelCapability =
  | 'chat'
  | 'vision'
  | 'embedding'
  | 'speech'
  | 'audio'
  | 'reasoning'
  | 'image'
  | 'video'
  | 'reranker'
  | 'moderation'
  | 'ocr'
  | 'translation';

export type PricingTier = 'economy' | 'standard' | 'premium';

export const PRICING_TIER_ORDER: readonly PricingTier[] = [
  'economy',
  'standard',
  'premium',
];

/**
 * List pricing for a model. `input`/`output` are expressed in `currency` per
 * `unit`: per 1,000 tokens for `'token'` (matching
 * `@ai-toolkit/observability-cost`), per second, per image, or per request.
 */
export interface ModelPricing {
  readonly input?: number;
  readonly output?: number;
  readonly unit?: 'token' | 'character' | 'second' | 'image' | 'request';
  readonly currency?: string;
  readonly tier?: PricingTier;
}

export interface ModelCapabilityDescriptor {
  readonly id: string;
  readonly provider: string;
  readonly capabilities: readonly ModelCapability[];
  readonly runtimes: readonly RuntimeTarget[];
  readonly streaming: boolean;
  readonly toolCalling?: boolean;
  readonly structuredOutput?: boolean;
  readonly contextWindow?: number;
  readonly pricing?: ModelPricing;
  readonly status?: 'active' | 'deprecated' | 'preview';
}

export interface ModelCatalogFilter {
  readonly provider?: string;
  readonly capability?: ModelCapability;
  readonly runtime?: RuntimeTarget;
  readonly streaming?: boolean;
  readonly toolCalling?: boolean;
  readonly structuredOutput?: boolean;
  readonly minContextWindow?: number;
  readonly maxPricingTier?: PricingTier;
}

export interface ModelCatalog {
  get(modelId: string): ModelCapabilityDescriptor | undefined;
  list(filter?: ModelCatalogFilter): readonly ModelCapabilityDescriptor[];
  register(model: ModelCapabilityDescriptor): void;
}

function tierRank(tier: PricingTier): number {
  return PRICING_TIER_ORDER.indexOf(tier);
}

function withinTier(
  model: ModelCapabilityDescriptor,
  maxTier: PricingTier,
): boolean {
  const tier = model.pricing?.tier;
  if (!tier) return false;
  return tierRank(tier) <= tierRank(maxTier);
}

export function createModelCatalog(
  initial: readonly ModelCapabilityDescriptor[] = [],
): ModelCatalog {
  const models = new Map(initial.map(model => [model.id, model]));

  return {
    get: modelId => models.get(modelId),
    list: filter =>
      [...models.values()].filter(
        model =>
          (!filter?.provider || model.provider === filter.provider) &&
          (!filter?.capability ||
            model.capabilities.includes(filter.capability)) &&
          (!filter?.runtime || model.runtimes.includes(filter.runtime)) &&
          (filter?.streaming === undefined ||
            model.streaming === filter.streaming) &&
          (filter?.toolCalling === undefined ||
            model.toolCalling === filter.toolCalling) &&
          (filter?.structuredOutput === undefined ||
            model.structuredOutput === filter.structuredOutput) &&
          (filter?.minContextWindow === undefined ||
            (model.contextWindow ?? 0) >= filter.minContextWindow) &&
          (!filter?.maxPricingTier || withinTier(model, filter.maxPricingTier)),
      ),
    register: model => models.set(model.id, model),
  };
}

export type ProviderCapabilityProfile = {
  readonly provider: string;
  readonly capabilities: readonly ModelCapability[];
};

export const DEFAULT_PROVIDER_CAPABILITIES: readonly ProviderCapabilityProfile[] =
  [
    {
      provider: 'amazon-bedrock',
      capabilities: ['chat', 'embedding', 'image', 'reranker'],
    },
    { provider: 'anthropic', capabilities: ['chat'] },
    { provider: 'assemblyai', capabilities: ['speech'] },
    {
      provider: 'azure',
      capabilities: ['chat', 'embedding', 'image', 'speech'],
    },
    { provider: 'baseten', capabilities: ['chat', 'embedding'] },
    { provider: 'black-forest-labs', capabilities: ['image'] },
    { provider: 'bytedance', capabilities: [] },
    { provider: 'cerebras', capabilities: ['chat'] },
    { provider: 'cohere', capabilities: ['chat', 'embedding', 'reranker'] },
    { provider: 'deepgram', capabilities: ['speech'] },
    { provider: 'deepinfra', capabilities: ['chat', 'embedding', 'image'] },
    { provider: 'deepseek', capabilities: ['chat'] },
    { provider: 'elevenlabs', capabilities: ['speech'] },
    { provider: 'fal', capabilities: ['image', 'speech'] },
    { provider: 'fireworks', capabilities: ['chat', 'embedding', 'image'] },
    { provider: 'gladia', capabilities: ['speech'] },
    { provider: 'google', capabilities: ['chat', 'embedding', 'image'] },
    { provider: 'google-vertex', capabilities: ['chat', 'embedding', 'image'] },
    { provider: 'groq', capabilities: ['chat', 'speech'] },
    { provider: 'huggingface', capabilities: ['chat'] },
    { provider: 'hume', capabilities: ['speech'] },
    { provider: 'lmnt', capabilities: ['speech'] },
    { provider: 'luma', capabilities: ['image'] },
    { provider: 'mistral', capabilities: ['chat', 'embedding'] },
    {
      provider: 'openai',
      capabilities: ['chat', 'embedding', 'image', 'speech'],
    },
    {
      provider: 'openai-compatible',
      capabilities: ['chat', 'embedding', 'image'],
    },
    { provider: 'perplexity', capabilities: ['chat'] },
    { provider: 'prodia', capabilities: ['image'] },
    { provider: 'replicate', capabilities: [] },
    { provider: 'revai', capabilities: ['speech'] },
    {
      provider: 'togetherai',
      capabilities: ['chat', 'embedding', 'image', 'reranker'],
    },
    { provider: 'xai', capabilities: ['chat', 'image'] },
  ] as const;

/**
 * Built-in per-model descriptors (curated subset). Fields are conservative:
 * only capabilities/flags that are broadly supported are set. Pricing is
 * attached from {@link DEFAULT_MODEL_PRICING} so list prices live in one
 * auditable table.
 */
const BASE_MODEL_DESCRIPTORS: readonly ModelCapabilityDescriptor[] = [
  // OpenAI
  {
    id: 'openai/gpt-4o',
    provider: 'openai',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge', 'browser'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'openai/gpt-4o-mini',
    provider: 'openai',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge', 'browser'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'openai/o1',
    provider: 'openai',
    capabilities: ['chat', 'reasoning'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 200000,
    status: 'active',
  },
  {
    id: 'openai/o3-mini',
    provider: 'openai',
    capabilities: ['chat', 'reasoning'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 200000,
    status: 'active',
  },
  {
    id: 'openai/gpt-4.1',
    provider: 'openai',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge', 'browser'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 1047576,
    status: 'active',
  },
  {
    id: 'openai/text-embedding-3-large',
    provider: 'openai',
    capabilities: ['embedding'],
    runtimes: ['node', 'edge', 'browser'],
    streaming: false,
    status: 'active',
  },
  {
    id: 'openai/text-embedding-3-small',
    provider: 'openai',
    capabilities: ['embedding'],
    runtimes: ['node', 'edge', 'browser'],
    streaming: false,
    status: 'active',
  },
  {
    id: 'openai/dall-e-3',
    provider: 'openai',
    capabilities: ['image'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  {
    id: 'openai/whisper-1',
    provider: 'openai',
    capabilities: ['speech', 'audio'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  // Anthropic
  {
    id: 'anthropic/claude-sonnet-4-5',
    provider: 'anthropic',
    capabilities: ['chat', 'vision', 'reasoning'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 200000,
    status: 'active',
  },
  {
    id: 'anthropic/claude-3-5-haiku-latest',
    provider: 'anthropic',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 200000,
    status: 'active',
  },
  {
    id: 'anthropic/claude-opus-4-1',
    provider: 'anthropic',
    capabilities: ['chat', 'vision', 'reasoning'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 200000,
    status: 'active',
  },
  // Google
  {
    id: 'google/gemini-2.0-flash',
    provider: 'google',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 1000000,
    status: 'active',
  },
  {
    id: 'google/gemini-2.5-pro',
    provider: 'google',
    capabilities: ['chat', 'vision', 'reasoning'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 1000000,
    status: 'active',
  },
  {
    id: 'google/gemini-2.5-flash',
    provider: 'google',
    capabilities: ['chat', 'vision', 'reasoning'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 1000000,
    status: 'active',
  },
  {
    id: 'google/text-embedding-004',
    provider: 'google',
    capabilities: ['embedding'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  // Azure
  {
    id: 'azure/gpt-4o',
    provider: 'azure',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'azure/gpt-4o-mini',
    provider: 'azure',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'azure/text-embedding-3-large',
    provider: 'azure',
    capabilities: ['embedding'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  // Amazon Bedrock
  {
    id: 'amazon-bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0',
    provider: 'amazon-bedrock',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 200000,
    status: 'active',
  },
  {
    id: 'amazon-bedrock/amazon.titan-embed-text-v2:0',
    provider: 'amazon-bedrock',
    capabilities: ['embedding'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  // Mistral
  {
    id: 'mistral/mistral-large-latest',
    provider: 'mistral',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'mistral/mistral-small-latest',
    provider: 'mistral',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'mistral/mistral-embed',
    provider: 'mistral',
    capabilities: ['embedding'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  // Cohere
  {
    id: 'cohere/command-r-plus',
    provider: 'cohere',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'cohere/command-r',
    provider: 'cohere',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'cohere/embed-english-v3.0',
    provider: 'cohere',
    capabilities: ['embedding'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  {
    id: 'cohere/rerank-v3.5',
    provider: 'cohere',
    capabilities: ['reranker'],
    runtimes: ['node', 'edge'],
    streaming: false,
    status: 'active',
  },
  // xAI
  {
    id: 'xai/grok-2',
    provider: 'xai',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'xai/grok-2-vision',
    provider: 'xai',
    capabilities: ['chat', 'vision'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 32768,
    status: 'active',
  },
  // DeepSeek
  {
    id: 'deepseek/deepseek-chat',
    provider: 'deepseek',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'deepseek/deepseek-reasoner',
    provider: 'deepseek',
    capabilities: ['chat', 'reasoning'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: false,
    structuredOutput: false,
    contextWindow: 128000,
    status: 'active',
  },
  // Groq
  {
    id: 'groq/llama-3.3-70b-versatile',
    provider: 'groq',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
  {
    id: 'groq/llama-3.1-8b-instant',
    provider: 'groq',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 131072,
    status: 'active',
  },
  // Perplexity
  {
    id: 'perplexity/sonar-pro',
    provider: 'perplexity',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: false,
    structuredOutput: false,
    contextWindow: 200000,
    status: 'active',
  },
  {
    id: 'perplexity/sonar',
    provider: 'perplexity',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: false,
    structuredOutput: false,
    contextWindow: 128000,
    status: 'active',
  },
  // Fireworks
  {
    id: 'fireworks/accounts/fireworks/models/llama-v3p3-70b-instruct',
    provider: 'fireworks',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 131072,
    status: 'active',
  },
  // Together
  {
    id: 'togetherai/meta-llama/Meta-Llama-3.3-70B-Instruct-Turbo',
    provider: 'togetherai',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 131072,
    status: 'active',
  },
  // Cerebras
  {
    id: 'cerebras/llama3.3-70b',
    provider: 'cerebras',
    capabilities: ['chat'],
    runtimes: ['node', 'edge'],
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    contextWindow: 128000,
    status: 'active',
  },
] as const;

/**
 * Authoritative list pricing per model ID. Token prices are USD per 1,000
 * tokens (input/output); image, audio and request-priced models use their
 * native `unit`. `tier` is the coarse cost class used by policy filters.
 */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  // OpenAI
  'openai/gpt-4o': {
    input: 0.0025,
    output: 0.01,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'openai/gpt-4o-mini': {
    input: 0.00015,
    output: 0.0006,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'openai/o1': {
    input: 0.015,
    output: 0.06,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'openai/o3-mini': {
    input: 0.0011,
    output: 0.0044,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
  'openai/gpt-4.1': {
    input: 0.002,
    output: 0.008,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'openai/text-embedding-3-large': {
    input: 0.00013,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'openai/text-embedding-3-small': {
    input: 0.00002,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'openai/dall-e-3': {
    input: 0.04,
    unit: 'image',
    currency: 'USD',
    tier: 'standard',
  },
  'openai/whisper-1': {
    input: 0.0001,
    unit: 'second',
    currency: 'USD',
    tier: 'economy',
  },
  // Anthropic
  'anthropic/claude-sonnet-4-5': {
    input: 0.003,
    output: 0.015,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'anthropic/claude-3-5-haiku-latest': {
    input: 0.0008,
    output: 0.004,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'anthropic/claude-opus-4-1': {
    input: 0.015,
    output: 0.075,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  // Google
  'google/gemini-2.0-flash': {
    input: 0.0001,
    output: 0.0004,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'google/gemini-2.5-pro': {
    input: 0.00125,
    output: 0.01,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'google/gemini-2.5-flash': {
    input: 0.0003,
    output: 0.0025,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
  'google/text-embedding-004': {
    input: 0,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  // Azure
  'azure/gpt-4o': {
    input: 0.0025,
    output: 0.01,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'azure/gpt-4o-mini': {
    input: 0.00015,
    output: 0.0006,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'azure/text-embedding-3-large': {
    input: 0.00013,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  // Amazon Bedrock
  'amazon-bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0': {
    input: 0.003,
    output: 0.015,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'amazon-bedrock/amazon.titan-embed-text-v2:0': {
    input: 0.00002,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  // Mistral
  'mistral/mistral-large-latest': {
    input: 0.002,
    output: 0.006,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
  'mistral/mistral-small-latest': {
    input: 0.0002,
    output: 0.0006,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'mistral/mistral-embed': {
    input: 0.0001,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  // Cohere
  'cohere/command-r-plus': {
    input: 0.0025,
    output: 0.01,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'cohere/command-r': {
    input: 0.00015,
    output: 0.0006,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'cohere/embed-english-v3.0': {
    input: 0.0001,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'cohere/rerank-v3.5': {
    input: 0.002,
    unit: 'request',
    currency: 'USD',
    tier: 'economy',
  },
  // xAI
  'xai/grok-2': {
    input: 0.002,
    output: 0.01,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'xai/grok-2-vision': {
    input: 0.002,
    output: 0.01,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  // DeepSeek
  'deepseek/deepseek-chat': {
    input: 0.00027,
    output: 0.0011,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'deepseek/deepseek-reasoner': {
    input: 0.00055,
    output: 0.00219,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
  // Groq
  'groq/llama-3.3-70b-versatile': {
    input: 0.00059,
    output: 0.00079,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  'groq/llama-3.1-8b-instant': {
    input: 0.00005,
    output: 0.00008,
    unit: 'token',
    currency: 'USD',
    tier: 'economy',
  },
  // Perplexity
  'perplexity/sonar-pro': {
    input: 0.003,
    output: 0.015,
    unit: 'token',
    currency: 'USD',
    tier: 'premium',
  },
  'perplexity/sonar': {
    input: 0.001,
    output: 0.001,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
  // Fireworks
  'fireworks/accounts/fireworks/models/llama-v3p3-70b-instruct': {
    input: 0.0009,
    output: 0.0009,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
  // Together
  'togetherai/meta-llama/Meta-Llama-3.3-70B-Instruct-Turbo': {
    input: 0.00088,
    output: 0.00088,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
  // Cerebras
  'cerebras/llama3.3-70b': {
    input: 0.00085,
    output: 0.0012,
    unit: 'token',
    currency: 'USD',
    tier: 'standard',
  },
};

export const DEFAULT_MODEL_DESCRIPTORS: readonly ModelCapabilityDescriptor[] =
  BASE_MODEL_DESCRIPTORS.map(model => ({
    ...model,
    pricing: model.pricing ?? DEFAULT_MODEL_PRICING[model.id],
  }));

export function registerModelDescriptors(
  catalog: ModelCatalog,
  descriptors: readonly ModelCapabilityDescriptor[],
): ModelCatalog {
  for (const descriptor of descriptors) catalog.register(descriptor);
  return catalog;
}

export function createDefaultModelCatalog(): ModelCatalog {
  return createModelCatalog(DEFAULT_MODEL_DESCRIPTORS);
}

export function getProviderCapabilities(
  provider: string,
): readonly ModelCapability[] | undefined {
  return DEFAULT_PROVIDER_CAPABILITIES.find(
    profile => profile.provider === provider,
  )?.capabilities;
}

export function supportsCapability(
  catalog: ModelCatalog,
  modelId: string,
  capability: ModelCapability,
): boolean {
  const model = catalog.get(modelId);
  return model?.capabilities.includes(capability) ?? false;
}

export function listModelsForProvider(
  catalog: ModelCatalog,
  provider: string,
): readonly ModelCapabilityDescriptor[] {
  return catalog.list({ provider });
}

/** Requirements a model must satisfy to serve a request. */
export interface ModelRequirements {
  readonly capability: ModelCapability;
  readonly runtime?: RuntimeTarget;
  readonly requireStreaming?: boolean;
  readonly requireToolCalling?: boolean;
  readonly requireStructuredOutput?: boolean;
  readonly minContextWindow?: number;
  readonly allowedProviders?: readonly string[];
  readonly deniedProviders?: readonly string[];
  readonly maxPricingTier?: PricingTier;
  /** When true, models without pricing metadata are rejected. */
  readonly requirePricing?: boolean;
  /** When true, `deprecated` models are eligible (default: excluded). */
  readonly includeDeprecated?: boolean;
}

/** Strategy used to rank eligible models. Defaults to catalog order. */
export type ModelPreference =
  | 'ordered'
  | 'cheapest'
  | 'largest-context'
  | 'highest-tier';

export interface ModelMatch {
  readonly model: ModelCapabilityDescriptor;
  /** Short, human-readable reasons the model satisfied the requirements. */
  readonly reasons: readonly string[];
}

export interface SelectModelsOptions {
  readonly preference?: ModelPreference;
  readonly limit?: number;
}

/**
 * Return rejection reasons for a model against requirements. An empty array
 * means the model is eligible. Exclusions are reported explicitly so callers
 * can explain why a candidate was skipped (fail-closed).
 */
export function modelRejectionReasons(
  model: ModelCapabilityDescriptor,
  requirements: ModelRequirements,
): string[] {
  const reasons: string[] = [];
  if (!model.capabilities.includes(requirements.capability)) {
    reasons.push(`missing capability "${requirements.capability}"`);
  }
  if (requirements.runtime && !model.runtimes.includes(requirements.runtime)) {
    reasons.push(`unsupported runtime "${requirements.runtime}"`);
  }
  if (requirements.requireStreaming && !model.streaming) {
    reasons.push('streaming not supported');
  }
  if (requirements.requireToolCalling && !model.toolCalling) {
    reasons.push('tool calling not supported');
  }
  if (requirements.requireStructuredOutput && !model.structuredOutput) {
    reasons.push('structured output not supported');
  }
  if (
    requirements.minContextWindow !== undefined &&
    (model.contextWindow ?? 0) < requirements.minContextWindow
  ) {
    reasons.push(
      `context window ${model.contextWindow ?? 0} < ${requirements.minContextWindow}`,
    );
  }
  if (
    requirements.allowedProviders &&
    !requirements.allowedProviders.includes(model.provider)
  ) {
    reasons.push(`provider "${model.provider}" not in allowlist`);
  }
  if (requirements.deniedProviders?.includes(model.provider)) {
    reasons.push(`provider "${model.provider}" is denylisted`);
  }
  if (
    requirements.maxPricingTier &&
    !withinTier(model, requirements.maxPricingTier)
  ) {
    reasons.push(
      `pricing tier "${model.pricing?.tier ?? 'unknown'}" exceeds "${requirements.maxPricingTier}"`,
    );
  }
  if (requirements.requirePricing && !model.pricing) {
    reasons.push('missing pricing metadata');
  }
  if (!requirements.includeDeprecated && model.status === 'deprecated') {
    reasons.push('model is deprecated');
  }
  return reasons;
}

function compareIds(
  a: ModelCapabilityDescriptor,
  b: ModelCapabilityDescriptor,
) {
  return a.id.localeCompare(b.id);
}

function compareCost(
  a: ModelCapabilityDescriptor,
  b: ModelCapabilityDescriptor,
): number {
  const aInput = a.pricing?.input ?? Number.POSITIVE_INFINITY;
  const bInput = b.pricing?.input ?? Number.POSITIVE_INFINITY;
  if (aInput !== bInput) return aInput - bInput;
  const aOutput = a.pricing?.output ?? Number.POSITIVE_INFINITY;
  const bOutput = b.pricing?.output ?? Number.POSITIVE_INFINITY;
  if (aOutput !== bOutput) return aOutput - bOutput;
  return compareIds(a, b);
}

function matchReasons(model: ModelCapabilityDescriptor): string[] {
  const reasons = [`capability:${model.capabilities.join(',')}`];
  if (model.pricing?.tier) reasons.push(`pricing-tier:${model.pricing.tier}`);
  if (model.contextWindow !== undefined) {
    reasons.push(`context-window:${model.contextWindow}`);
  }
  return reasons;
}

/**
 * Select the models that satisfy `requirements`, ranked by `preference`.
 * Pure and deterministic: equal ranks fall back to model ID ordering.
 */
export function selectModels(
  catalog: ModelCatalog,
  requirements: ModelRequirements,
  options: SelectModelsOptions = {},
): readonly ModelMatch[] {
  const preference = options.preference ?? 'ordered';
  const eligible = catalog
    .list({
      capability: requirements.capability,
      runtime: requirements.runtime,
    })
    .filter(model => modelRejectionReasons(model, requirements).length === 0);

  const ranked = [...eligible];
  if (preference === 'cheapest') {
    ranked.sort(compareCost);
  } else if (preference === 'largest-context') {
    ranked.sort((a, b) => {
      const diff = (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
      return diff !== 0 ? diff : compareCost(a, b);
    });
  } else if (preference === 'highest-tier') {
    ranked.sort((a, b) => {
      const aTier = a.pricing?.tier ? tierRank(a.pricing.tier) : -1;
      const bTier = b.pricing?.tier ? tierRank(b.pricing.tier) : -1;
      if (aTier !== bTier) return bTier - aTier;
      const context = (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
      return context !== 0 ? context : compareIds(a, b);
    });
  }

  const limited =
    options.limit !== undefined ? ranked.slice(0, options.limit) : ranked;
  return limited.map(model => ({
    model,
    reasons: matchReasons(model),
  }));
}

/**
 * Estimate cost for a single call using list pricing. Token-priced models use
 * per-1k input/output prices; other units price against `input` only. Returns
 * `undefined` when the model has no usable pricing (never guesses $0).
 */
export function estimateModelCost(
  model: ModelCapabilityDescriptor,
  usage: { readonly inputTokens?: number; readonly outputTokens?: number },
): number | undefined {
  const pricing = model.pricing;
  if (!pricing) return undefined;
  const unit = pricing.unit ?? 'token';
  if (unit === 'token') {
    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    const input = ((pricing.input ?? 0) / 1000) * inputTokens;
    const output = ((pricing.output ?? 0) / 1000) * outputTokens;
    return input + output;
  }
  return pricing.input;
}
