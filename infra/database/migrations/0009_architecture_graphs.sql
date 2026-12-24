-- Phase 6: architecture explorer — latest architecture graph per repository
-- (blueprint 04 §9). Derived from the scanner's pinned RepoIndex and tenant
-- scoped by project_id. A newer scan replaces the stored graph for that
-- repository; edge provenance (extractor, source location, revision) lives
-- inside the graph payload.
create table if not exists architecture_graphs (
  project_id text not null,
  repository_id text not null,
  revision text not null,
  graph jsonb not null,
  node_count integer not null,
  edge_count integer not null,
  updated_at timestamptz not null,
  primary key (project_id, repository_id)
);

create index if not exists architecture_graphs_repository_idx
  on architecture_graphs (repository_id);
