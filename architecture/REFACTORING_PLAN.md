# Refactoring Plan — Aligning the Monorepo with `architecture/PLAN/`

**Status:** In progress — Phase 0 skeleton landed (contracts, domain, control-plane, api, cli, infra); Phase 1 core landed (`repo-index`, `architecture-graph`, `context-engine`, `services/repository-indexer`); Phase 2 core landed (`model-router`, `model-adapters`, `tool-registry`, `agent-runtime`, `agent-planner`, `workflow`, `services/workflow-worker`). Phase 3 core landed (`platform/sandbox` WorkspacePort with git-worktree + Docker container backends, `platform/workspace-tools`, `services/verification-service` with ed25519-signed manifests, worker leases with fencing tokens). Phase 4 core landed (role-aware plan DAG — analyst/architect/implementer/test-engineer/security+independent reviewers with parallel-safe read-only steps, bounded repair loop `needs_changes→planning`, level-based parallel execution, `services/publisher` with full manifest re-validation → draft PR only, `platform/agent-evals` harness). Phase 4.1 hardening landed: `createAiToolkitModelPort` — real `ModelPort` over the `LanguageModelV3` provider interface (tool specs flow through `ModelRequest.tools`, agent-runtime populates them from the capability registry, completed outcomes carry `AgentUsage`); publisher treats candidates as immutable (patch artifact hash-checked against the signed manifest, independent recompute on a fresh worktree at the pinned base SHA — the agent workspace is never read — single-use manifests/approvals, approval binding extended to repository/base/branch, provider re-verifies staged tree + remote base before a non-force push); worker repair loop detects no-progress candidates and enforces `constraints.deadlineSeconds`; evals report aggregate usage/cost. Publication wiring landed: task artifacts/approvals persisted in the control-plane store, `POST /v1/tasks/:id/{artifacts,approvals,publish}` + `aitk task {artifacts,approve,publish}`, worker persists the signed manifest + candidate patch as artifacts, and `publish` drives `verified → awaiting_publication_authorization → publishing → completed` through the publisher port. Remote snapshot acquisition landed as clone-at-SHA → temp checkout (`services/repository-indexer` `acquire`/`indexRemote`). Durable task persistence landed: `createPostgresTaskStore` (`pg` driver) implements the full `TaskStore` port — tasks/plans/artifacts/approvals/events — over `infra/database` migrations 0001+0002, with `DATABASE_URL`-gated integration tests and `apps/api` auto-selecting it; the in-memory store remains the dev default. SSE task event stream landed (`GET /v1/tasks/:id/events/stream` — replay + poll until terminal). Atomic persistence landed: `TaskStore.saveWithEvents`/`insertWithEvents` commit task state and domain events in one transaction (Postgres) with in-memory fallback. Durable worker leases landed: `LeaseManager` is now async and `createPostgresLeaseManager` (`pg`) upserts one `worker_leases` row per job with monotonic fencing tokens (migration 0003 unique index), surviving worker restarts. GitHub publication landed: `createGitHubProvider` pushes the verified candidate branch over authenticated HTTPS and opens a draft PR via the REST API (same worktree/tree-hash/base-pin checks as the local provider, shared `createCandidateWorktree`), and `createGitHubAppTokenProvider` mints cached installation tokens from an App JWT. `GitProviderPort.createDraftPr` now receives `task.repository` coordinates. Publisher composition landed: `apps/api` builds the publisher from env (`AITK_VERIFICATION_PUBLIC_KEY*`, `AITK_GIT_PROVIDER=local|github`, `AITK_REPOSITORY_PATHS`/`AITK_REPOSITORY_ROOT`, GitHub token or App credentials), and replay protection is durable via `createPostgresReplayProtection` (migration 0004 `publication_reservations`) when `DATABASE_URL` is set. Object storage landed: `packages/platform/object-store` (`ObjectStore` port, `createFsObjectStore`, `createS3ObjectStore` for S3/MinIO via `@aws-sdk/client-s3`); MinIO enabled in `infra/compose`; `repository-indexer` persists content-addressed index blobs (`indexes/<repo>/<sha>/<sha256>.json`) when configured. Transactional outbox landed for the task aggregate: the Postgres store writes every domain event into `outbox_events` inside the same transaction as task state (`insertEventRows`), and `createOutboxRelay` delivers unpublished rows to an `EventTransport` at-least-once, marking `published_at` only after successful publish. Concrete transports landed in control-plane (`createWebhookTransport`, `createLoggingTransport`, `createBroadcastTransport`), and `apps/api` starts the relay from env when `DATABASE_URL` is set (`startOutboxFromEnv`: `AITK_EVENTS_WEBHOOK_URL`/`AITK_EVENTS_WEBHOOK_HEADERS`, `AITK_EVENTS_LOG=1`, `AITK_OUTBOX_INTERVAL_MS`). Workflow durability spec landed: `architecture/specs/postgres-workflow-engine.md` — Postgres re-execution semantics, migration 0005, versioned manifests/step-handler registry, run/step claiming with fencing, recovery, retry/cancellation semantics, and a crash-injection test matrix. D1+D2 landed: `services/workflow-engine` (`@ai-toolkit/durable-workflow-engine`) implements `createPostgresWorkflowEngine` — manifest+input pinned `task_runs`, per-step `task_steps` rows with `step_key`/`attempt`/lease+fencing, `workflow_step_attempts` audit, `FOR UPDATE SKIP LOCKED` claiming, memoized replay via `output_json`, `StepRetryPolicy` backoff, `cancel_requested`+AbortSignal cancellation, and fencing-guarded terminal writes; the `DATABASE_URL`-gated crash-injection suite covers completion chaining, mid-run crash recovery with memoization, retry policy, terminal failure, missing handler version, lease contention/reclaim, and cancellation (7/7). D3+D4 landed: `services/workflow-worker` executes plans as pinned `task_execution_v1` manifests on the durable engine when `durableEngine`+`planLevelExecutor` are injected (`plan-level-handler.ts` — versioned `plan_level_executor@1` handler with per-run executor binding, `groupPlanLevels`, `buildTaskExecutionManifest`); agent assignments memoize through `AgentRunMemo`/`agent_runs.idempotency_key` (`createPostgresAgentRunMemo`, migration 0005 `output_json`), and `createDurableWorkerStack` is the composition root. The worker suite is 13/13 with `DATABASE_URL` including a durable end-to-end run to `verified`. Snapshot tarball object-storage backing landed: `acquireSnapshot`/`indexRemote` accept an `objectStore` — misses clone+verify+publish a `git archive` tarball at `snapshots/<repo>/<sha>/tree.tar`, hits extract it without cloning (no `.git`; integrity anchored by the content-pinned key + recorded sha256). Approval service (durable human intervention) landed: `ApprovalRequest` contract + migration 0006 `approval_requests`, `TaskStore` request persistence (pg + in-memory), control-plane `requestApproval`/`listApprovalRequests`/`getApprovalRequest`/`decideApprovalRequest` with manifest-bound snapshots, lazy expiry (`approval.expired`), stale-candidate fail-closed on decision, auto-created pending request on approval-required publish, API endpoints (`/v1/tasks/:id/approval-requests`, `/v1/approval-requests`, `/v1/approval-requests/:id/decision`) and CLI (`aitk approvals`, `aitk task request-approval`). Model-driven planner/reviewer landed: `agent-planner` gained `createModelPlanner` (ModelPort → JSON plan DAG → normalize/validate → optional reviewer pass → heuristic fallback) and `createModelPlanReviewer`, plus the async `TaskPlanner`/`PlanReviewer` ports now used by control-plane `createPlan` and the worker; model output is untrusted — kinds/roles validated, capabilities intersected with an allowlist, DAG validated, oversized/cyclic plans rejected. Evaluation baseline landed: `agent-evals` gained versioned JSON datasets (`datasets/v1/core.json` — 8 cases across analysis/implementation/testing/review/planning/documentation), `loadEvalDataset`/`datasetToEvalCases` (declarative expectations → scorers), `runEvalBaseline` (dataset-tagged `EvalReport`), and `compareEvalReports` (pass-rate/safety/usage deltas + per-case regressions/improvements for baseline-vs-candidate evidence). Deployed worker entrypoint landed: `apps/worker` (`@ai-toolkit/worker`, `pnpm --filter @ai-toolkit/worker start`) — `createTaskPoller` discovers `submitted` tasks via `TaskStore.listByStatus` (new port method, pg + in-memory) and drives `runTask` with bounded concurrency and abort-on-stop; `createWorkerFromEnv` composes everything from env — Postgres task store + `createDurableWorkerStack` + `createPostgresLeaseManager` when the database URL is set (in-memory dev mode otherwise), model ports + `ModelRouter` from `AITK_MODEL_PROVIDER`/`AITK_MODEL_ID` (+ `AITK_<PROVIDER>_API_KEY` or the provider-standard key; `fake` for dev), opt-in model planner via `AITK_MODEL_PLANNER=1`, repository checkouts via `AITK_REPOSITORY_PATHS`/`AITK_REPOSITORY_ROOT`, and the verification service with optional persistent ed25519 key (`AITK_VERIFICATION_PRIVATE_KEY*`) and env checks (`AITK_VERIFICATION_CHECKS`). Verified: worker 8/8 with a live database including a durable end-to-end task-to-verified run through the real composition root; workflow-worker 17/17. Task crash-resume landed: `runTask` is phase-aware (resumes `validating`…`needs_changes` via forward-only transitions, `verifying` verifies the surviving candidate without re-running the plan), `WorkspaceSpec.reuseExisting` attaches to surviving git worktrees preserving uncommitted candidate edits, agent-run memo keys are stable across durable runs (`${taskId}:${planId}:level_i:stepId`) so completed steps replay, the poller claims intermediate statuses, and a stale-lease guard prevents zombie workers from failing tasks they lost. Covered by `resume.test.ts` (5 scenarios). Phase 5 worker identity landed: `WorkerRegistry` port (`createInMemoryWorkerRegistry`, `createPostgresWorkerRegistry` over migration `0008_workers.sql`), control plane `registerWorker`/`heartbeatWorker`/`drainWorker`/`listWorkers` with derived `online`/`stale`/`draining` health, fail-closed heartbeats for unknown workers, worker startup registration + heartbeat + shutdown drain in `apps/worker`, admin inventory `GET /v1/workers`, and CLI `aitk worker status`. Phase 6 IDE extension landed: `apps/vscode` (`aitk-vscode`, VS Code >= 1.95, bundled CommonJS extension) adds a framework-free typed API client over `/v1/*`, Tasks and Approvals Activity Bar tree views with polling + status bar, connect/token storage in VS Code SecretStorage, task submission prefilled from the VS Code Git extension, a task webview (state, plan, artifacts, events, cancel, publish draft PR), tenant-scoped audit/metrics output channels, and an approval UX that displays the exact action + bound candidate (manifest, repository, base SHA, target branch, candidate tree SHA, verification, changed paths, checks) and re-fetches/re-validates the displayed snapshot before posting a decision — buttons stay disabled unless the request is pending and the candidate is verified + bound, and candidate changes fail closed. Webviews use nonce CSP + HTML escaping. Covered by 42 tests including an activation integration test over a mocked `vscode` module and HTTP API. Remaining: a live-model eval baseline run (needs provider credentials) and MinIO live verification.
**Date:** 2026-12-16
**Scope:** Gap analysis of `architecture/PLAN/` (the KhulnaSoft AI Toolkit platform blueprint) against the current repository, and the phased refactoring/migration plan to reach it.

