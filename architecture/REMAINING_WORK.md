# Remaining Implementation Work — Project Analysis

**Date:** 2026-12-16
**Scope:** What is genuinely still missing across `packages/*`, with evidence and a proposed implementation order.
**Method:** Source scan of every package manifest + `src` tree, cross-checked against `architecture/FUTURE_DOMAINS.md`, `architecture/IMPLEMENTATION_CHECKLIST.md`, and the structure/dependency validators.

---

## 1. Summary

The repository has **133 packages**. The real platform (AI core, 43 providers, gateway, integrations, UI, tooling) is implemented and tested. The **12 newer domains** are not: they contain **66 packages / ~3,400 LOC of interface-only scaffolding** with **4 test files between them**, and in several cases the "implementation" is a no-op that returns fabricated success.

| Metric                                                             | Value                                                       |
| ------------------------------------------------------------------ | ----------------------------------------------------------- |
| New-domain packages                                                | 66                                                          |
| Source LOC (excluding tests)                                       | ~3,438                                                      |
| Test files                                                         | 4 (`security/auth`, `observability/cost`, `gateway/router`) |
| Packages with a `test` script                                      | 3 of 66                                                     |
| Packages with `vitest.config.*`                                    | 3 of 66                                                     |
| Packages marked `stability: beta` + `publishConfig.access: public` | 66 of 66                                                    |
| Packages whose behavior is a no-op / fabricated result             | 63 of 66                                                    |

## Implementation status (updated 2026-12-16)

- **Slice 0 — done:** `CODEOWNERS` and `examples/registry.json` added, stale example build artifacts removed, all 66 scaffold packages now have `vitest.node.config.js` + `test` scripts + contract smoke tests, 63 unimplemented packages marked `private: true`. `validate-structure` has 0 errors (4 ESM-only warnings).
- **Slice 1 — tools + agents core done:** `@ai-toolkit/tools` (canonical `Tool`/`ToolSet`, `ToolRegistry`, typed error classes), `@ai-toolkit/tools-permissions`, `@ai-toolkit/tools-approval`, `@ai-toolkit/tools-execution`, `@ai-toolkit/tools-registry`, `@ai-toolkit/tools-discovery`, and `@ai-toolkit/agents` (`createAgent` built on `ToolLoopAgent`, abortable runs, streaming, usage accounting) are implemented, published (unmarked `private`), and covered by tests. `tooling/cli` and `tooling/codegen` now use the real API.
- **Slice 1 agents subpackages — done:** `@ai-toolkit/agents-loop` (real loop over an Agent with stop/max-iteration control), `@ai-toolkit/agents-planner` (validated decomposition, topological execution, skip/fail semantics), `@ai-toolkit/agents-teams` (in-memory team/member/task coordination with validation), `@ai-toolkit/agents-delegation` (pending/approve/reject delegation with handler execution), `@ai-toolkit/agents-skills` (skill registry/load/engine lookup), and `@ai-toolkit/agents-harness` (provider-backed harness execution, no fake default output) are implemented, un-privated, and tested.
- **Slice 2 security — done:** `@ai-toolkit/security-auth` (fail-closed auth manager/engine; preserves `api-keys.ts`), `@ai-toolkit/security-rbac` (deny-by-default role/permission checks, wildcard support), `@ai-toolkit/security-policy` (allow/deny rule evaluation), `@ai-toolkit/security-secrets` (store/retrieve/rotate with optional encrypt hooks), `@ai-toolkit/security-audit` (in-memory logger/query, engine fan-out), and `@ai-toolkit/security-isolation` (boundary create/enforce/check) are implemented, un-privated, and tested.
- **Slice 3 workflow + sandbox — done:** workflow core/engine/durable/scheduler/events/queue now perform real dependency-ordered execution, checkpoint/restore, event-triggered scheduling, event fan-out, and priority queue state transitions instead of returning fabricated success. Sandbox core/execution/filesystem/network/isolation now fail closed without a backend, enforce config/path/policy validation, and record real execution/network/isolation state.
- **Slice 4 retrieval + evals — done:** retrieval core/embeddings/vector/reranking/indexing/rag provide real in-memory retrieval/indexing, cosine-similarity vector search, reranking, and a RAG pipeline that cites retrieved sources. Evals core/scorers/datasets/experiments/benchmarks/regression run registered evaluators/scorers, version datasets, track experiment lifecycle, and detect metric regressions by threshold.
- **Slice 5 memory/context/observability/gateway — done (in-memory baseline):** memory/context packages provide validated stores, token-budget windowing, deterministic compression/summarization, routing, runtime context tracking, and semantic/episodic/long-term memory primitives. Observability telemetry/logging/metrics/tracing/replay/cost engines record and query real in-memory data (cost pricing module retained). Gateway load balancer routes across registered endpoints (round-robin/least-connections) instead of being an empty registry.
- **Slice 6 AI expansion — baseline done:** `@ai-toolkit/ai-generation`, `@ai-toolkit/ai-multimodal`, `@ai-toolkit/ai-reasoning`, and `@ai-toolkit/ai-structured` are validated registries that delegate to registered implementations and throw on missing providers (no fabricated outputs).
- **Capabilities metadata (started):** `@ai-toolkit/capabilities` now includes `DEFAULT_PROVIDER_CAPABILITIES`, curated `DEFAULT_MODEL_DESCRIPTORS`, `createDefaultModelCatalog()`, and `registerModelDescriptors()` so model catalogs have real registered descriptors and queryable provider/model capability data (baseline; expand per-model coverage over time).
- **Slice 6 capability metadata + docs — done:** `@ai-toolkit/capabilities`
  descriptors now carry per-model context window, streaming/tool-calling/
  structured-output flags, and pricing (`DEFAULT_MODEL_PRICING` with a pricing
  `tier`), with `selectModels`/`modelRejectionReasons`/`estimateModelCost` for
  requirement-based selection. `@ai-toolkit/gateway-router` adds
  `resolveCapabilityRoute` (capability-driven, policy-aware routing, fail
  closed; covered by `capability-routing.test.ts`).
  `architecture/PROVIDER_CONFORMANCE.md` documents the conformance contract,
  verified pilot results, and provider deviations. `pnpm docs:packages`
  generates `architecture/PACKAGE_REFERENCE.md` +
  `content/docs/07-reference/06-package-catalog.mdx` from workspace manifests
  and the capability matrix (`pnpm docs:packages:check` is in
  `pnpm arch:validate`).
