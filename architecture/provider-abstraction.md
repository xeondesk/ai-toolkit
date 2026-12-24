# Provider Abstraction Architecture

This document explains how AI functions, model specifications, and provider implementations connect in the AI TOOLKIT.
It starts with an abstract high-level view and then details each V3 model type, including the AI functions that use it and small UML diagrams.

## High-Level Architecture

- **AI functions**: user-facing language functions (for example, `streamText`)
- **Model specification**: `LanguageModelV3`
- **Provider implementations**: provider-specific language model implementations of `LanguageModelV3`

```mermaid
classDiagram
    class AIFunction
    class LanguageModelV3 {
      <<interface>>
    }
    class ProviderLanguageModelImplementationA
    class ProviderLanguageModelImplementationB

    AIFunction ..> LanguageModelV3 : uses
    ProviderLanguageModelImplementationA ..|> LanguageModelV3 : implements
    ProviderLanguageModelImplementationB ..|> LanguageModelV3 : implements
```

## Model-Type Details

If you're unable to find any of the functions mentioned below in the codebase, they may only exist with an `experimental_` prefix. This means they're experimental, and stable versions will likely be implemented at a later point.

### Language Model (`LanguageModelV3`)

Language models are used for text generation and structured generation workflows from prompt or message input.

- **AI functions**
  - `generateText` - [`packages/core/ai/src/generate-text/generate-text.ts`](packages/core/ai/src/generate-text/generate-text.ts) - Generates a complete text result from a language model in a single call.
  - `streamText` - [`packages/core/ai/src/generate-text/stream-text.ts`](packages/core/ai/src/generate-text/stream-text.ts) - Streams language model output incrementally as it is produced.
- **Model specification**
  - `LanguageModelV3` - [`packages/validation/provider/src/language-model/v3/language-model-v3.ts`](packages/validation/provider/src/language-model/v3/language-model-v3.ts)
- **Provider implementations (examples)**
  - [`OpenAIChatLanguageModel`](packages/openai/src/chat/openai-chat-language-model.ts), [`AnthropicMessagesLanguageModel`](packages/anthropic/src/anthropic-messages-language-model.ts)

```mermaid
classDiagram
    class generateText
    class streamText
    class LanguageModelV3 {
      <<interface>>
    }
    class OpenAILanguageModel

    generateText ..> LanguageModelV3 : uses
    streamText ..> LanguageModelV3 : uses
    OpenAILanguageModel ..|> LanguageModelV3 : implements
```

### Embedding Model (`EmbeddingModelV3`)

Embedding models are used to convert text into numeric vectors for similarity and retrieval use cases.

- **AI functions**
  - `embed` - [`packages/core/ai/src/embed/embed.ts`](packages/core/ai/src/embed/embed.ts) - Creates a single embedding vector for one text value.
  - `embedMany` - [`packages/core/ai/src/embed/embed-many.ts`](packages/core/ai/src/embed/embed-many.ts) - Creates embedding vectors for multiple text values, batching calls when needed.
- **Model specification**
  - `EmbeddingModelV3` - [`packages/validation/provider/src/embedding-model/v3/embedding-model-v3.ts`](packages/validation/provider/src/embedding-model/v3/embedding-model-v3.ts)
- **Provider implementations (examples)**
  - [`OpenAIEmbeddingModel`](packages/openai/src/embedding/openai-embedding-model.ts), [`MistralEmbeddingModel`](packages/mistral/src/mistral-embedding-model.ts)

```mermaid
classDiagram
    class embed
    class embedMany
    class EmbeddingModelV3 {
      <<interface>>
    }
    class OpenAIEmbeddingModel

    embed ..> EmbeddingModelV3 : uses
    embedMany ..> EmbeddingModelV3 : uses
    OpenAIEmbeddingModel ..|> EmbeddingModelV3 : implements
```

### Image Model (`ImageModelV3`)

Image models are used to generate image outputs from text prompts.

