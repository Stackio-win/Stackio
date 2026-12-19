create table models (
  id text primary key,
  provider text not null,
  name text not null,
  blurb text,
  context_tokens integer,
  in_micro bigint not null,
  out_micro bigint not null,
  tier text not null check (tier in ('free', 'standard', 'large')),
  available boolean not null default true,
  updated_at timestamptz not null default now()
);

-- Filters available models by pricing tier for catalog and routing queries.
create index models_tier_available_idx on models (tier, available);

-- Sorts the model catalog by input token price.
create index models_in_micro_idx on models (in_micro);

-- A price row is appended only when a price actually changed, never on every poll.
create table model_prices (
  model_id text not null references models(id),
  in_micro bigint not null,
  out_micro bigint not null,
  observed_at timestamptz not null default now()
);

-- Serves fetching the latest price and historical price changes for a model.
create index model_prices_model_id_observed_at_idx on model_prices (model_id, observed_at desc);