- **Provider lifecycle + conformance pilot — done:** `@ai-toolkit/provider` exports the standard provider lifecycle (`createProviderLifecycle`, `createProviderRegistry`, `resolveProviderAuth`, `createProviderRequestHeaders`, `classifyProviderError`, `instrumentProviderModel`, `ProviderAuthenticationError`): fail-closed credential resolution, discovery registry, request header mapping (auth, `traceparent`, user-agent), `do*` telemetry instrumentation, and normalized error categories with retryability. Pilot descriptors `openaiLifecycle`, `anthropicLifecycle`, and `amazonBedrockLifecycle` are exported from their packages and verified with `runProviderLifecycleConformanceTests`. `AITOOLKITError` now registers its marker symbols so `isInstance` checks work. The conformance suite asserts typed 401/429/abort outcomes via `withFetch`, generates speech/transcription/reranking/video checks, and runs a fifth pilot for Amazon Bedrock (9 pass, 1 skipped). Remaining conformance gaps: stream chunk consumption/termination, tool-calling/structured-output checks, and broader provider coverage.
- **Still open / follow-ups:** `@ai-toolkit/foundation/platform` and `packages/testing/test-server` remain private. The in-memory implementations are production-safe baselines but several domains still need durable/external adapters (vector DBs, persistent memory/storage backends, real sandbox backends, model-backed summarization/embeddings/rerankers, OTEL exporters). Provider lifecycle descriptors exist for three pilot providers only — the remaining providers still need descriptors and pilot conformance tests.

