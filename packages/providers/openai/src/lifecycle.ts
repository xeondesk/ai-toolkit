import type { ProviderLifecycleDescriptor } from '@ai-toolkit/provider';
import { VERSION } from './version';

/**
 * OpenAI provider lifecycle descriptor: credential resolution, discovery
 * metadata, and request header mapping for the standard provider lifecycle.
 */
export const openaiLifecycle: ProviderLifecycleDescriptor = {
  id: 'openai',
  displayName: 'OpenAI',
  defaultBaseUrl: 'https://api.openai.com/v1',
  userAgentSuffix: `ai-toolkit/openai/${VERSION}`,
  auth: {
    alternatives: [['OPENAI_API_KEY']],
    headers: credentials => ({
      authorization: `Bearer ${credentials.OPENAI_API_KEY}`,
    }),
  },
  models: [
    {
      id: 'gpt-4o',
      capability: 'language',
      features: ['streaming', 'tool-calling', 'structured-output'],
    },
    {
      id: 'gpt-4o-mini',
      capability: 'language',
      features: ['streaming', 'tool-calling', 'structured-output'],
    },
    { id: 'text-embedding-3-small', capability: 'embedding' },
    { id: 'text-embedding-3-large', capability: 'embedding' },
    { id: 'dall-e-3', capability: 'image' },
    { id: 'tts-1', capability: 'speech' },
    { id: 'gpt-4o-transcribe', capability: 'transcription' },
  ],
};
