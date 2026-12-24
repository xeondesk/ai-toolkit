# @ai-toolkit/capabilities

Single source of truth for model capabilities, per-model detail, and list pricing.

- `DEFAULT_PROVIDER_CAPABILITIES` — provider-level capability profiles.
- `DEFAULT_MODEL_PRICING` — list prices per model ID (USD per unit, with a
  coarse `tier`: `economy` | `standard` | `premium`).
- `DEFAULT_MODEL_DESCRIPTORS` / `createDefaultModelCatalog()` — per-model
  descriptors with capabilities, runtimes, streaming, tool calling, structured
  output, context window, and pricing.
- `selectModels(catalog, requirements, options)` / `modelRejectionReasons` /
  `estimateModelCost` — requirement-based, deterministic model selection used
  by policy-aware routing.