---

## 1. What `PLAN/` actually asks for

The blueprint redefines the product: the unit of work changes from a **model call / agent run** (what the current SDK does) to a **verified engineering task** (repository snapshot → plan DAG → bounded agent runs → isolated workspace → independent verification → authorized draft PR).

Six planes plus a shared foundation:

| Plane                   | Blueprint name                                                                     | Core concern                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Developer experience    | `apps/cli` (Rust), `apps/console` (Next.js), `apps/vscode`, `apps/api`, public SDK | Surfaces over one versioned API                                                  |
| Control & orchestration | `services/control-plane`, `services/workflow-worker`                               | Task domain, planning lifecycle, durable state, scheduling, budgets              |
| Intelligence            | context engine, agent runtime, model router, engineering memory                    | Model selection, bounded agent execution, provenance-aware context               |
| Tools & integrations    | capability registry, MCP/connectors, SCM                                           | Typed, policy-checked operations                                                 |
| Execution fabric        | sandbox, build/test workers, build cache                                           | Disposable isolated workspaces, leased workers                                   |
| Trust & verification    | policy engine, verification service, evidence store, publisher                     | Authorization, candidate integrity, independent checks, draft-PR-only publishing |
| Shared foundation       | PostgreSQL + outbox/inbox, object storage, telemetry                               | Durable business records, large artifacts, event delivery                        |