`FUTURE_DOMAINS.md` marks all waves "✅ Implemented". That is true only at the **interface/export** level: the types exist and are wired into the workspace and `tsconfig`, but the runtime behavior does not. `architecture/IMPLEMENTATION_CHECKLIST.md` also still has 4 unchecked phase items and 3 unchecked quality gates (see §5).

---

## 2. Domain-by-domain status

| Domain                                     | Packages | LOC | Tests | Status                                                                                |
| ------------------------------------------ | -------- | --- | ----- | ------------------------------------------------------------------------------------- |
| AI expansion (`packages/ai/*`)             | 4        | 153 | 0     | Scaffold — engine registries only                                                     |
| Agents (`packages/agents/*`)               | 7        | 305 | 0     | Scaffold — `execute()` returns empty completed result                                 |
| Tools (`packages/tools/*`)                 | 6        | 225 | 0     | Scaffold — registry exists, executor unimplemented                                    |
| Workflow (`packages/workflow/*`)           | 6        | 236 | 0     | Scaffold — `run()` returns `'completed'` without running steps                        |
| Context (`packages/context/*`)             | 6        | 320 | 0     | Scaffold — in-memory store + substring routing                                        |
| Memory (`packages/memory/*`)               | 6        | 246 | 0     | Scaffold — `Map` store, substring search                                              |
| Retrieval (`packages/retrieval/*`)         | 6        | 220 | 0     | Scaffold — no vector math, no chunking                                                |
| Sandbox (`packages/sandbox/*`)             | 5        | 190 | 0     | Scaffold — `execute()` returns `success: true`, empty output                          |
| Evals (`packages/evals/*`)                 | 6        | 191 | 0     | Scaffold — engine ignores evaluator name, returns `{}`                                |
| Observability (`packages/observability/*`) | 6        | 402 | 1     | Mixed — `cost/pricing.ts` is real; telemetry/tracing/metrics/logging/replay are stubs |
| Security (`packages/security/*`)           | 6        | 415 | 1     | Mixed — `auth/api-keys.ts` is real; `authenticate()` returns `true` unconditionally   |
| Gateway expansion (`packages/gateway/*`)   | 2        | 535 | 2     | `router/routing.ts` + `failure.ts` real; `load-balancer` is a scaffold                |

Per-package detail (LOC, file count, test count) is reproducible with the scan described in §7.

---

## 3. Highest-severity gaps

### G1 — Fabricated success in security-critical paths (critical)

These are not "unfinished"; they are **actively wrong** if published or imported:

- `packages/security/auth/src/index.ts` — `authenticate: async () => true`. Every provider authenticates.
- `packages/security/rbac/src/index.ts` — no permission evaluation; role grants are not checked.
- `packages/sandbox/core/src/index.ts` — `execute()` returns `{ success: true, output: '' }`, ignores the code string, registers sandboxes under `sandbox.constructor.name` (all sandboxes collide on one key).
- `packages/agents/core/src/index.ts` — `execute()` returns `status: 'completed'`, `output: ''`, `steps: 0` regardless of input.
- `packages/workflow/core/src/index.ts` — `run()` returns `'completed'` without executing any step; `cancel()` deletes the definition.

### G2 — Zero test coverage for 63 of 66 packages

No `vitest.config.*`, no `test` script, no `*.test.ts`. `turbo test` therefore silently skips them, so `pnpm test` is green while the code is unimplemented. Only `security/auth`, `observability/cost`, and `gateway/router` are tested.

### G3 — Duplicates existing, tested functionality in `ai-toolkit` core

`packages/ai/core` already ships a real, tested agent runtime (`src/agent/tool-loop-agent.ts`, `Agent`, docs in `content/docs/03-agents`) and `tool()` from `@ai-toolkit/provider-utils`. The new `@ai-toolkit/agents` and `@ai-toolkit/tools` packages re-declare incompatible `Agent`/`Tool` types and do not use core at all — even though `packages/agents/core/package.json` depends on `@ai-toolkit/ai`. Two competing agent APIs will confuse consumers and split the docs.

### G4 — The scaffolding is publishable

