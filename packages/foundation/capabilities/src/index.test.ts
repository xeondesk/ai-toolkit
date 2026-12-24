import { describe, expect, it } from 'vitest';
import {
  createDefaultModelCatalog,
  createModelCatalog,
  estimateModelCost,
  getProviderCapabilities,
  listModelsForProvider,
  modelRejectionReasons,
  PRICING_TIER_ORDER,
  registerModelDescriptors,
  selectModels,
  supportsCapability,
  DEFAULT_MODEL_DESCRIPTORS,
  DEFAULT_MODEL_PRICING,
  DEFAULT_PROVIDER_CAPABILITIES,
} from './index';

describe('capabilities', () => {
  it('createModelCatalog registers and lists models', () => {
    const catalog = createModelCatalog([
      {
        id: 'test/model-1',
        provider: 'test',
        capabilities: ['chat'],
        runtimes: ['node'],
        streaming: true,
      },
    ]);
    expect(catalog.get('test/model-1')?.id).toBe('test/model-1');
    expect(catalog.list({ provider: 'test' })).toHaveLength(1);
    expect(catalog.list({ capability: 'chat' })).toHaveLength(1);
  });

  it('registerModelDescriptors adds multiple descriptors', () => {
    const catalog = createModelCatalog();
    registerModelDescriptors(catalog, [
      {
        id: 'a',
        provider: 'p',
        capabilities: ['chat'],
        runtimes: ['node'],
        streaming: true,
      },
      {
        id: 'b',
        provider: 'p',
        capabilities: ['embedding'],
        runtimes: ['node'],
        streaming: false,
      },
    ]);
    expect(catalog.list()).toHaveLength(2);
  });

  it('createDefaultModelCatalog includes known models', () => {
    const catalog = createDefaultModelCatalog();
    expect(catalog.get('openai/gpt-4o')).toBeTruthy();
    expect(catalog.get('anthropic/claude-sonnet-4-5')).toBeTruthy();
    expect(catalog.list({ provider: 'openai' }).length).toBeGreaterThan(0);
  });

  it('getProviderCapabilities returns known profiles', () => {
    expect(getProviderCapabilities('openai')).toContain('chat');
    expect(getProviderCapabilities('openai')).toContain('embedding');
    expect(getProviderCapabilities('unknown')).toBeUndefined();
  });

  it('supportsCapability checks model capabilities', () => {
    const catalog = createDefaultModelCatalog();
    expect(supportsCapability(catalog, 'openai/gpt-4o', 'chat')).toBe(true);
    expect(supportsCapability(catalog, 'openai/gpt-4o', 'embedding')).toBe(
      false,
    );
  });

  it('listModelsForProvider filters by provider', () => {
    const catalog = createDefaultModelCatalog();
    const openaiModels = listModelsForProvider(catalog, 'openai');
    expect(openaiModels.length).toBeGreaterThan(0);
    expect(openaiModels.every(m => m.provider === 'openai')).toBe(true);
  });

  it('DEFAULT_MODEL_DESCRIPTORS is non-empty and well-formed', () => {
    expect(DEFAULT_MODEL_DESCRIPTORS.length).toBeGreaterThan(0);
    for (const d of DEFAULT_MODEL_DESCRIPTORS) {
      expect(d.id).toMatch(/^.+\/.+$/);
      expect(d.provider).toBeTruthy();
      expect(Array.isArray(d.capabilities)).toBe(true);
      expect(Array.isArray(d.runtimes)).toBe(true);
      expect(typeof d.streaming).toBe('boolean');
    }
  });

  it('DEFAULT_PROVIDER_CAPABILITIES covers all providers in descriptors', () => {
    const providersInDescriptors = new Set(
      DEFAULT_MODEL_DESCRIPTORS.map(d => d.provider),
    );
    for (const provider of providersInDescriptors) {
      const profile = DEFAULT_PROVIDER_CAPABILITIES.find(
        p => p.provider === provider,
      );
      expect(profile).toBeTruthy();
      expect(profile?.capabilities.length).toBeGreaterThan(0);
    }
  });

  it('DEFAULT_MODEL_DESCRIPTORS carry pricing with a valid tier', () => {
    for (const descriptor of DEFAULT_MODEL_DESCRIPTORS) {
      expect(descriptor.pricing).toBeTruthy();
      expect(descriptor.pricing?.tier).toBeDefined();
      expect(PRICING_TIER_ORDER).toContain(descriptor.pricing?.tier);
      expect(descriptor.pricing?.currency).toBe('USD');
      expect(descriptor.pricing?.unit).toBeDefined();
      expect(Object.keys(DEFAULT_MODEL_PRICING)).toContain(descriptor.id);
    }
  });

  it('chat descriptors expose context window, streaming, tool and structured output detail', () => {
    const chatModels = createDefaultModelCatalog().list({ capability: 'chat' });
    expect(chatModels.length).toBeGreaterThan(0);
    for (const model of chatModels) {
      expect(model.contextWindow).toBeGreaterThan(0);
      expect(typeof model.streaming).toBe('boolean');
      expect(typeof model.toolCalling).toBe('boolean');
      expect(typeof model.structuredOutput).toBe('boolean');
    }
  });

  it('catalog.list filters by feature flags, context window and pricing tier', () => {
    const catalog = createDefaultModelCatalog();
    const expensive = catalog.list({ maxPricingTier: 'economy' });
    expect(expensive.length).toBeGreaterThan(0);
    expect(expensive.every(model => model.pricing?.tier === 'economy')).toBe(
      true,
    );

    const largeContext = catalog.list({ minContextWindow: 1_000_000 });
    expect(largeContext.length).toBeGreaterThan(0);
    expect(
      largeContext.every(model => (model.contextWindow ?? 0) >= 1_000_000),
    ).toBe(true);

    const toolModels = catalog.list({ toolCalling: true });
    expect(toolModels.length).toBeGreaterThan(0);
    expect(toolModels.every(model => model.toolCalling === true)).toBe(true);

    const nonStreaming = catalog.list({ streaming: false });
    expect(nonStreaming.length).toBeGreaterThan(0);
    expect(nonStreaming.every(model => model.streaming === false)).toBe(true);
  });
});

