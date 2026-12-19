select
  a.address,
  a.credit_micro,
  coalesce(sum(l.delta_micro), 0)::bigint as ledger_micro,
  (a.credit_micro - coalesce(sum(l.delta_micro), 0))::bigint as diff_micro
from accounts a
left join ledger l on l.address = a.address
group by a.address, a.credit_micro
having a.credit_micro <> coalesce(sum(l.delta_micro), 0);
