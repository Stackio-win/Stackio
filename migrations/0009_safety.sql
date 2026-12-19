-- Explicit free-tier flag separates free models from missing or zero prices.
alter table models
  add column if not exists is_free boolean not null default false;

update models
set is_free = true
where tier = 'free'
  and is_free = false;

-- Captures the exact guarded prices at hold open time so settlement cannot drift.
alter table holds
  add column if not exists open_input_price_micro bigint,
  add column if not exists open_output_price_micro bigint,
  add column if not exists price_observed_at timestamptz,
  add column if not exists price_refreshed_at timestamptz;
