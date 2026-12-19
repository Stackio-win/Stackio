create extension if not exists citext;

create table accounts (
  address citext primary key,
  position bigint not null,
  credit_micro bigint not null default 0,
  spent_micro bigint not null default 0,
  earn_mark bigint not null default 0,
  blocked boolean not null default false,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);

-- Orders and counts accounts by signup order for the first-N starter credit offer.
create index accounts_position_idx on accounts (position);

-- The balance is the sum of delta_micro for an address. accounts.credit_micro
-- is a cache the application keeps in step inside the same transaction, and a
-- nightly check compares the two.
create table ledger (
  id bigserial primary key,
  address citext not null references accounts(address),
  delta_micro bigint not null,
  kind text not null check (
    kind in (
      'topup',
      'hold',
      'settle',
      'refund',
      'earn_claim',
      'earn_expiry',
      'grant',
      'adjustment'
    )
  ),
  ref text,
  created_at timestamptz not null default now()
);

-- Deduplicates idempotent ledger writes when the same event ref is retried.
create unique index ledger_kind_ref_uidx on ledger (kind, ref) where ref is not null;

-- Serves paginated account ledger history ordered newest first.
create index ledger_address_created_at_idx on ledger (address, created_at desc);

create table sessions (
  id text primary key,
  address citext not null references accounts(address),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  user_agent text,
  ip_hash text
);

-- Looks up and revokes all sessions belonging to an account.
create index sessions_address_idx on sessions (address);

-- Serves active session lookup and expired session cleanup.
create index sessions_active_expires_at_idx on sessions (expires_at) where revoked_at is null;

create table nonces (
  nonce text primary key,
  address citext not null,
  created_at timestamptz not null default now(),
  used_at timestamptz
);

-- Serves periodic cleanup of expired sign-in nonces.
create index nonces_created_at_idx on nonces (created_at);

create table rate_limits (
  key text not null,
  window_start timestamptz not null,
  count integer not null default 0,
  primary key (key, window_start)
);

-- Serves pruning of expired rate-limit window rows.
create index rate_limits_window_start_idx on rate_limits (window_start);
