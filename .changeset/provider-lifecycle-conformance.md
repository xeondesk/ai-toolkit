---
'@ai-toolkit/provider': patch
'@ai-toolkit/openai': patch
'@ai-toolkit/anthropic': patch
'@ai-toolkit/amazon-bedrock': patch
'@ai-toolkit/google': patch
'@ai-toolkit/azure': patch
---

Add the standardized provider lifecycle (`createProviderLifecycle`, `createProviderRegistry`, `resolveProviderAuth`, `classifyProviderError`, `instrumentProviderModel`, `ProviderAuthenticationError`), register error marker symbols in `AITOOLKITError` so `isInstance` checks work across package boundaries, extend the provider conformance suite with typed authentication/rate-limit/abort checks and speech/transcription/reranking/video checks plus lifecycle conformance, and add the Amazon Bedrock conformance pilot with pilot lifecycle descriptors for OpenAI, Anthropic, and Amazon Bedrock.
