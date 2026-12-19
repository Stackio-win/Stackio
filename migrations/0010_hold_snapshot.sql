-- Store the exact opening per-million prices, markup, and refresh timestamps on every hold.
alter table holds
  add column if not exists in_micro_per_million bigint,
  add column if not exists out_micro_per_million bigint,
  add column if not exists markup_bps integer,
  add column if not exists priced_at timestamptz,
  add column if not exists price_refreshed_at timestamptz;
