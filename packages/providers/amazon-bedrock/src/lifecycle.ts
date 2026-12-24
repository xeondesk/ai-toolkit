import type { ProviderLifecycleDescriptor } from '@ai-toolkit/provider';
import { VERSION } from './version';

/**
 * Amazon Bedrock provider lifecycle descriptor. Bedrock accepts either a
 * Bedrock bearer token or AWS SigV4 credentials; SigV4 request signing is
 * applied by the provider's fetch wrapper, so the headers mapper only returns
 * static auth headers for the bearer-token alternative.
 */
export const amazonBedrockLifecycle: ProviderLifecycleDescriptor = {
  id: 'amazon-bedrock',
  displayName: 'Amazon Bedrock',
  defaultBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
  userAgentSuffix: `ai-toolkit/amazon-bedrock/${VERSION}`,
  auth: {
    alternatives: [
      ['AWS_BEARER_TOKEN_BEDROCK'],
      ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'],
    ],
    headers: credentials => {
      const headers: Record<string, string> = {};
      const bearerToken = credentials.AWS_BEARER_TOKEN_BEDROCK;
      if (bearerToken !== undefined) {
        headers.authorization = `Bearer ${bearerToken}`;
      }
      return headers;
    },
  },
  models: [
    {
      id: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      capability: 'language',
      features: ['streaming', 'tool-calling'],
    },
    {
      id: 'anthropic.claude-3-haiku-20240307-v1:0',
      capability: 'language',
      features: ['streaming', 'tool-calling'],
    },
    { id: 'amazon.titan-embed-text-v2:0', capability: 'embedding' },
    { id: 'amazon.nova-canvas-v1:0', capability: 'image' },
    { id: 'cohere.rerank-v3-5:0', capability: 'reranking' },
  ],
};
