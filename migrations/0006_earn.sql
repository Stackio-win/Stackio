create table earn_state (
  key text primary key,
  value text not null
);

create table earn_holders (
  address citext primary key,
  balance numeric(78,0) not null default 0,
  units bigint not null default 0,
  is_contract boolean
);

-- Ranks token holders by whole-token units descending.
create index earn_holders_units_idx on earn_holders (units desc);

create table earn_days (
  day date primary key,
  block bigint not null,
  pool_micro bigint not null,
  revenue_micro bigint not null default 0,
  fees_micro bigint not null default 0,
  eligible numeric(78,0) not null,
  wallets integer not null,
  claimed_micro bigint not null default 0,
  claims integer not null default 0,
  created_at timestamptz not null default now()
);

create table earn_shares (
  day date not null references earn_days(day),
  address citext not null,
  balance numeric(78,0) not null,
  -- Deliberately the lower of the last two daily balances, so buying just before
  -- a snapshot and selling just after earns nothing. Addresses whose
  -- is_contract is true, and the excluded pool address, are left out of a
  -- snapshot entirely.
  eligible numeric(78,0) not null,
  rank integer not null,
  amount_micro bigint not null,
  claimed_at timestamptz,
  primary key (day, address)
);

-- Displays the daily earn snapshot leaderboard ordered by rank.
create index earn_shares_day_rank_idx on earn_shares (day, rank);

-- Fetches unclaimed daily earn shares for a wallet.
create index earn_shares_unclaimed_address_idx on earn_shares (address) where claimed_at is null;

-- Earned credit lapses, so it is held in dated lots and spent before any
-- purchased credit.
create table earn_lots (
  address citext not null references accounts(address),
  day date not null,
  amount_micro bigint not null,
  left_micro bigint not null,
  expires_at timestamptz not null,
  primary key (address, day)
);

-- Finds active earned credit lots by expiry order for FIFO spend and expiry sweeps.
create index earn_lots_active_expires_at_idx on earn_lots (expires_at) where left_micro > 0;
