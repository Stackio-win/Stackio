-- Only the hash is stored. The full key is shown once, at creation, and
-- never again.
create table api_keys (
  id text primary key,
  address citext not null references accounts(address),
  name text not null,
  hash text not null,
  last_four text not null,
  spend_cap_micro bigint,
  spent_micro bigint not null default 0,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

-- Lists active API keys for an account in the UI and management endpoints.
create index api_keys_active_address_idx on api_keys (address) where revoked_at is null;

-- Authenticates incoming API requests by sha256 key hash.
create unique index api_keys_hash_uidx on api_keys (hash);