All 66 packages are `stability: beta`, non-private, `publishConfig.access: public`, version `0.1.0`, with proper `exports` conditions. A `changeset publish` would ship no-op APIs. Either they get real implementations before release or they should be `private` until then.

### G5 — No consumers

Only four places import these domains, and superficially:

- `packages/tooling/cli/src/index.ts` — `createAgent`, `createMemoryManager`, `createToolRegistry`
- `packages/tooling/codegen/src/index.ts` — `createAgent`, `createToolRegistry`
- `packages/ui/studio/src/index.ts` — `createMemoryManager`, `createContextStore`
- `packages/gateway/router|load-balancer/package.json` — declared deps on `context`/`memory`, unused in source

Nothing in `ai-toolkit`, the gateway, or the providers uses them. There is no end-to-end path where an agent actually calls a model.

### G6 — Documentation missing for 9 domains

`content/docs` has `03-agents` but it documents `ai-toolkit`'s `ToolLoopAgent`, not `@ai-toolkit/agents`. There are no docs pages for workflow, memory, context, retrieval, evals, observability, security, sandbox, or tools.

### G7 — Structure validator errors (small, blocking CI cleanliness)

`node tools/scripts/validate-structure.mjs` reports:

- `Missing root config: CODEOWNERS`
- `Missing examples/registry.json`
- `examples/02-framework-integration/next-langchain` — missing `example.json`
- `examples/02-framework-integration/nuxt-openai` — missing `example.json`

`check-dependency-direction.mjs` passes.

---

## 4. What is actually done (do not redo)

| Area                         | Evidence                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| AI core (`ai-toolkit` 2.0.0) | ~36.5k LOC, extensive tests, agents/tools/structured output/telemetry                       |
| Providers                    | 43 packages, capability matrix generated, conformance suite piloted                         |
| Gateway core                 | 2.0k LOC, policy/routing, API keys, team workspaces                                         |
| Gateway router               | `routing.ts`, `failure.ts` real + tested                                                    |
| Integrations / UI / tooling  | react, vue, svelte, angular, rsc, langchain, llamaindex, elements, studio                   |
| Security API keys            | `security/auth/src/api-keys.ts` — hashing, validation, revocation, tests                    |
| Cost pricing                 | `observability/cost/src/pricing.ts` — price tables, unpriced reporting, tests               |
| Architecture enforcement     | `arch:deps`, `arch:capabilities:check`, `validate-structure` all wired into `arch:validate` |

---

## 5. Unchecked items in `architecture/IMPLEMENTATION_CHECKLIST.md`

- Phase 2a — per-model detail (context window, pricing tier, streaming, tool calling, structured output) in capability descriptors. `ModelCapabilityDescriptor` has the fields, but **no package registers descriptors** (`createModelCatalog` has zero call sites outside `foundation/capabilities`).
- Phase 2b — document provider-specific deviations from the conformance contract.
- Phase 3 — standardize provider lifecycle (discovery, auth, request/response mapping, streaming, telemetry, errors).
- Phase 6 — canonical `Run` model (session → run → step → tool call) and trace/usage/latency/cost dimensions.
- Quality gates — capability-driven gateway decisions; traceability across runtime/gateway/provider; docs generated from package metadata.

---

## 6. Proposed implementation order

Each slice is shippable on its own, ends with tests, and unblocks the next.

### Slice 0 — Safety net (small, do first)

1. Add `vitest.node.config.js` + `test` script to all 66 packages so `turbo test` cannot silently skip them.
2. Mark unimplemented packages `private: true` until Slice 1–4 land, or set `stability: 'alpha'` and add a README warning. Prevents publishing no-ops.
3. Fix the four `validate-structure` errors (CODEOWNERS, `examples/registry.json`, two `example.json`).
4. Add a `coverage-threshold` gate per package.

**Acceptance:** `pnpm test` fails on a package with no tests; `pnpm arch:validate` is clean.

### Slice 1 — Tools + Agents on top of `ai-toolkit` (highest value)

Replace the duplicate types with adapters over `ai-toolkit`'s `tool()`, `ToolLoopAgent`, `generateText`/`streamText`, `stopWhen`.

