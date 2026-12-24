import type { ProviderLifecycleDescriptor } from '@ai-toolkit/provider';
import { VERSION } from './version';

/**
 * Anthropic provider lifecycle descriptor: credential resolution, discovery
 * metadata, and request header mapping for the standard provider lifecycle.
 */
export const anthropicLifecycle: ProviderLifecycleDescriptor = {
  id: 'anthropic',
  displayName: 'Anthropic',
  defaultBaseUrl: 'https://api.anthropic.com/v1',
  userAgentSuffix: `ai-toolkit/anthropic/${VERSION}`,
  auth: {
    alternatives: [['ANTHROPIC_API_KEY']],
    headers: credentials => ({
      'x-api-key': credentials.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    }),
  },
  models: [
    {
      id: 'claude-sonnet-4-5',
      capability: 'language',
      features: ['streaming', 'tool-calling', 'structured-output'],
    },
    {
      id: 'claude-3-5-sonnet-20241022',
      capability: 'language',
      features: ['streaming', 'tool-calling', 'structured-output'],
    },
    {
      id: 'claude-3-5-haiku-20241022',
      capability: 'language',
      features: ['streaming', 'tool-calling', 'structured-output'],
    },
  ],
};
