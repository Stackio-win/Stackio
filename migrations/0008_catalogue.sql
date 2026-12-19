-- Tracks the real state and last successful timestamp of the upstream model catalogue sync.
create table if not exists catalogue_state (
  id integer primary key check (id = 1),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  status text not null check (status in ('never', 'empty', 'populated')) default 'never',
  model_count integer not null default 0,
  last_error text
);

insert into catalogue_state (id, status, model_count)
values (1, 'never', 0)
on conflict (id) do nothing;
