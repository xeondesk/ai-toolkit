import { describe, expect, it } from 'vitest';
import { APICallError } from '../errors/api-call-error';
import { ProviderAuthenticationError } from '../errors/provider-authentication-error';
import { classifyProviderError } from '../lifecycle/errors';
import { createProviderLifecycle } from '../lifecycle/lifecycle';
import { createProviderRegistry } from '../lifecycle/registry';
import { providerModelCapabilities } from '../lifecycle/types';
import type { ProviderLifecycleDescriptor } from '../lifecycle/types';

export interface ProviderLifecycleConformanceOptions {
  /** Skips credential resolution checks for providers without env-based auth. */
  skipAuthResolution?: boolean;
}

function apiCallError(statusCode: number): APICallError {
  return new APICallError({
    message: `HTTP ${statusCode}`,
    url: 'https://provider.conformance.test/v1',
    requestBodyValues: {},
    statusCode,
  });
}

/**
 * Conformance suite for a provider lifecycle descriptor: discovery metadata,
 * fail-closed auth resolution, request header mapping, error normalization,
 * and registry resolution.
 */
export function runProviderLifecycleConformanceTests(
  descriptor: ProviderLifecycleDescriptor,
  options: ProviderLifecycleConformanceOptions = {},
): void {
  describe(`${descriptor.displayName} provider lifecycle conformance`, () => {
    it('declares a stable provider id and discovered models', () => {
      expect(descriptor.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
      expect(descriptor.displayName.length).toBeGreaterThan(0);
      expect(descriptor.models.length).toBeGreaterThan(0);

      const seen = new Set<string>();
      for (const model of descriptor.models) {
        expect(model.id.length).toBeGreaterThan(0);
        expect(providerModelCapabilities).toContain(model.capability);
        const key = `${model.capability}:${model.id}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    });

    if (options.skipAuthResolution) {
      it.skip('fails closed without credentials');
      it.skip('resolves auth headers and request mapping from credentials');
    } else {
      it('fails closed without credentials', () => {
        const lifecycle = createProviderLifecycle(descriptor);

        let thrown: unknown;
        try {
          lifecycle.resolveAuth({ env: {}, credentials: {} });
        } catch (error) {
          thrown = error;
        }

        expect(thrown).toBeInstanceOf(ProviderAuthenticationError);
        expect(ProviderAuthenticationError.isInstance(thrown)).toBe(true);
        const authError = thrown as ProviderAuthenticationError;
        expect(authError.providerId).toBe(descriptor.id);
        expect(authError.envVarAlternatives).toEqual(
          descriptor.auth.alternatives,
        );
        for (const alternative of descriptor.auth.alternatives) {
          for (const envVar of alternative) {
            expect(authError.message).toContain(envVar);
          }
        }
      });

      it('resolves auth headers and request mapping from credentials', () => {
        const lifecycle = createProviderLifecycle(descriptor);
        const firstAlternative = descriptor.auth.alternatives[0];
        expect(firstAlternative).toBeDefined();
        expect(firstAlternative!.length).toBeGreaterThan(0);

        const credentials: Record<string, string> = {};
        for (const envVar of firstAlternative!) {
          credentials[envVar] = 'conformance-credential';
        }

        const auth = lifecycle.resolveAuth({ env: {}, credentials });
        expect(auth.envVars).toEqual([...firstAlternative!]);
        expect(Object.keys(auth.headers).length).toBeGreaterThan(0);

        const headers = lifecycle.createRequestHeaders({
          env: {},
          credentials,
          headers: { 'x-conformance': '1' },
          traceparent: '00-conformance-span-01',
          userAgent: 'ai-toolkit/conformance',
        });

        expect(headers['x-conformance']).toBe('1');
        expect(headers.traceparent).toBe('00-conformance-span-01');
        expect(headers['user-agent']).toContain('ai-toolkit/conformance');
        if (descriptor.userAgentSuffix) {
          expect(headers['user-agent']).toContain(descriptor.userAgentSuffix);
        }
      });
    }

    it('normalizes provider errors into stable categories', () => {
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
      expect(classifyProviderError(apiCallError(503))).toMatchObject({
        category: 'server',
        retryable: true,
      });
      expect(
        classifyProviderError(new DOMException('aborted', 'AbortError')),
      ).toMatchObject({ category: 'aborted', retryable: false });
    });

    it('registers in a provider registry and resolves its models', () => {
      const registry = createProviderRegistry([descriptor]);

      expect(registry.get(descriptor.id)).toBeDefined();
      for (const model of descriptor.models) {
        expect(
          registry.getModel(descriptor.id, model.id, model.capability),
        ).toEqual(model);
      }
      for (const capability of providerModelCapabilities) {
        const entries = registry.models(capability);
        expect(
          entries.every(entry => entry.model.capability === capability),
        ).toBe(true);
      }
      expect(registry.models().length).toBe(descriptor.models.length);
    });
  });
}
