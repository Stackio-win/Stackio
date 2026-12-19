create table earn_transfers (
  block_number bigint not null,
  log_index integer not null,
  from_addr citext not null,
  to_addr citext not null,
  value numeric(78,0) not null,
  primary key (block_number, log_index)
);

-- Serves reversing transfer rows above a reorg rewind block.
create index earn_transfers_block_number_idx on earn_transfers (block_number);
