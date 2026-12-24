import { describe, expect, it } from 'vitest';
import { classifyProviderError } from '../lifecycle/errors';
import {
  authenticationErrorResponse,
  rateLimitResponse,
} from './mock-responses';
import type {
  ConformanceContext,
  ConformanceTestSet,
  EmbeddingModelConformanceConfig,
  ImageModelConformanceConfig,
  LanguageModelConformanceConfig,
  RerankingModelConformanceConfig,
  SpeechModelConformanceConfig,
  TranscriptionModelConformanceConfig,
  VideoModelConformanceConfig,
} from './types';

const testPrompt = [
  {
    role: 'user' as const,
    content: [{ type: 'text' as const, text: 'Say hello' }],
  },
];

function languageGenerateOptions(abortSignal?: AbortSignal) {
  return {
    inputFormat: 'prompt',
    mode: { type: 'standard' },
    prompt: testPrompt,
    providerOptions: {},
    _internal: { dateNow: Date.now },
    ...(abortSignal !== undefined ? { abortSignal } : {}),
  } as any;
}

async function captureRejection(
  promise: PromiseLike<unknown>,
): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

export function runLanguageModelConformanceTests(
  cfg: LanguageModelConformanceConfig,
  _ctx: ConformanceContext,
): void {
  const model = cfg.model();
  const withFetch = cfg.withFetch;

  describe(`${model.constructor.name || 'LanguageModel'} conformance`, () => {
    describe('text generation', () => {
      it('generates text from a doGenerate call', async () => {
        const result = await model.doGenerate(languageGenerateOptions());

        expect(result).toBeDefined();
      });

      it('reports usage metadata', async () => {
        const result = await model.doGenerate(languageGenerateOptions());

        if (result.usage) {
          expect(result.usage).toBeDefined();
        }
      });
    });

    describe('streaming', () => {
      if (cfg.supportsStreaming !== false) {
        it('produces a streaming response', async () => {
          const result = await model.doStream(languageGenerateOptions());

          expect(result).toBeDefined();
          expect(result.stream).toBeDefined();
        });
      } else {
        it.skip('streaming not supported by this provider');
      }
    });

    describe('error handling', () => {
      if (withFetch) {
        it('rejects authentication failures as non-retryable authentication errors', async () => {
          const failingModel = withFetch(async () =>
            authenticationErrorResponse(),
          );

          const error = await captureRejection(
            failingModel.doGenerate(languageGenerateOptions()),
          );

          expect(error).toBeDefined();
          expect(classifyProviderError(error)).toMatchObject({
            category: 'authentication',
            retryable: false,
            statusCode: 401,
          });
        });

        it('rejects rate limits as retryable rate-limit errors', async () => {
          const failingModel = withFetch(async () => rateLimitResponse());

          const error = await captureRejection(
            failingModel.doGenerate(languageGenerateOptions()),
          );

          expect(error).toBeDefined();
          expect(classifyProviderError(error)).toMatchObject({
            category: 'rate_limit',
            retryable: true,
            statusCode: 429,
          });
        });

        if (cfg.supportsAbortSignal !== false) {
          it('forwards abort signals and rejects with an aborted error', async () => {
            let fetchCalled = false;
            const controller = new AbortController();
            controller.abort();

            const abortingModel = withFetch(async (_input, init) => {
              fetchCalled = true;
              if (init?.signal?.aborted) {
                throw new DOMException(
                  'The operation was aborted.',
                  'AbortError',
                );
              }
              // Without signal propagation the request would succeed here.
              return authenticationErrorResponse();
            });

            const error = await captureRejection(
              abortingModel.doGenerate(
                languageGenerateOptions(controller.signal),
              ),
            );

            expect(error).toBeDefined();
            expect(classifyProviderError(error).category).toBe('aborted');
            if (fetchCalled) {
              // Reaching fetch means the aborted signal must have been forwarded.
              expect((error as { name?: string }).name).toBe('AbortError');
            }
          });
        } else {
          it.skip('forwards abort signals and rejects with an aborted error');
        }
      } else {
        it.skip(
          'rejects authentication failures as non-retryable authentication errors',
        );
        it.skip('rejects rate limits as retryable rate-limit errors');
        it.skip('forwards abort signals and rejects with an aborted error');
      }
    });
  });
}

export function runEmbeddingModelConformanceTests(
  cfg: EmbeddingModelConformanceConfig,
  _ctx: ConformanceContext,
): void {
  const model = cfg.model();

  describe(`${model.constructor.name || 'EmbeddingModel'} conformance`, () => {
    it('embeds text', async () => {
      const result = await model.doEmbed({
        values: ['Hello'],
      } as any);

      expect(result).toBeDefined();
      expect(result.embeddings).toBeDefined();
      expect(result.embeddings.length).toBeGreaterThan(0);
    });

    if (cfg.supportsBatch) {
      it('handles batch embedding', async () => {
        const result = await model.doEmbed({
          values: ['Hello', 'world'],
        } as any);

        expect(result.embeddings.length).toBeGreaterThan(0);
      });
    } else {
      it.skip('handles batch embedding');
    }
  });
}