The blueprint is explicit that the existing SDK (Vercel-AI-SDK-derived `ai-toolkit`) becomes an **adapter** (`packages/model-adapters`), not the domain model (see `PLAN/architecture/11-reference-comparison.md`, ADR-0003).

## 2. Current-state assessment

The repo today is a **133-package TypeScript SDK monorepo** (pnpm + Turborepo). Per `REMAINING_WORK.md`, the scaffold domains were implemented as in-memory baselines in slices 0–6; durable/external adapters remain open.

### What already exists and maps onto the blueprint

| Blueprint need       | Existing asset                                                                | Fit                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Model adapters       | `ai-toolkit` core + 43 `packages/providers/*` + `packages/mcp/*`              | Strong — needs normalization behind a platform-owned port (ADR-0003)                                                              |
| Model routing        | `packages/gateway/core`, `gateway/router`, `foundation/capabilities`          | Partial — capability-driven routing exists; needs task-risk/privacy/budget inputs                                                 |
| Agent runtime        | `packages/agents/*` (core, loop, planner, teams, delegation, skills, harness) | Partial — real loop exists; lacks `AgentAssignment` contract, typed outcomes, budgets, fencing                                    |
| Workflow             | `packages/workflow/*` (engine, durable, scheduler, events, queue)             | Partial — in-memory/durable baseline; blueprint wants a durable engine (Temporal-style) behind a platform-owned interface         |
| Tools / capabilities | `packages/tools/*` (registry, execution, approval, permissions, discovery)    | Partial — good broker primitives; needs capability metadata (risk class, side effects, idempotency) per `PLAN/architecture/06` §3 |
| Policy / security    | `packages/security/*` (auth, rbac, policy, secrets, audit, isolation)         | Partial — deny-by-default pieces exist; needs the expanded principal model (agent run, worker, verifier, publisher)               |
| Context assembly     | `packages/context/*`                                                          | Partial — windowing/routing/compression; no provenance-bound context packs                                                        |
| Semantic retrieval   | `packages/retrieval/*` (in-memory vector, RAG, reranking)                     | Partial — feeds the semantic index layer only                                                                                     |
| Memory               | `packages/memory/*`                                                           | Partial — needs provenance/revision/expiry fields per `PLAN/architecture/03` §10                                                  |
| Sandbox abstraction  | `packages/sandbox/*`                                                          | Weak — fail-closed baseline; **no real isolation backend**                                                                        |
| Telemetry            | `packages/observability/*`                                                    | Partial — in-memory; needs OTel export + security-aware redaction                                                                 |
| Evaluation           | `packages/evals/*`                                                            | Partial — harness exists; needs the blueprint's versioned task-category datasets                                                  |
| Developer tooling    | `packages/tooling/cli`, `devtools`, `codemod`                                 | Reusable for `aitk` CLI (see decision D1)                                                                                         |