1. `@ai-toolkit/tools`: registry with schema validation, execution with abort signals, timeouts, streaming results, permission checks, approval gate (async human-in-the-loop), MCP discovery.
2. `@ai-toolkit/agents`: `createAgent` delegating to `ToolLoopAgent`; real step loop, stop conditions, usage accounting, memory/context hooks, cancellation.
3. `agents/loop`, `agents/planner`, `agents/teams`, `agents/delegation`, `agents/skills` built on those primitives.
4. Wire `tooling/cli` and `tooling/codegen` to the real API.

**Acceptance:** an agent run against a mock model produces real steps, tool calls, and usage; tests cover stop conditions, cancellation, and tool failure paths.

### Slice 2 — Memory + Context

1. `memory/core` with a storage interface; `memory/storage` adapters (in-memory first, then one persistent backend).
2. `short-term` (conversation buffer + token budget), `long-term` (persistence + TTL), `semantic` (embeddings + cosine similarity via `@ai-toolkit/retrieval`), `episodic` (event log + recall).
3. `context/window` (token budgeting + eviction), `compression`, `summarization` (model-backed), `routing`, `runtime`.

**Acceptance:** token budget is enforced under eviction; semantic recall returns ranked results; round-trip tests against the storage adapter.

### Slice 3 — Workflow + Sandbox

1. `workflow/core` DSL with real dependency resolution; `engine` executes steps sequentially and in parallel with retries and failure classification.
2. `durable` checkpoint/resume, `scheduler` cron + event triggers, `events` pub/sub, `queue` with backpressure.
3. `sandbox` real execution backend behind an interface; filesystem/network/process policy enforcement; resource limits.

**Acceptance:** a workflow survives a simulated restart mid-run; a sandbox policy violation is rejected, not silently allowed.

### Slice 4 — Retrieval + Evals

1. `retrieval`: chunking, embedding batching (via `ai-toolkit`), vector index (in-memory first), reranking, RAG pipeline with citations.
2. `evals`: datasets with versioning, scorers (exact/match/semantic/LLM-judge), experiments with comparison, benchmarks, regression thresholds.

**Acceptance:** RAG answers cite retrieved chunks; a regression run fails when a metric drops below threshold.

### Slice 5 — Observability + Security completion

1. Canonical `Run` model (session → run → step → tool call) shared by agents/workflow/gateway.
2. `telemetry`, `tracing`, `metrics`, `logging`, `replay` implemented on top of that model; `cost` extended to consume it.
3. `security/rbac`, `policy`, `secrets`, `audit`, `isolation` implemented; `auth`'s `createAuthEngine` must stop returning `true` unconditionally.

**Acceptance:** one correlation ID traces a request from gateway through agent, tool, and provider; RBAC denies by default; audit log records auth failures.

### Slice 6 — Docs + capability metadata

1. Docs pages for all 9 undocumented domains.
2. Register real `ModelCapabilityDescriptor` entries so `createModelCatalog` has data and gateway routing can consume it.

---

## 7. Reproducing this analysis

```bash
# package-level structure + ADR checks
node tools/scripts/validate-structure.mjs

# layer direction
node tools/scripts/check-dependency-direction.mjs

# per-package size and test presence
for d in packages/*/*/; do
  [ -f "$d/package.json" ] || continue
  loc=$(find "$d/src" -name '*.ts' ! -name '*.test.ts' | xargs cat 2>/dev/null | wc -l)
  tests=$(find "$d/src" -name '*.test.ts' | wc -l)
  printf '%-60s %6s LOC  %s tests\n' "$d" "$loc" "$tests"
done
```

---

## 8. Recommendation

Start with **Slice 0 + Slice 1**. Slice 0 is a few hours and removes the "green CI over unimplemented code" risk. Slice 1 is the only place where the platform story becomes real end-to-end, because it connects `@ai-toolkit/agents` and `@ai-toolkit/tools` to the tested `ai-toolkit` core instead of maintaining a parallel fake runtime.