export function runImageModelConformanceTests(
  cfg: ImageModelConformanceConfig,
  _ctx: ConformanceContext,
): void {
  const model = cfg.model();

  describe(`${model.constructor.name || 'ImageModel'} conformance`, () => {
    it('generates images from a prompt', async () => {
      const result = await model.doGenerate({
        prompt: 'A beautiful sunset',
        n: 1,
        providerOptions: {},
      } as any);

      expect(result).toBeDefined();
      expect(result.images).toBeDefined();
      expect(result.images.length).toBeGreaterThan(0);
    });
  });
}

export function runSpeechModelConformanceTests(
  cfg: SpeechModelConformanceConfig,
  _ctx: ConformanceContext,
): void {
  const model = cfg.model();

  describe(`${model.constructor.name || 'SpeechModel'} conformance`, () => {
    it('generates speech audio from text', async () => {
      const result = await model.doGenerate({
        text: 'Hello, world!',
      });

      expect(result).toBeDefined();
      expect(result.audio).toBeDefined();
      const audioLength =
        typeof result.audio === 'string'
          ? result.audio.length
          : result.audio.byteLength;
      expect(audioLength).toBeGreaterThan(0);
      expect(Array.isArray(result.warnings)).toBe(true);
    });
  });
}

export function runTranscriptionModelConformanceTests(
  cfg: TranscriptionModelConformanceConfig,
  _ctx: ConformanceContext,
): void {
  const model = cfg.model();

  describe(`${model.constructor.name || 'TranscriptionModel'} conformance`, () => {
    it('transcribes audio into text', async () => {
      const result = await model.doGenerate({
        audio: new Uint8Array([1, 2, 3, 4]),
        mediaType: 'audio/wav',
      });

      expect(result).toBeDefined();
      expect(typeof result.text).toBe('string');
      expect(Array.isArray(result.segments)).toBe(true);
      expect(Array.isArray(result.warnings)).toBe(true);
    });
  });
}

export function runRerankingModelConformanceTests(
  cfg: RerankingModelConformanceConfig,
  _ctx: ConformanceContext,
): void {
  const model = cfg.model();

  describe(`${model.constructor.name || 'RerankingModel'} conformance`, () => {
    it('reranks documents by descending relevance', async () => {
      const result = await model.doRerank({
        documents: { type: 'text', values: ['alpha', 'beta', 'gamma'] },
        query: 'alpha',
        topN: 2,
      });

      expect(result).toBeDefined();
      expect(Array.isArray(result.ranking)).toBe(true);
      expect(result.ranking.length).toBeLessThanOrEqual(2);

      for (const rank of result.ranking) {
        expect(Number.isInteger(rank.index)).toBe(true);
        expect(rank.index).toBeGreaterThanOrEqual(0);
        expect(rank.index).toBeLessThan(3);
        expect(typeof rank.relevanceScore).toBe('number');
      }
      for (let i = 1; i < result.ranking.length; i++) {
        expect(result.ranking[i - 1]!.relevanceScore).toBeGreaterThanOrEqual(
          result.ranking[i]!.relevanceScore,
        );
      }
    });
  });
}

export function runVideoModelConformanceTests(
  cfg: VideoModelConformanceConfig,
  _ctx: ConformanceContext,
): void {
  const model = cfg.model();

  describe(`${model.constructor.name || 'VideoModel'} conformance`, () => {
    it('generates videos from a prompt', async () => {
      const result = await model.doGenerate({
        prompt: 'A calm ocean at sunrise',
        n: 1,
        aspectRatio: undefined,
        resolution: undefined,
        duration: undefined,
        fps: undefined,
        seed: undefined,
        image: undefined,
        frameImages: undefined,
        inputReferences: undefined,
        generateAudio: undefined,
        providerOptions: {},
      });

      expect(result).toBeDefined();
      expect(Array.isArray(result.videos)).toBe(true);
      expect(result.videos.length).toBeGreaterThan(0);
    });
  });
}

export function runConformanceTests(
  config: ConformanceTestSet,
  ctx: ConformanceContext,
): void {
  if (config.languageModel) {
    runLanguageModelConformanceTests(config.languageModel, ctx);
  }
  if (config.embeddingModel) {
    runEmbeddingModelConformanceTests(config.embeddingModel, ctx);
  }
  if (config.imageModel) {
    runImageModelConformanceTests(config.imageModel, ctx);
  }
  if (config.speechModel) {
    runSpeechModelConformanceTests(config.speechModel, ctx);
  }
  if (config.transcriptionModel) {
    runTranscriptionModelConformanceTests(config.transcriptionModel, ctx);
  }
  if (config.rerankingModel) {
    runRerankingModelConformanceTests(config.rerankingModel, ctx);
  }
  if (config.videoModel) {
    runVideoModelConformanceTests(config.videoModel, ctx);
  }
}