- **AI functions**
  - `generateImage` - [`packages/core/ai/src/generate-image/generate-image.ts`](packages/core/ai/src/generate-image/generate-image.ts) - Generates one or more images from prompt input.
- **Model specification**
  - `ImageModelV3` - [`packages/validation/provider/src/image-model/v3/image-model-v3.ts`](packages/validation/provider/src/image-model/v3/image-model-v3.ts)
- **Provider implementations (examples)**
  - [`OpenAIImageModel`](packages/openai/src/image/openai-image-model.ts), [`GoogleGenerativeAIImageModel`](packages/google/src/google-generative-ai-image-model.ts)

```mermaid
classDiagram
    class generateImage
    class ImageModelV3 {
      <<interface>>
    }
    class OpenAIImageModel

    generateImage ..> ImageModelV3 : uses
    OpenAIImageModel ..|> ImageModelV3 : implements
```

### Reranking Model (`RerankingModelV3`)

Reranking models are used to reorder candidate documents by relevance to a query.

- **AI functions**
  - `rerank` - [`packages/core/ai/src/rerank/rerank.ts`](packages/core/ai/src/rerank/rerank.ts) - Reorders documents and returns a relevance-ranked result set for a query.
- **Model specification**
  - `RerankingModelV3` - [`packages/validation/provider/src/reranking-model/v3/reranking-model-v3.ts`](packages/validation/provider/src/reranking-model/v3/reranking-model-v3.ts)
- **Provider implementations (examples)**
  - [`CohereRerankingModel`](packages/cohere/src/reranking/cohere-reranking-model.ts), [`BedrockRerankingModel`](packages/amazon-bedrock/src/reranking/bedrock-reranking-model.ts)

```mermaid
classDiagram
    class rerank
    class RerankingModelV3 {
      <<interface>>
    }
    class CohereRerankingModel

    rerank ..> RerankingModelV3 : uses
    CohereRerankingModel ..|> RerankingModelV3 : implements
```

### Transcription Model (`TranscriptionModelV3`)

Transcription models are used to convert audio input into text transcripts.

- **AI functions**
  - `transcribe` - [`packages/core/ai/src/transcribe/transcribe.ts`](packages/core/ai/src/transcribe/transcribe.ts) - Transcribes audio into text with segment and metadata support.
- **Model specification**
  - `TranscriptionModelV3` - [`packages/validation/provider/src/transcription-model/v3/transcription-model-v3.ts`](packages/validation/provider/src/transcription-model/v3/transcription-model-v3.ts)
- **Provider implementations (examples)**
  - [`OpenAITranscriptionModel`](packages/openai/src/transcription/openai-transcription-model.ts), [`DeepgramTranscriptionModel`](packages/deepgram/src/deepgram-transcription-model.ts)

```mermaid
classDiagram
    class transcribe
    class TranscriptionModelV3 {
      <<interface>>
    }
    class OpenAITranscriptionModel

    transcribe ..> TranscriptionModelV3 : uses
    OpenAITranscriptionModel ..|> TranscriptionModelV3 : implements
```

### Speech Model (`SpeechModelV3`)

Speech models are used to synthesize audio from text input.

- **AI functions**
  - `generateSpeech` - [`packages/core/ai/src/generate-speech/generate-speech.ts`](packages/core/ai/src/generate-speech/generate-speech.ts) - Generates speech audio from text input.
- **Model specification**
  - `SpeechModelV3` - [`packages/validation/provider/src/speech-model/v3/speech-model-v3.ts`](packages/validation/provider/src/speech-model/v3/speech-model-v3.ts)
- **Provider implementations (examples)**
  - [`OpenAISpeechModel`](packages/openai/src/speech/openai-speech-model.ts), [`ElevenLabsSpeechModel`](packages/elevenlabs/src/elevenlabs-speech-model.ts)

