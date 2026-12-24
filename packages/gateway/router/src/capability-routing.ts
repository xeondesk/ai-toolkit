/**
 * Capability-driven, policy-aware model routing.
 *
 * Unlike {@link resolveRoute} (which maps a model ID to provider endpoints
 * through a static policy), {@link resolveCapabilityRoute} resolves a request
 * from the capability catalog in `@ai-toolkit/capabilities` and enforces the
 * routing policy fail-closed: models that miss a required capability, feature,
 * context window, pricing tier, or provider allowlist are never selected, and
 * an explicit model that cannot be verified against policy is rejected rather
 * than passed through.
 */

import {
  PRICING_TIER_ORDER,
  modelRejectionReasons,
  selectModels,
  type ModelCapability,
  type ModelCapabilityDescriptor,
  type ModelCatalog,
  type ModelPreference,
  type ModelRequirements,
  type PricingTier,
} from '@ai-toolkit/capabilities';
import type { RuntimeTarget } from '@ai-toolkit/runtime';
import type { ProviderRoute } from './routing';

/** Request-level requirements that can only tighten the policy. */
export type CapabilityRequirementOverrides = Pick<
  ModelRequirements,
  | 'requireStreaming'
  | 'requireToolCalling'
  | 'requireStructuredOutput'
  | 'minContextWindow'
  | 'maxPricingTier'
  | 'requirePricing'
>;

/** Policy applied to every capability-routed request. */
export interface CapabilityRoutingPolicy {
  readonly allowedProviders?: readonly string[];
  readonly deniedProviders?: readonly string[];
  readonly requireStreaming?: boolean;
  readonly requireToolCalling?: boolean;
  readonly requireStructuredOutput?: boolean;
  readonly minContextWindow?: number;
  readonly maxPricingTier?: PricingTier;
  readonly requirePricing?: boolean;
  /** Ranking strategy for eligible models. Defaults to `'ordered'`. */
  readonly preference?: ModelPreference;
  /** Attempts the executor may make, including the first. Minimum `1`. */
  readonly retryBudget?: number;
  /** Maximum candidates returned for failover. Defaults to `3`. */
  readonly maxCandidates?: number;
}

/** A routing request expressed by capability (and optional overrides). */
export interface CapabilityRouteRequest {
  readonly capability: ModelCapability;
  /** Exact catalog model ID. When set it is validated against policy. */
  readonly modelId?: string;
  /** Preferred provider; only that provider may serve the request. */
  readonly provider?: string;
  readonly runtime?: RuntimeTarget;
  readonly requirements?: CapabilityRequirementOverrides;
}

/** First-attempt outcome of capability-driven routing. */
export interface CapabilityRouteDecision {
  readonly capability: ModelCapability;
  /** Ordered provider/model candidates the executor may fail over through. */
  readonly candidates: readonly ProviderRoute[];
  /** Catalog descriptors backing {@link candidates}, index-aligned. */
  readonly models: readonly ModelCapabilityDescriptor[];
  /** Attempts the executor may make, including this one. */
  readonly attemptsRemaining: number;
  readonly reason: string;
}

function tierIndex(tier: PricingTier): number {
  return PRICING_TIER_ORDER.indexOf(tier);
}

function strictestTier(
  a: PricingTier | undefined,
  b: PricingTier | undefined,
): PricingTier | undefined {
  if (!a) return b;
  if (!b) return a;
  return tierIndex(a) <= tierIndex(b) ? a : b;
}

function resolveRetryBudget(policy: CapabilityRoutingPolicy): number {
  const budget = policy.retryBudget ?? 1;
  if (!Number.isInteger(budget) || budget < 1) {
    throw new RangeError('retryBudget must be an integer >= 1');
  }
  return budget;
}

function resolveMaxCandidates(policy: CapabilityRoutingPolicy): number {
  const max = policy.maxCandidates ?? 3;
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError('maxCandidates must be an integer >= 1');
  }
  return max;
}

