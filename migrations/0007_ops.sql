create table sweeps (
  id bigserial primary key,
  kind text not null check (kind in ('holds', 'topups', 'holders', 'snapshot')),
  started_at timestamptz not null,
  finished_at timestamptz,
  processed integer not null default 0,
  error text
);

-- Inspects the most recent sweep run for each background job kind.
create index sweeps_kind_started_at_idx on sweeps (kind, started_at desc);

-- Audit records every action that moves money or changes access, so an
-- incident can be reconstructed.
create table audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor citext,
  action text not null,
  detail jsonb
);

-- Reads the audit log ordered newest first.
create index audit_at_idx on audit (at desc);
