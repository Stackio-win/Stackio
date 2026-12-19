alter table ledger drop constraint if exists ledger_kind_check;
alter table ledger
  add constraint ledger_kind_check check (
    kind in (
      'topup',
      'hold',
      'settle',
      'refund',
      'earn_claim',
      'earn_expiry',
      'grant',
      'adjustment',
      'gpu_buy',
      'gpu_market_buy',
      'gpu_market_sell',
      'gpu_expiry_refund'
    )
  );

-- Market prices stay NULL until synced from open price feeds; never seeded with guesses.
create table gpu_catalog (
  key text primary key,
  gpu_id integer unique not null,
  name text not null,
  token_prefix text not null,
  blurb text not null,
  buyable boolean not null default false,
  market_micro bigint,
  low_30d_micro bigint,
  high_30d_micro bigint,
  change_30d_bps integer,
  providers integer,
  sources_json jsonb,
  price_updated_at timestamptz,
  sort_order integer not null
);

-- Orders the GPU market board and buy selector consistently.
create index gpu_catalog_sort_idx on gpu_catalog (sort_order asc);

create table gpu_price_history (
  gpu_key text not null references gpu_catalog(key),
  day date not null,
  price_micro bigint not null check (price_micro > 0),
  source text not null,
  observed_at timestamptz not null default now(),
  primary key (gpu_key, day, source)
);

-- Serves 30-day GPU price history charts and low/high range calculations.
create index gpu_price_history_key_day_idx on gpu_price_history (gpu_key, day desc);

create table gpu_price_state (
  id integer primary key check (id = 1),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  status text not null default 'never' check (status in ('never', 'populated', 'empty')),
  sources_json jsonb,
  last_error text
);

