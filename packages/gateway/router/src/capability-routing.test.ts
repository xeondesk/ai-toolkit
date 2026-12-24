import {
  createDefaultModelCatalog,
  createModelCatalog,
  type ModelCapabilityDescriptor,
} from '@ai-toolkit/capabilities';
import { describe, expect, it } from 'vitest';
import {
  resolveCapabilityRoute,
  type CapabilityRoutingPolicy,
} from './capability-routing';

const catalog = createDefaultModelCatalog();

describe('resolveCapabilityRoute', () => {
  it('picks the cheapest eligible chat model within allowed providers', () => {
    const policy: CapabilityRoutingPolicy = {
      allowedProviders: ['openai', 'anthropic'],
      preference: 'cheapest',
      maxCandidates: 2,
      retryBudget: 2,
    };
    const decision = resolveCapabilityRoute(
      { capability: 'chat' },
      policy,
      catalog,
    );
    expect(decision).toBeDefined();
    expect(decision?.models[0].id).toBe('openai/gpt-4o-mini');
    expect(decision?.candidates[0]).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
    });
    expect(decision?.candidates).toHaveLength(2);
    expect(decision?.attemptsRemaining).toBe(2);
    expect(decision?.reason).toContain('strategy cheapest');
  });

  it('strips the provider prefix from catalog IDs for provider routes', () => {
    const policy: CapabilityRoutingPolicy = {
      allowedProviders: ['amazon-bedrock'],
      preference: 'ordered',
    };
    const decision = resolveCapabilityRoute(
      { capability: 'embedding' },
      policy,
      catalog,
    );
    expect(decision?.candidates[0]).toEqual({
      provider: 'amazon-bedrock',
      model: 'amazon.titan-embed-text-v2:0',
    });
  });

  it('fails closed when no model satisfies the policy', () => {
    expect(
      resolveCapabilityRoute(
        { capability: 'chat' },
        { allowedProviders: ['perplexity'], requireToolCalling: true },
        catalog,
      ),
    ).toBeUndefined();
  });

  it('excludes denied providers even when the provider is preferred', () => {
    expect(
      resolveCapabilityRoute(
        { capability: 'chat', provider: 'openai' },
        { deniedProviders: ['openai'] },
        catalog,
      ),
    ).toBeUndefined();
    expect(
      resolveCapabilityRoute(
        { capability: 'chat', provider: 'azure' },
        { allowedProviders: ['openai'] },
        catalog,
      ),
    ).toBeUndefined();
  });

  it('restricts provider-preferenced requests to that provider', () => {
    const decision = resolveCapabilityRoute(
      { capability: 'chat', provider: 'anthropic' },
      { preference: 'cheapest', allowedProviders: ['openai', 'anthropic'] },
      catalog,
    );
    expect(decision).toBeDefined();
    expect(decision?.candidates.every(c => c.provider === 'anthropic')).toBe(
      true,
    );
  });

  it('enforces feature requirements from policy and request', () => {
    const decision = resolveCapabilityRoute(
      {
        capability: 'chat',
        requirements: {
          requireStreaming: true,
          requireToolCalling: true,
          requireStructuredOutput: true,
        },
      },
      {
        allowedProviders: ['openai'],
        maxPricingTier: 'economy',
        preference: 'cheapest',
      },
      catalog,
    );
    expect(decision?.models.map(m => m.id)).toEqual(['openai/gpt-4o-mini']);
  });

  it('requires a minimum context window and bounded pricing tier', () => {
    const decision = resolveCapabilityRoute(
      { capability: 'chat' },
      {
        allowedProviders: ['openai'],
        minContextWindow: 1_000_000,
        maxPricingTier: 'premium',
        preference: 'cheapest',
      },
      catalog,
    );
    expect(decision?.models.map(m => m.id)).toEqual(['openai/gpt-4.1']);

    expect(
      resolveCapabilityRoute(
        { capability: 'chat' },
        { allowedProviders: ['openai'], minContextWindow: 10_000_000 },
        catalog,
      ),
    ).toBeUndefined();
  });

  it('request requirements can only tighten policy', () => {
    // Policy allows up to premium; request asks for economy -> economy only.
    const tightened = resolveCapabilityRoute(
      {
        capability: 'chat',
        requirements: { maxPricingTier: 'economy' },
      },
      { allowedProviders: ['openai'], maxPricingTier: 'premium' },
      catalog,
    );
    expect(tightened?.models.every(m => m.pricing?.tier === 'economy')).toBe(
      true,
    );

    // Policy caps at economy; request asks for premium -> still economy only.
    const notLoosened = resolveCapabilityRoute(
      {
        capability: 'chat',
        requirements: { maxPricingTier: 'premium' },
      },
      { allowedProviders: ['openai'], maxPricingTier: 'economy' },
      catalog,
    );
    expect(notLoosened?.models.every(m => m.pricing?.tier === 'economy')).toBe(
      true,
    );
  });

  it('validates explicit model overrides against the catalog and policy', () => {
    const decision = resolveCapabilityRoute(
      { capability: 'chat', modelId: 'anthropic/claude-sonnet-4-5' },
      { allowedProviders: ['anthropic', 'openai'] },
      catalog,
    );
    expect(decision?.candidates).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-4-5' },
    ]);

    // Disallowed provider.
    expect(
      resolveCapabilityRoute(
        { capability: 'chat', modelId: 'anthropic/claude-sonnet-4-5' },
        { allowedProviders: ['openai'] },
        catalog,
      ),
    ).toBeUndefined();

    // Capability mismatch.
    expect(
      resolveCapabilityRoute(
        { capability: 'embedding', modelId: 'openai/gpt-4o' },
        {},
        catalog,
      ),
    ).toBeUndefined();

    // Unknown model IDs fail closed instead of bypassing policy.
    expect(
      resolveCapabilityRoute(
        { capability: 'chat', modelId: 'unknown/model' },
        {},
        catalog,
      ),
    ).toBeUndefined();
  });

  it('rejects policy-violating explicit models for feature requirements', () => {
    expect(
      resolveCapabilityRoute(
        { capability: 'chat', modelId: 'perplexity/sonar' },
        { requireToolCalling: true },
        catalog,
      ),
    ).toBeUndefined();
  });

  it('is deterministic for tied candidates and validates policy bounds', () => {
    const descriptor = (
      id: string,
      input: number,
    ): ModelCapabilityDescriptor => ({
      id,
      provider: 'p',
      capabilities: ['chat'],
      runtimes: ['node'],
      streaming: true,
      pricing: {
        input,
        output: input,
        unit: 'token',
        currency: 'USD',
        tier: 'economy',
      },
    });
    const tieCatalog = createModelCatalog([
      descriptor('p/b', 0.001),
      descriptor('p/a', 0.001),
    ]);
    const decision = resolveCapabilityRoute(
      { capability: 'chat' },
      { preference: 'cheapest' },
      tieCatalog,
    );
    expect(decision?.models.map(m => m.id)).toEqual(['p/a', 'p/b']);

    expect(() =>
      resolveCapabilityRoute(
        { capability: 'chat' },
        { retryBudget: 0 },
        catalog,
      ),
    ).toThrow(RangeError);
    expect(() =>
      resolveCapabilityRoute(
        { capability: 'chat' },
        { maxCandidates: 0 },
        catalog,
      ),
    ).toThrow(RangeError);
  });
});
