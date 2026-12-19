-- The guest limit is enforced twice, once per guest id and once per ip_hash
-- per day, so clearing cookies does not reset it.
create table guests (
  id text primary key,
  ip_hash text not null,
  messages integer not null default 0,
  created_at timestamptz not null default now(),
  last_at timestamptz
);

-- Sums daily guest message counts by ip_hash.
create index guests_ip_hash_created_at_idx on guests (ip_hash, created_at);