create table gpu_series (
  id bigserial primary key,
  symbol text unique not null,
  gpu_key text not null references gpu_catalog(key),
  term_days integer not null check (term_days in (30, 90, 180)),
  premium_bps integer not null check (premium_bps >= 0 and premium_bps <= 5000),
  markup_bps integer not null check (markup_bps >= 0 and markup_bps <= 2000),
  expiry_fee_bps integer not null check (expiry_fee_bps >= 0 and expiry_fee_bps <= 2000),
  expires_at timestamptz not null,
  cap_micro_hours bigint not null check (cap_micro_hours > 0),
  sold_micro_hours bigint not null default 0 check (sold_micro_hours >= 0),
  reserve_micro bigint not null default 0 check (reserve_micro >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- Serves active series lookup per GPU on /buy and /market.
create index gpu_series_gpu_active_idx on gpu_series (gpu_key, active, expires_at);

create table gpu_hour_lots (
  id text primary key,
  address citext not null references accounts(address),
  series_id bigint not null references gpu_series(id),
  gpu_key text not null references gpu_catalog(key),
  symbol text not null,
  hours_micro bigint not null check (hours_micro >= 0),
  listed_micro bigint not null default 0 check (listed_micro >= 0),
  locked_price_micro bigint not null check (locked_price_micro > 0),
  pre_markup_price_micro bigint not null check (pre_markup_price_micro > 0),
  expires_at timestamptz not null,
  swapped_back_at timestamptz,
  source_kind text not null check (source_kind in ('mint', 'market')),
  source_ref text not null,
  created_at timestamptz not null default now()
);

-- Deduplicates retries on both primary buys and secondary market fills.
create unique index gpu_hour_lots_source_uidx on gpu_hour_lots (source_kind, source_ref);

-- Serves /hours holdings table and /market seller balance checks.
create index gpu_hour_lots_address_expiry_idx on gpu_hour_lots (address, expires_at);

create table gpu_market_listings (
  id bigserial primary key,
  seller citext not null references accounts(address),
  series_id bigint not null references gpu_series(id),
  gpu_key text not null references gpu_catalog(key),
  symbol text not null,
  total_micro_hours bigint not null check (total_micro_hours >= 10000),
  remaining_micro_hours bigint not null check (remaining_micro_hours >= 0),
  price_micro bigint not null check (price_micro > 0),
  expires_at timestamptz not null,
  state text not null check (state in ('open', 'filled', 'cancelled')),
  client_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Deduplicates retried list submissions per seller.
create unique index gpu_market_listings_seller_client_uidx on gpu_market_listings (seller, client_key);

-- Serves open orderbook sorting by series and lowest hourly price.
create index gpu_market_listings_open_idx on gpu_market_listings (state, expires_at, series_id, price_micro);

-- Serves the "Only mine" filter on /market.
create index gpu_market_listings_seller_state_idx on gpu_market_listings (seller, state);

-- Tracks exact lot allocations backing each market listing so cancellations and fills reconcile cleanly.
create table gpu_listing_reservations (
  listing_id bigint not null references gpu_market_listings(id),
  lot_id text not null references gpu_hour_lots(id),
  hours_micro bigint not null check (hours_micro >= 0),
  primary key (listing_id, lot_id)
);

-- Serves lot release lookups when a listing is filled or cancelled.
create index gpu_listing_reservations_lot_idx on gpu_listing_reservations (lot_id);

create table gpu_market_trades (
  id text primary key,
  listing_id bigint not null references gpu_market_listings(id),
  buyer citext not null references accounts(address),
  seller citext not null references accounts(address),
  buyer_lot_id text not null references gpu_hour_lots(id),
  hours_micro bigint not null check (hours_micro > 0),
  price_micro bigint not null check (price_micro > 0),
  cost_micro bigint not null check (cost_micro > 0),
  fee_micro bigint not null default 0 check (fee_micro >= 0),
  seller_proceeds_micro bigint not null check (seller_proceeds_micro >= 0),
  client_key text not null,
  created_at timestamptz not null default now()
);

-- Deduplicates retried market buy requests per buyer.
create unique index gpu_market_trades_buyer_client_uidx on gpu_market_trades (buyer, client_key);

-- Serves recent trades lookup per buyer and seller.
create index gpu_market_trades_buyer_created_idx on gpu_market_trades (buyer, created_at desc);
create index gpu_market_trades_seller_created_idx on gpu_market_trades (seller, created_at desc);

insert into gpu_catalog (key, gpu_id, name, token_prefix, blurb, buyable, sort_order) values
  ('rtx4090', 0, 'RTX 4090',  'sRTX4090', '24 GB · inference and image models', true,  1),
  ('a100',    1, 'A100 80GB', 'sA100',    '80 GB · fine-tuning workhorse',      true,  2),
  ('h100',    2, 'H100',      'sH100',    '80 GB · training and large models',  true,  3),
  ('h200',    3, 'H200',      'sH200',    '141 GB · large models, long context',true,  4),
  ('b200',    4, 'B200',      'sB200',    '180 GB · Blackwell, fastest training',true, 5),
  ('l40s',    5, 'L40S',      'sL40S',    '48 GB · inference and rendering',    false, 6),
  ('rtx5090', 6, 'RTX 5090',  'sRTX5090', '32 GB · Blackwell consumer flagship',false, 7),
  ('mi300x',  7, 'MI300X',    'sMI300X',  '192 GB · high-memory inference',     false, 8)
on conflict (key) do nothing;

insert into gpu_series (
  symbol, gpu_key, term_days, premium_bps, markup_bps, expiry_fee_bps, expires_at, cap_micro_hours
)
select
  c.token_prefix || '-' || t.days,
  c.key,
  t.days,
  t.premium_bps,
  500,
  500,
  date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' + make_interval(days => t.days),
  500000000
from gpu_catalog c
cross join (
  values
    (30, 200),
    (90, 600),
    (180, 1200)
) as t(days, premium_bps)
where c.buyable = true
on conflict (symbol) do nothing;
