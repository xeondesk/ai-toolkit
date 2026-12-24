import {
  type ConformanceContext,
  runConformanceTests,
} from '@ai-toolkit/provider/conformance';
import { createTestServer } from '@ai-toolkit/test-server/with-vitest';
import { describe, vi } from 'vitest';
import { createAmazonBedrock } from './bedrock-provider';

vi.mock('./version', () => ({
  VERSION: '0.0.0-test',
}));

const baseUrl = 'https://bedrock-runtime.us-east-1.amazonaws.com';
const chatModelId = 'anthropic.claude-3-haiku-20240307-v1:0';
const embeddingModelId = 'amazon.titan-embed-text-v2:0';
const imageModelId = 'amazon.nova-canvas-v1:0';
const rerankingModelId = 'cohere.rerank-v3-5:0';

const converseUrl = `${baseUrl}/model/${encodeURIComponent(chatModelId)}/converse`;
const converseStreamUrl = `${baseUrl}/model/${encodeURIComponent(chatModelId)}/converse-stream`;
const embeddingUrl = `${baseUrl}/model/${encodeURIComponent(embeddingModelId)}/invoke`;
const imageUrl = `${baseUrl}/model/${encodeURIComponent(imageModelId)}/invoke`;
const rerankUrl = `${baseUrl}/rerank`;

const server = createTestServer({
  [converseUrl]: {
    response: {
      type: 'json-value',
      body: {
        output: {
          message: {
            role: 'assistant',
            content: [{ text: 'Hello, world!' }],
          },
        },
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        metrics: { latencyMs: 42 },
      },
    },
  },
  [converseStreamUrl]: {
    response: {
      type: 'stream-chunks',
      chunks: [],
    },
  },
  [embeddingUrl]: {
    response: {
      type: 'binary',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(
        JSON.stringify({
          embedding: [0.1, 0.2, 0.3],
          inputTextTokenCount: 2,
        }),
      ),
    },
  },
  [imageUrl]: {
    response: {
      type: 'binary',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(
        JSON.stringify({
          images: [
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          ],
        }),
      ),
    },
  },
  [rerankUrl]: {
    response: {
      type: 'binary',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(
        JSON.stringify({
          results: [
            { index: 0, relevanceScore: 0.91 },
            { index: 2, relevanceScore: 0.42 },
          ],
        }),
      ),
    },
  },
});

// Resolve global fetch lazily so the test server's interceptor is in place
// when requests are made (the provider captures its fetch wrapper at creation).
const deferredFetch = (input: any, init?: any) => globalThis.fetch(input, init);

const provider = createAmazonBedrock({
  region: 'us-east-1',
  apiKey: 'test-api-key',
  baseURL: baseUrl,
  fetch: deferredFetch,
});

const ctx: ConformanceContext = {};

describe('Amazon Bedrock provider conformance', () => {
  runConformanceTests(
    {
      languageModel: {
        model: () => provider.languageModel(chatModelId),
        withFetch: fetch =>
          createAmazonBedrock({
            region: 'us-east-1',
            apiKey: 'test-api-key',
            baseURL: baseUrl,
            fetch,
          }).languageModel(chatModelId),
        supportsStreaming: true,
        supportsToolCalling: true,
        supportsUsage: true,
      },
      embeddingModel: {
        model: () => provider.embedding(embeddingModelId),
      },
      imageModel: {
        model: () => provider.image(imageModelId),
      },
      rerankingModel: {
        model: () => provider.reranking(rerankingModelId),
      },
    },
    ctx,
  );
});
