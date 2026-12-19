-- Credit is set aside before a reply starts and settled at the real cost
-- afterwards, so an account can never spend past its balance. gen_id lets the
-- real cost be looked up when a stream was cut short. A sweep releases any
-- hold older than ten minutes.
create table holds (
  id text primary key,
  address citext not null references accounts(address),
  amount_micro bigint not null,
  gen_id text,
  model_id text not null,
  state text not null check (state in ('open', 'settled', 'released')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  actual_micro bigint
);

-- Sums open holds for an account when computing spendable credit.
create index holds_address_state_idx on holds (address, state);

-- Finds stale open holds older than ten minutes for the release sweep.
create index holds_open_created_at_idx on holds (created_at) where state = 'open';

-- The primary key is the payer and their nonce, so one signed authorization
-- can only ever be credited once, however many times it is submitted.
create table topups (
  id text primary key,
  address citext not null references accounts(address),
  amount_micro bigint not null,
  treasury citext not null,
  state text not null check (state in ('signed', 'sent', 'credited', 'failed', 'review')),
  "authorization" text not null,
  valid_before bigint not null,
  from_block bigint not null,
  tx_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Serves the top-up sweep polling pending, sent, and retryable authorizations.
create index topups_state_updated_at_idx on topups (state, updated_at);

-- Lists an account's top-up history ordered newest first.
create index topups_address_created_at_idx on topups (address, created_at desc);