describe('model selection', () => {
  it('selects eligible models and reports rejection reasons', () => {
    const catalog = createDefaultModelCatalog();
    const cheapModel = catalog.get('openai/gpt-4o-mini')!;
    expect(modelRejectionReasons(cheapModel, { capability: 'chat' })).toEqual(
      [],
    );
    const reasons = modelRejectionReasons(cheapModel, {
      capability: 'embedding',
      requireToolCalling: true,
      minContextWindow: 1_000_000,
    });
    expect(reasons).toContain('missing capability "embedding"');
    expect(reasons).toContain('context window 128000 < 1000000');
  });

  it('rejects disallowed, denied and over-tier providers', () => {
    const catalog = createDefaultModelCatalog();
    const matches = selectModels(catalog, {
      capability: 'chat',
      allowedProviders: ['openai', 'anthropic'],
      deniedProviders: ['anthropic'],
      maxPricingTier: 'economy',
    });
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) {
      expect(match.model.provider).toBe('openai');
      expect(match.model.pricing?.tier).toBe('economy');
    }
  });

  it('requires tool calling, structured output and streaming when demanded', () => {
    const catalog = createDefaultModelCatalog();
    const matches = selectModels(catalog, {
      capability: 'chat',
      requireStreaming: true,
      requireToolCalling: true,
      requireStructuredOutput: true,
      allowedProviders: ['openai'],
      maxPricingTier: 'economy',
    });
    expect(matches.map(m => m.model.id)).toEqual(['openai/gpt-4o-mini']);
  });

  it('excludes deprecated models unless explicitly included', () => {
    const catalog = createModelCatalog([
      {
        id: 'p/active',
        provider: 'p',
        capabilities: ['chat'],
        runtimes: ['node'],
        streaming: true,
        status: 'active',
      },
      {
        id: 'p/legacy',
        provider: 'p',
        capabilities: ['chat'],
        runtimes: ['node'],
        streaming: true,
        status: 'deprecated',
      },
    ]);
    expect(
      selectModels(catalog, { capability: 'chat' }).map(m => m.model.id),
    ).toEqual(['p/active']);
    expect(
      selectModels(catalog, {
        capability: 'chat',
        includeDeprecated: true,
      }).map(m => m.model.id),
    ).toEqual(['p/active', 'p/legacy']);
  });

  it('ranks by cheapest, largest context and highest tier deterministically', () => {
    const catalog = createDefaultModelCatalog();
    const base = {
      capability: 'chat' as const,
      allowedProviders: ['openai'],
    };
    const cheapest = selectModels(catalog, base, { preference: 'cheapest' });
    expect(cheapest[0].model.id).toBe('openai/gpt-4o-mini');

    const largest = selectModels(catalog, base, {
      preference: 'largest-context',
    });
    expect(largest[0].model.id).toBe('openai/gpt-4.1');

    const highest = selectModels(catalog, base, { preference: 'highest-tier' });
    expect(highest[0].model.pricing?.tier).toBe('premium');

    const limited = selectModels(catalog, base, { limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it('requires pricing metadata when asked and never guesses cost', () => {
    const catalog = createModelCatalog([
      {
        id: 'p/no-price',
        provider: 'p',
        capabilities: ['chat'],
        runtimes: ['node'],
        streaming: true,
      },
    ]);
    expect(
      selectModels(catalog, { capability: 'chat', requirePricing: true }),
    ).toHaveLength(0);
    expect(
      estimateModelCost(catalog.get('p/no-price')!, { inputTokens: 10 }),
    ).toBeUndefined();

    const priced = createDefaultModelCatalog().get('openai/gpt-4o-mini')!;
    expect(
      estimateModelCost(priced, { inputTokens: 1000, outputTokens: 1000 }),
    ).toBeCloseTo(0.00075, 8);
  });
});