### What does not exist at all (all net-new)

- **Domain model & persistence:** no Postgres, no migrations, no ORM/query layer anywhere in the repo (verified: no `pg`/`prisma`/`drizzle`/`kysely`/`typeorm`/`@temporalio` deps). Every entity in `PLAN/architecture/08` §3 (organizations → outbox_events) is greenfield.
- **Contracts:** versioned API/event schemas. `PLAN/contracts/` has examples only.
- **Deployables:** `apps/`, `services/`, `workers/`, `infra/` directories do not exist. `apps/` was previously removed from this repo (see `ENHANCED_REFACTORING_STRUCTURE.md` note) — reintroduction is a deliberate reversal.
- **Repository intelligence:** no AST/symbol/reference/package-graph/architecture-graph indexing. `retrieval` is text-chunk RAG, not the structured index layers in `PLAN/architecture/04`.
- **Execution fabric:** no worker protocol, lease/fencing, job envelopes, workspace manager, or build cache.
- **Trust plane services:** no verification service, evidence manifest signing, or publisher (GitHub App, least-privilege, draft-PR-only).
- **Identity:** `security/auth` manages API keys, not users/orgs/memberships/project authorization.
- **Rust toolchain:** no `Cargo.toml`; blueprint specifies a Rust CLI.

## 3. Gap map — blueprint package → repo location → disposition

