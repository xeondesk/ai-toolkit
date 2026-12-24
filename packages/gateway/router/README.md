# @ai-toolkit/gateway-router

Router for the AI Toolkit gateway.

Provides model routing and gateway protocol support:

- `resolveRoute` / `resolveCandidates` — static model-ID routing policies
  (`ordered`, `weighted`, `latency`) with fallback and failure classification.
- `resolveCapabilityRoute` — capability-driven, policy-aware routing over the
  `@ai-toolkit/capabilities` model catalog. Enforces provider allow/deny lists,
  streaming/tool-calling/structured-output requirements, minimum context window,
  and maximum pricing tier. Explicit model IDs are validated against the
  catalog and policy; unroutable requests return `undefined` (fail closed).