/**
 * Merge policy and request requirements. Request requirements only tighten
 * policy: booleans are OR-ed, context windows take the larger bound, and
 * pricing tiers take the stricter (lower) tier.
 */
function mergeRequirements(
  request: CapabilityRouteRequest,
  policy: CapabilityRoutingPolicy,
): ModelRequirements {
  const req = request.requirements ?? {};
  const policyAllowed = policy.allowedProviders;
  const allowedProviders =
    request.provider === undefined
      ? policyAllowed
      : policyAllowed
        ? policyAllowed.includes(request.provider)
          ? [request.provider]
          : []
        : [request.provider];
  const deniedProviders = policy.deniedProviders;

  return {
    capability: request.capability,
    runtime: request.runtime,
    requireStreaming:
      Boolean(policy.requireStreaming) || Boolean(req.requireStreaming),
    requireToolCalling:
      Boolean(policy.requireToolCalling) || Boolean(req.requireToolCalling),
    requireStructuredOutput:
      Boolean(policy.requireStructuredOutput) ||
      Boolean(req.requireStructuredOutput),
    minContextWindow:
      policy.minContextWindow === undefined
        ? req.minContextWindow
        : req.minContextWindow === undefined
          ? policy.minContextWindow
          : Math.max(policy.minContextWindow, req.minContextWindow),
    maxPricingTier: strictestTier(policy.maxPricingTier, req.maxPricingTier),
    requirePricing:
      Boolean(policy.requirePricing) || Boolean(req.requirePricing),
    allowedProviders,
    deniedProviders,
  };
}

function providerModelToRoute(
  descriptor: ModelCapabilityDescriptor,
): ProviderRoute {
  const prefix = `${descriptor.provider}/`;
  return {
    provider: descriptor.provider,
    model: descriptor.id.startsWith(prefix)
      ? descriptor.id.slice(prefix.length)
      : descriptor.id,
  };
}

function describeReasons(
  capability: ModelCapability,
  preference: ModelPreference,
  models: readonly ModelCapabilityDescriptor[],
): string {
  return `capability "${capability}" strategy ${preference} selected ${models.length} candidate(s): ${models
    .map(model => model.id)
    .join(', ')}`;
}

/**
 * Resolve the ordered candidate list for a capability request.
 *
 * Returns `undefined` when the policy has no eligible model, when an explicit
 * model is unknown to the catalog, or when an explicit model violates the
 * capability/policy requirements. Callers must treat `undefined` as
 * unroutable (fail closed).
 */
export function resolveCapabilityRoute(
  request: CapabilityRouteRequest,
  policy: CapabilityRoutingPolicy,
  catalog: ModelCatalog,
): CapabilityRouteDecision | undefined {
  const attemptsRemaining = resolveRetryBudget(policy);
  const maxCandidates = resolveMaxCandidates(policy);
  const preference = policy.preference ?? 'ordered';
  const requirements = mergeRequirements(request, policy);

  if (
    request.provider !== undefined &&
    policy.deniedProviders?.includes(request.provider)
  ) {
    return undefined;
  }

  if (request.modelId !== undefined) {
    const model = catalog.get(request.modelId);
    if (!model) return undefined;
    if (modelRejectionReasons(model, requirements).length > 0) {
      return undefined;
    }
    return {
      capability: request.capability,
      candidates: [providerModelToRoute(model)],
      models: [model],
      attemptsRemaining,
      reason: `explicit model "${model.id}" satisfies capability "${request.capability}" policy`,
    };
  }

  const matches = selectModels(catalog, requirements, {
    preference,
    limit: maxCandidates,
  });
  if (matches.length === 0) return undefined;

  const models = matches.map(match => match.model);
  return {
    capability: request.capability,
    candidates: models.map(providerModelToRoute),
    models,
    attemptsRemaining,
    reason: describeReasons(request.capability, preference, models),
  };
}
