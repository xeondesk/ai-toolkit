# Provider Conformance Contract and Deviations

The provider conformance suite (`@ai-toolkit/provider/conformance`) is the
shared contract every provider package must be able to run. This document
records the contract, the pilot results, and the provider-specific deviations
that are accepted or still outstanding.

## Contract

`runConformanceTests(config, ctx)` accepts a `ConformanceTestSet` of optional
model configs and generates tests against the normalized `LanguageModelV3`,
`EmbeddingModelV3`, and `ImageModelV3` interfaces. Providers mock transport
responses with `@ai-toolkit/test-server`; assertions run against normalized
outputs only, never provider wire payloads.

| Model          | Config flags                                                | Checks                                                                                                                                                  |
| -------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language model | `supportsStreaming`, `supportsToolCalling`, `supportsUsage` | `doGenerate` returns a result; usage metadata reported; `doStream` returns a stream when `supportsStreaming !== false`; error path resolves predictably |
| Embedding      | `supportsBatch`                                             | `doEmbed` returns embeddings; batch embedding when `supportsBatch: true` (otherwise the check is skipped)                                               |
| Image          | none                                                        | `doGenerate` returns at least one image                                                                                                                 |

Config flags are declarations by the provider package: setting
`supportsStreaming: false` skips the streaming check instead of failing it.

## Pilot results

Verified by running each package's `src/conformance.test.ts` with vitest:

| Provider package             | Result            | Config                                                                                               |
| ---------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------- |
| `@ai-toolkit/openai`         | 7/7 pass          | language (gpt-3.5-turbo), embedding (text-embedding-3-small, batching), image (dall-e-3)             |
| `@ai-toolkit/anthropic`      | 4/4 pass          | language only (claude-3-5-sonnet-20241022)                                                           |
| `@ai-toolkit/google`         | 6 pass, 1 skipped | language (gemini-1.5-pro), embedding (gemini-embedding-express-001), image (imagen-3.0-generate-002) |
| `@ai-toolkit/azure`          | 7/7 pass          | language, embedding (text-embedding-3-small, batching), image                                        |
| `@ai-toolkit/amazon-bedrock` | not piloted       | pilot pending                                                                                        |

Run one provider's suite with, for example:

```bash
cd packages/providers/openai && pnpm exec vitest --config vitest.node.config.js --run src/conformance.test.ts
```

## Provider-specific deviations

### Anthropic

- The pilot exercises the language model only. The Anthropic provider package
  declares `chat` capability and exposes no embedding or image models, so
  embedding/image conformance is not applicable until those models exist.

### Google

- Batch embedding is unverified: the embedding config omits `supportsBatch`, so
  the "handles batch embedding" check is skipped (1 skipped of 7).

### Azure

- Model IDs are deployment names and requests target the resource endpoint with
  an `apiVersion`; the conformance fixture uses
  `https://my-resource.openai.azure.com/openai/v1/...` rather than OpenAI's
  public host. Auth uses the `api-key` header instead of `Authorization`.
  These transport differences are normalized inside the provider and do not
  change conformance assertions.

### Amazon Bedrock

- Not yet included in the pilot. Bedrock signs requests with SigV4 and maps
  model IDs to Bedrock inference profile/model identifiers, so it needs its own
  test-server fixtures before it can run the same suite.

### OpenAI-compatible

- Requires an explicit `baseURL`; not included in the pilot.

### Suite-level gaps (not provider deviations)

- The "handles error responses" language check currently asserts that a valid
  mock call resolves; it does not yet assert typed authentication/rate-limit
  errors from the `authenticationErrorResponse`/`rateLimitResponse` fixtures.
- Speech, transcription, reranking, and video models have conformance config
  types but no generated checks in `runConformanceTests` yet.

## Adding a provider to the pilot

1. Add `src/conformance.test.ts` with mocked transport responses for the
   provider's endpoints.
2. Pass only the model types the provider actually exposes in `src/*-provider.ts`.
3. Set config flags conservatively (`supportsStreaming`, `supportsBatch`) so
   unsupported checks are skipped rather than silently passing.
4. Document any deviation above and in the package's PR description.
