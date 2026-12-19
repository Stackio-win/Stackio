alter table sweeps drop constraint if exists sweeps_kind_check;

alter table sweeps
  add constraint sweeps_kind_check
  check (kind in ('holds', 'topups', 'holders', 'snapshot', 'models', 'lots', 'check'));

alter table holds
  add column if not exists prompt_tokens integer not null default 0,
  add column if not exists delivered_tokens integer not null default 0,
  add column if not exists lookup_attempts integer not null default 0;
