alter table gpu_hour_lots
  add column if not exists payment_method text not null default 'credit'
    check (payment_method in ('credit', 'onchain_usdg')),
  add column if not exists tx_hash text;

alter table gpu_market_trades
  add column if not exists payment_method text not null default 'credit'
    check (payment_method in ('credit', 'onchain_usdg')),
  add column if not exists tx_hash text;

create table gpu_buy_orders (
  id text primary key,
  address citext not null references accounts(address),
  series_id bigint not null references gpu_series(id),
  hours_micro bigint not null check (hours_micro >= 1000000),
  locked_price_micro bigint not null check (locked_price_micro > 0),
  pre_markup_price_micro bigint not null check (pre_markup_price_micro > 0),
  cost_micro bigint not null check (cost_micro > 0),
  usdg_address citext not null,
  treasury citext not null,
  chain_id integer not null,
  state text not null check (state in ('quoted', 'confirmed', 'cancelled', 'expired')),
  tx_hash text,
  lot_id text references gpu_hour_lots(id),
  client_key text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Deduplicates retried quote creation per wallet and client key.
create unique index gpu_buy_orders_addr_client_uidx on gpu_buy_orders (address, client_key);

-- Prevents claiming the same mainnet USDG transaction hash twice.
create unique index gpu_buy_orders_tx_hash_uidx on gpu_buy_orders (lower(tx_hash)) where tx_hash is not null;

-- Serves active quote cap reservation and sweep expiration queries.
create index gpu_buy_orders_state_expires_idx on gpu_buy_orders (state, expires_at);

create table gpu_market_orders (
  id text primary key,
  listing_id bigint not null references gpu_market_listings(id),
  buyer citext not null references accounts(address),
  seller citext not null references accounts(address),
  hours_micro bigint not null check (hours_micro > 0),
  price_micro bigint not null check (price_micro > 0),
  cost_micro bigint not null check (cost_micro > 0),
  usdg_address citext not null,
  chain_id integer not null,
  state text not null check (state in ('quoted', 'confirmed', 'cancelled', 'expired')),
  tx_hash text,
  trade_id text references gpu_market_trades(id),
  client_key text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Deduplicates retried market order quotes per buyer and client key.
create unique index gpu_market_orders_buyer_client_uidx on gpu_market_orders (buyer, client_key);

-- Prevents claiming the same mainnet USDG transaction hash twice.
create unique index gpu_market_orders_tx_hash_uidx on gpu_market_orders (lower(tx_hash)) where tx_hash is not null;

-- Serves sweep cleanup of unconfirmed market quotes.
create index gpu_market_orders_state_expires_idx on gpu_market_orders (state, expires_at);
