alter table holds
  add column if not exists api_key_id text references api_keys(id);

-- Sums open holds per API key when enforcing spend_cap_micro.
create index if not exists holds_api_key_id_state_idx
  on holds (api_key_id, state)
  where api_key_id is not null;