Recommended target layout keeps the blueprint's names but nests platform packages under a new `packages/platform/` domain to stay consistent with the repo's domain-based taxonomy (decision D2). `apps/`, `services/`, `workers/`, `integrations/github|git|mcp|issue-trackers`, `infra/` are added at root.

| Blueprint package                     | Proposed repo path                     | Built from / disposition                                                                       |
| ------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `contracts`                           | `packages/platform/contracts`          | New — adopt `PLAN/contracts/*` examples as versioned JSON schemas + generated TS types         |
| `domain`                              | `packages/platform/domain`             | New — Task state machine, entities, invariants (`PLAN/architecture/03` §2, `08` §2)            |
| `model-router`                        | `packages/platform/model-router`       | Seed from `gateway/router` + `foundation/capabilities`; add risk/privacy/budget routing inputs |
| `model-adapters`                      | `packages/platform/model-adapters`     | Wrap `ai-toolkit` + `providers/*` + `mcp/*` behind normalized port (ADR-0003)                  |
| `agent-runtime`                       | `packages/platform/agent-runtime`      | Evolve `agents/core`+`loop`: `AgentAssignment`, typed outcomes, budgets, abort                 |
| `agent-planner`                       | `packages/platform/agent-planner`      | Evolve `agents/planner`: versioned DAG with per-node schema/budget/stop conditions             |
| `context-engine`                      | `packages/platform/context-engine`     | Merge `context/*` assembly + provenance-bound context packs (`04` §7)                          |
| `repo-index`                          | `packages/platform/repo-index`         | **New** — file inventory, symbol/reference/package/test indexes (`04` §3)                      |
| `architecture-graph`                  | `packages/platform/architecture-graph` | **New** — graph schema/query layer (`04` §5)                                                   |
| `memory`                              | `packages/platform/memory`             | Evolve `memory/*` — add provenance, source revision, revalidation                              |
| `workflow`                            | `packages/platform/workflow`           | Port interface over `workflow/*`; durable engine adapter TBD (Temporal candidate)              |
| `tool-registry`                       | `packages/platform/tool-registry`      | Evolve `tools/*` — capability metadata: risk class, side effects, idempotency                  |
| `connector-sdk`                       | `packages/platform/connector-sdk`      | New thin port; `mcp/*` becomes first connector adapter                                         |
| `policy`                              | `packages/platform/policy`             | Evolve `security/policy`+`rbac` — capability policy + expanded principals                      |
| `sandbox`                             | `packages/platform/sandbox`            | Port over `sandbox/*`; real backend required (D3)                                              |
| `build-cache`                         | `packages/platform/build-cache`        | **New** — content-addressed cache interface (`05` §7)                                          |
| `verification`                        | `packages/platform/verification`       | Contracts/runners port; service in `services/verification`                                     |
| `evidence`                            | `packages/platform/evidence`           | **New** — manifest schema, hashing, signing (`07` §6)                                          |
| `telemetry`                           | `packages/platform/telemetry`          | Evolve `observability/*` — OTel spans, redaction, trace hierarchy (`10` §2)                    |
| `evaluation`                          | `packages/platform/evaluation`         | Evolve `evals/*` — task-category datasets, agent scorecards                                    |
| `apps/cli`                            | `apps/cli`                             | Decision D1 — Rust per blueprint vs TS on `tooling/cli`                                        |
| `apps/api` + `services/control-plane` | `apps/api`, `services/control-plane`   | **New** — REST API host + modular domain app (projects, tasks, approvals, audit)               |
| `services/workflow-worker`            | `services/workflow-worker`             | Activities calling agent-runtime/workflow ports                                                |
| `services/repository-indexer`         | `services/repository-indexer`          | Snapshot acquisition + index jobs (initially a workflow activity)                              |
| `services/execution-manager`          | `services/execution-manager`           | Worker registry, leases, fencing, workspace lifecycle                                          |
| `services/verification`               | `services/verification`                | Separate process — independent checks, manifest signing                                        |
| `services/publisher`                  | `services/publisher`                   | Separate process — least-privilege GitHub App, draft PR only                                   |
| `workers/common` + OS workers         | `workers/*`                            | **New** — job envelope protocol, capability advertisement, lease protocol                      |
| `integrations/github                  | git                                    | mcp                                                                                            | issue-trackers` | `integrations/*` | New SCM connectors (existing `packages/mcp` stays an SDK package feeding `connector-sdk`) |
| `infra/*`                             | `infra/*`                              | **New** — compose, migrations, observability, cache, deployment                                |

