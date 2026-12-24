# Model Capability Matrix

Capabilities come from `@ai-toolkit/capabilities` (`ModelCapability`). This matrix is **machine-generated** from provider source code and gateway model settings, not maintained manually. The generated JSON lives at `build/capability-matrix.json` and is validated by `pnpm arch:capabilities:check`.

## Capability summary by model type

The matrix detects capabilities by scanning each provider's `-provider.ts` interface for model factory methods and their return types:

| Model type returned    | Capability |
| ---------------------- | ---------- |
| `LanguageModelV3`      | chat       |
| `EmbeddingModelV3`     | embedding  |
| `ImageModelV3`         | image      |
| `SpeechModelV3`        | speech     |
| `TranscriptionModelV3` | speech     |
| `RerankingModelV3`     | reranker   |
| `VideoModelV3`         | video      |

## Model capability descriptors

`@ai-toolkit/capabilities` is the single source of truth for per-model detail.
Each `ModelCapabilityDescriptor` carries:

- `id` (`provider/model`) and `provider`
- `capabilities` (`chat`, `vision`, `embedding`, `reasoning`, ...) and `runtimes`
- `streaming`, `toolCalling`, `structuredOutput` support flags
- `contextWindow` (tokens)
- `pricing` — `input`/`output` in `currency` per `unit` (USD per 1k tokens for
  `token`, matching `@ai-toolkit/observability-cost`), plus a coarse `tier`
  (`economy` | `standard` | `premium`)
- `status` (`active` | `deprecated` | `preview`)

List prices live in `DEFAULT_MODEL_PRICING` and are attached to
`DEFAULT_MODEL_DESCRIPTORS` by ID. `createDefaultModelCatalog()` returns a
queryable `ModelCatalog`; `catalog.list()` filters by capability, runtime,
feature flags, minimum context window, and maximum pricing tier.

Selection helpers used by routing policy:

- `modelRejectionReasons(model, requirements)` — explicit fail-closed reasons a
  model is ineligible (missing capability, feature, context window, provider
  allow/deny list, pricing tier, deprecation, missing pricing).
- `selectModels(catalog, requirements, { preference, limit })` — returns ranked
  eligible models (`ordered`, `cheapest`, `largest-context`, `highest-tier`).
- `estimateModelCost(model, usage)` — list-cost estimate, `undefined` when the
  model has no pricing (never invents `$0`).

## Source of truth

- `packages/foundation/capabilities/src/index.ts` — `ModelCapability`, `ModelCapabilityDescriptor`, `DEFAULT_MODEL_PRICING`, `DEFAULT_MODEL_DESCRIPTORS`, selection helpers
- `tools/scripts/generate-capability-matrix.mjs` — generates `build/capability-matrix.json`
- Per-provider `src/*-provider.ts` export surfaces (Phase B reconciliation)
- `packages/gateway/core/src/*-model-settings.ts` — gateway model catalog
- `tools/scripts/generate-package-docs.mjs` — generated package/conformance docs (`pnpm docs:packages`)

## How to regenerate

```bash
pnpm arch:capabilities   # regenerate build/capability-matrix.json
pnpm arch:capabilities:check  # verify it's up to date (CI)
```
