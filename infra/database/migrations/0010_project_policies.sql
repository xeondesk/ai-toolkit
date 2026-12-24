-- Phase 6: project policies — tenant-scoped guardrails (provider allowlist,
-- network policy, budget caps, required worker capabilities, approval and
-- usage quotas) enforced by the control plane on task submission/publication.
-- One policy per project; `policy` stores the validated input document.
create table if not exists project_policies (
  project_id text primary key,
  policy jsonb not null,
  updated_at timestamptz not null
);