**Unchanged (SDK product line):** `packages/ai/*`, `packages/providers/*`, `packages/integrations/*` (framework adapters), `packages/ui/*`, `packages/tooling/*`, `packages/foundation/*`, `packages/gateway/*`, `packages/testing/*`. These remain the published SDK; the platform consumes them through `model-adapters`/`connector-sdk` ports rather than importing internals (per blueprint dependency-direction rules).

## 4. Phased refactoring plan

Aligned to the blueprint's delivery phases (`PLAN/12-delivery-roadmap.md`), each phase ending in the blueprint's exit criteria.

### Phase 0 — Foundation and contracts

1. **Workspace restructure:** add `apps/*`, `services/*`, `workers/*`, `integrations/*` (root SCM connectors), `infra/` to `pnpm-workspace.yaml`; add `packages/platform/*` domain glob. Update `validate-structure.mjs` and `check-dependency-direction.mjs` for the new trees. Reintroduce `apps/` deliberately — it was removed before; document why it returns.
2. **`packages/platform/contracts`:** port `PLAN/contracts/{task-spec,agent-contract,event-envelope,verification-manifest}` into versioned schemas (JSON Schema + generated TS). This is the single most important early artifact — everything else references it.
3. **`packages/platform/domain`:** entities + Task state machine from `03` §2 with optimistic-concurrency versioning. Pure domain — no HTTP/db imports (enforce via dep-direction script).
4. **Persistence skeleton:** Postgres + migration tooling decision (D4), schema for the `08` §3 table blueprint (start with organizations, projects, repositories, snapshots, tasks, task_plans, task_runs, task_steps, agent_runs, tool_invocations, artifacts, approvals, policy_decisions, audit_events, outbox_events — defer worker_leases/verifications/evidence_items/memories to their phases).
5. **API skeleton:** `apps/api` + `services/control-plane` with `POST/GET /v1/tasks`, project/repository connect; auth via API-key→principal bridge from `security/auth`.
6. **`aitk` CLI skeleton:** per D1.
7. **Telemetry conventions:** trace hierarchy from `10` §2 as OTel semantic conventions; redaction rules.
8. **ADRs:** adopt `PLAN/decisions/ADR-0001–0012` into the repo's ADR process.

**Exit:** `aitk` auth + project select; API create/read/cancel task; validated audited transitions; contracts compatibility-tested.

### Phase 1 — Repository intelligence

1. `packages/platform/repo-index`: file inventory + ignore rules bound to commit SHA; TS/JS extractor via TypeScript Compiler API; Python AST; Tree-sitter baseline for others.
2. `packages/platform/architecture-graph`: node/edge schema + provenance per `04` §5.
3. `services/repository-indexer`: snapshot acquisition (clone at pinned SHA → object storage), index jobs, incremental reindex with full-reindex parity tests.
4. `packages/platform/context-engine`: context pack format from `04` §7 — every item carries source URI, revision, content hash, trust class.
5. Semantic layer: feed `retrieval/*` embeddings/vector as the semantic index; hybrid retrieval ranking per `04` §6.