```mermaid
classDiagram
    class generateSpeech
    class SpeechModelV3 {
      <<interface>>
    }
    class OpenAISpeechModel

    generateSpeech ..> SpeechModelV3 : uses
    OpenAISpeechModel ..|> SpeechModelV3 : implements
```

### Video Model (`VideoModelV3`)

Video models are used to generate video outputs from prompts.

- **AI functions**
  - `generateVideo` - [`packages/core/ai/src/generate-video/generate-video.ts`](packages/core/ai/src/generate-video/generate-video.ts) - Generates one or more videos from prompt input.
- **Model specification**
  - `VideoModelV3` - [`packages/validation/provider/src/video-model/v3/video-model-v3.ts`](packages/validation/provider/src/video-model/v3/video-model-v3.ts)
- **Provider implementations (examples)**
  - [`FalVideoModel`](packages/fal/src/fal-video-model.ts), [`ReplicateVideoModel`](packages/replicate/src/replicate-video-model.ts)

```mermaid
classDiagram
    class generateVideo
    class VideoModelV3 {
      <<interface>>
    }
    class FalVideoModel

    generateVideo ..> VideoModelV3 : uses
    FalVideoModel ..|> VideoModelV3 : implements
```

## Provider Lifecycle

Every provider implements the same lifecycle contract, defined in
`packages/foundation/provider/src/lifecycle/` and exported from
`@ai-toolkit/provider`:

| Stage            | Lifecycle API                                                    | Responsibility                                                                                                                                                                                                                                                        |
| ---------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery        | `ProviderLifecycleDescriptor.models`, `createProviderRegistry`   | Declares the provider id and the models exposed per capability (`language`, `embedding`, `image`, `speech`, `transcription`, `reranking`, `video`); the registry queries models by provider/capability and throws `NoSuchModelError` for unknown models (fail closed) |
| Auth             | `resolveProviderAuth`, `lifecycle.resolveAuth`                   | Resolves credentials from ordered `alternatives` (env var groups). Fail closed: throws `ProviderAuthenticationError` listing only the env var names that were checked, never credential values                                                                        |
| Request mapping  | `createProviderRequestHeaders`, `lifecycle.createRequestHeaders` | Merges caller headers, then auth + static headers, `traceparent`, and the telemetry user-agent suffix; auth and trace headers are lifecycle-owned and cannot be overridden by caller headers                                                                          |
| Response mapping | V3 model result normalization                                    | Implemented by each provider model (`LanguageModelV3`, `EmbeddingModelV3`, ...)                                                                                                                                                                                       |
| Streaming        | `instrumentProviderModel`                                        | Wraps `doStream` streams to emit `stream_start`/`stream_end` telemetry while preserving pull-based backpressure                                                                                                                                                       |
| Telemetry        | `ProviderTelemetrySink`                                          | `request` → `response` / `error` events with `providerId`, `modelId`, `capability`, `durationMs`, `traceparent`, status code, and error classification; a failing sink never breaks a provider call                                                                   |
| Error handling   | `classifyProviderError`, optional `descriptor.mapError`          | Normalizes failures into stable categories (`authentication`, `configuration`, `rate_limit`, `invalid_request`, `invalid_response`, `timeout`, `conflict`, `server`, `network`, `aborted`, `unknown`) with a `retryable` flag                                         |

Pilot lifecycle descriptors live beside the providers and are exported from
each package (`openaiLifecycle`, `anthropicLifecycle`,
`amazonBedrockLifecycle`). Each one is verified by
`runProviderLifecycleConformanceTests(descriptor)` from
`@ai-toolkit/provider/conformance` (discovery metadata, fail-closed auth,
request header mapping, error normalization, registry resolution).

Error instances register their cross-version markers in the `AITOOLKITError`
constructor (`Symbol.for('vercel.ai.error')` and the per-class marker), so
`APICallError.isInstance`, `ProviderAuthenticationError.isInstance`, and the
other `isInstance` checks work across package boundaries. `NoSuchModelError`
accepts `videoModel` as a model type.
