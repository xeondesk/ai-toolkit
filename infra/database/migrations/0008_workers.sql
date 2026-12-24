-- Worker registry (blueprint 05 §3): a worker process registers its identity
-- and advertised capabilities, then heartbeats a lease-like TTL row. Health
-- (`online` | `stale` | `draining`) is derived against `expires_at` on read.
create table if not exists workers (
  worker_id text primary key,
  capabilities jsonb not null default '[]'::jsonb,
  state text not null default 'active' check (state in ('active', 'draining')),
  version text,
  metadata jsonb not null default '{}'::jsonb,
  started_at timestamptz not null,
  last_heartbeat_at timestamptz not null,
  expires_at timestamptz not null
);

create index if not exists workers_state_expires_idx
  on workers (state, expires_at);