**Exit:** indexes bound to SHA; source refs resolve to line ranges; incremental ≡ full on fixtures; secret/vendor exclusions tested.

### Phase 2 — Single-agent task runtime

1. `packages/platform/model-adapters`: normalize `ai-toolkit`/provider responses behind the platform port; conformance tests per ADR-0003.
2. `packages/platform/model-router` v1: capability + cost + privacy-allowlist inputs.
3. `packages/platform/agent-runtime`: `AgentAssignment` contract, typed outcomes (`completed|needs_input|blocked|failed|cancelled`), budget enforcement.
4. `packages/platform/agent-planner`: plan DAG generation + validation against node schema (`03` §3).
5. `packages/platform/tool-registry` + tool broker: wire `tools/*` + `security/policy` into the 9-step broker flow (`03` §7); every invocation gets a `policy_decisions` row.
6. `packages/platform/workflow`: interface + dev/test impl over `workflow/*`; Temporal (or chosen engine) adapter behind the same port.
7. Task event stream: outbox → SSE/WebSocket on `/v1/tasks/{id}/events`.

**Exit:** plan→execute→cancel→resume works; every tool call policy-checked; agent output is an artifact, never applied to a shared branch; budgets enforced.

### Phase 3 — Isolated execution and independent verification

1. `packages/platform/sandbox`: define the workspace port; implement first real backend (decision D3 — container vs microVM).
2. `workers/common` + `workers/linux`: job envelope, capability advertisement, heartbeat, lease + fencing token (`05` §4–5).
3. `services/execution-manager`: worker registry, lease lifecycle, workspace cleanup.
4. `packages/platform/evidence` + `services/verification`: candidate identity (base SHA + tree SHA + patch hash), check runner, signed manifest.
5. `services/publisher`: GitHub App installation, manifest-signature validation, hash recomputation, approval binding check, draft-PR-only.
6. `packages/platform/build-cache`: interface + first content-addressed backend.

**Exit:** agent code runs only in isolated workspaces; fencing rejects stale workers; publisher rejects altered/stale candidates and mismatched approvals; draft PR only.

### Phase 4 — Multi-agent orchestration

Roles (analyst, planner, implementer, test, security reviewer, reviewer, docs) as configurations on the shared `agent-runtime`; parallel steps via separate worktrees + integration step; bounded repair loops (max N, new candidate each cycle); agent eval suite wired to `evaluation`.

**Exit:** parallel isolation or conflict control; typed role I/O; no self-approval; measured improvement over single-agent baseline.

### Phase 5 — Distributed execution and caching

Worker pools (Linux first, then macOS/Windows/GPU per `05` §9 states); capability-based scheduling; remote cache with toolchain-aware keys (`05` §7, ADR-0011); cross-tenant cache isolation tests.

### Phase 6 — Developer workbench

`apps/console` (Next.js) + `apps/vscode`; approval UX bound to exact candidate; audit/trace tenant-scoped views; CLI/API/IDE state agreement.

### Phase 7 — Continuous engineering intelligence

Scheduled scans, architecture drift, dependency/security watch, provenance-aware memory with revalidation, recommendations with evidence.

## 5. Cross-cutting refactoring workstreams

These run alongside the phases and are where most of the _refactoring_ (vs. new-build) effort lives:

- **R1 — Boundary enforcement.** Extend `tools/scripts/check-dependency-direction.mjs` + `validate-structure.mjs` to encode the blueprint rule: domain/contracts packages never import web frameworks, DB clients, provider SDKs, or worker APIs; infra adapters implement ports. Add CODEOWNERS rows for `packages/platform/contracts`, `services/publisher`, `services/verification`, `workers/`.
- **R2 — Contract versioning.** Every public schema in `platform/contracts` is versioned and compatibility-tested from Phase 0; event consumers must tolerate additive fields (`08` §4).
- **R3 — SDK/platform seam.** Platform code must consume `ai-toolkit`/providers only through `model-adapters`/`connector-sdk` ports — never deep imports. Add a lint/dep rule forbidding `services/*` and `packages/platform/*` from depending on `packages/providers/*` directly.
- **R4 — In-memory → durable upgrades.** `workflow/durable`, `memory/storage`, `retrieval/vector`, `sandbox/*`, `observability/*` are in-memory baselines. Each gets a durable/external adapter when its phase lands; the port interfaces should be frozen early to make this a swap, not a rewrite.
- **R5 — Security primitive expansion.** `security/*` principals must grow from "API key owner" to the six blueprint principals (human, automation, agent run, tool invocation, worker, verifier, publisher). Approval objects bind to candidate tree SHA + nonce (`06` §4).
- **R6 — Publish hygiene.** Platform packages start `private: true` (matching the Slice-0 convention); only `contracts`/stable ports get published once versioned. SDK packages keep their existing release flow — two release tracks, clearly separated.
- **R7 — Monorepo build scaling.** 133 packages + apps/services/workers will strain `turbo`. Use `--filter` scoping in CI per deployable; evaluate whether platform apps consume built SDK dist or tsconfig project references.

## 6. Decisions required before Phase 0

| #   | Decision                  | Options                                                        | Recommendation                                                                                                                                             |
| --- | ------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | CLI implementation        | Rust (blueprint) vs TypeScript on `tooling/cli`                | **TypeScript first** for velocity; Rust rewrite only if startup/perf demands. Blueprint's Rust choice is a target-state preference, not a phase-0 blocker. |
| D2  | Platform package location | Blueprint flat `packages/<name>` vs `packages/platform/<name>` | **`packages/platform/`** — preserves domain taxonomy and dep-direction rules already enforced.                                                             |
| D3  | Sandbox isolation backend | Docker containers vs microVM (Firecracker) vs gVisor           | Containers for dev/Phase 3 MVP; microVM for higher-risk workloads per `05` §5 warning.                                                                     |
| D4  | Persistence stack         | Drizzle vs Kysely vs Prisma + migration tooling                | Pick one in Phase 0; schema is greenfield so cost is low either way. Drizzle/Kysely fit the TS monorepo better than Prisma's codegen.                      |
| D5  | Durable workflow engine   | Temporal vs DB-backed custom vs trigger.dev-style              | Temporal-style engine behind `platform/workflow` port per ADR-0004; spike in Phase 2.                                                                      |
| D6  | Single repo vs split      | Keep platform in `khulnasoft/ai-toolkit` vs new repo           | **Same repo** per blueprint; SDK remains the provider/model substrate. Reintroducing `apps/` contradicts the earlier removal — needs explicit sign-off.    |

## 7. Risks

- **Dual product identity.** The repo becomes both a published SDK and a platform. Mitigate with plane boundaries, separate versioning, and clear READMEs; the worst outcome is platform concerns leaking into `ai-toolkit` core.
- **Scope.** The blueprint is a full product (7 phases). Phase 0–3 alone is a large build; resist pulling Phase 4+ work forward — the priority rule in `12-delivery-roadmap.md` is explicit.
- **Build/CI complexity.** Polyglot elements (possible Rust CLI, Temporal, Postgres, object storage) expand the dev environment; `infra/compose` must make local dev reproducible (Phase 0 exit criterion).
- **Contract churn.** `contracts` schemas will be wrong early; version them and treat breaking changes as migration events.
- **Security boundary honesty.** `sandbox/*` and worker isolation are only as strong as deployment config — do not claim isolation from interface shape alone (blueprint §11 warning applies directly to the existing scaffold heritage).

## 8. Suggested immediate next steps

1. Review and approve decisions D1–D6 (especially D6 — reintroducing `apps/`).
2. Create `packages/platform/contracts` + `packages/platform/domain` skeletons and port the four `PLAN/contracts` examples.
3. Stand up Postgres + migration baseline and the `tasks`/`projects`/`repositories` schema subset.
4. Extend `validate-structure.mjs` / `check-dependency-direction.mjs` for `apps|services|workers|packages/platform` before any code lands there.
5. Write the first ADR adopting ADR-0001–0012 into repo convention.
