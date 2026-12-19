import { HARD_BOUNDS } from "./bounds.js";
import { refreshCatalogue } from "./catalogue.js";
import { fetchGenerationUsage } from "./chat.js";
import { withDb, withTransaction } from "./db.js";
import { runDailySnapshot, syncHolders } from "./earn.js";
import { releaseExpiredGpuOrders } from "./gpu.js";
import { refreshGpuPrices } from "./gpu-prices.js";
import { HoldTransitionError, releaseHold, settleHold } from "./meter.js";
import { redactSecrets } from "./security.js";
import { runTopupsSweep } from "./topup.js";

function getInvalidSnapshotReason(hold) {
  if (
    hold.in_micro_per_million === null ||
    hold.out_micro_per_million === null ||
    hold.markup_bps === null ||
    hold.priced_at === null ||
    hold.price_refreshed_at === null
  ) {
    return "missing_price_snapshot";
  }
  const openIn = BigInt(hold.in_micro_per_million);
  const openOut = BigInt(hold.out_micro_per_million);
  const markupBps = Number(hold.markup_bps);
  if (openIn <= 0n || openOut <= 0n) {
    return "invalid_price_snapshot_nonpositive";
  }
  if (
    !Number.isInteger(markupBps) ||
    markupBps < HARD_BOUNDS.MARKUP_BPS.min ||
    markupBps > HARD_BOUNDS.MARKUP_BPS.max
  ) {
    return "invalid_price_snapshot_markup";
  }
  return null;
}

export async function runHoldsSweep(sql, env) {
  const openHolds = await sql`
    select
      id,
      address,
      amount_micro,
      gen_id,
      model_id,
      prompt_tokens,
      delivered_tokens,
      lookup_attempts,
      in_micro_per_million,
      out_micro_per_million,
      markup_bps,
      priced_at,
      price_refreshed_at,
      (created_at <= now() - interval '10 minutes') as is_expired
    from holds
    where state = 'open'
    order by created_at asc
  `;

  let processed = 0;

  for (const hold of openHolds) {
    const invalidReason = getInvalidSnapshotReason(hold);
    if (invalidReason) {
      const res = await releaseHold(sql, {
        holdId: hold.id,
        reason: invalidReason
      });
      if (res.released) {
        console.error(
          JSON.stringify({
            event: "sweep_hold_released_invalid_snapshot",
            holdId: hold.id,
            address: hold.address,
            reason: invalidReason,
            amountMicro: hold.amount_micro
          })
        );
        processed += 1;
      }
      continue;
    }

    try {
      if (hold.gen_id) {
        const usage = await fetchGenerationUsage(env, hold.gen_id);

        if (usage) {
          const res = await settleHold(sql, {
            holdId: hold.id,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens
          });
          if (res.settled || res.released) {
            processed += 1;
          }
          continue;
        }

        const updated = await sql`
          update holds
          set lookup_attempts = lookup_attempts + 1
          where id = ${hold.id}
            and state = 'open'
          returning lookup_attempts
        `;
        const attempts = updated[0]?.lookup_attempts ?? hold.lookup_attempts + 1;

        if (attempts >= 3 && hold.is_expired) {
          const res = await settleHold(sql, {
            holdId: hold.id,
            inputTokens: hold.prompt_tokens,
            outputTokens: hold.delivered_tokens,
            fallbackReason: "upstream_usage_unavailable_after_3_attempts"
          });
          if (res.settled || res.released) {
            processed += 1;
          }
        }
        continue;
      }

      if (hold.is_expired) {
        if (hold.delivered_tokens > 0) {
          const res = await settleHold(sql, {
            holdId: hold.id,
            inputTokens: hold.prompt_tokens,
            outputTokens: hold.delivered_tokens,
            fallbackReason: "missing_generation_id_after_10_minutes"
          });
          if (res.settled || res.released) {
            processed += 1;
          }
        } else {
          const res = await releaseHold(sql, {
            holdId: hold.id,
            reason: "open_over_10_minutes"
          });
          if (res.released) {
            processed += 1;
          }
        }
      }
    } catch (err) {
      if (err instanceof HoldTransitionError) {
        continue;
      }
      throw err;
    }
  }

  const expiredOrdersReleased = await releaseExpiredGpuOrders(sql);
  return processed + expiredOrdersReleased;
}

async function runLotsSweep(sql) {
  return withTransaction(sql, async (tx) => {
    const expiredLots = await tx`
      select address, day, left_micro
      from earn_lots
      where left_micro > 0
        and expires_at <= now()
      order by expires_at asc, day asc
      for update
    `;

    let processed = 0;
    for (const lot of expiredLots) {
      const expiredMicro = BigInt(lot.left_micro);
      const dayStr =
        lot.day instanceof Date
          ? lot.day.toISOString().slice(0, 10)
          : String(lot.day).slice(0, 10);
      const ref = `expiry:${lot.address}:${dayStr}`;

      await tx`
        update earn_lots
        set left_micro = 0
        where address = ${lot.address}
          and day = ${lot.day}
      `;

      const inserted = await tx`
        insert into ledger (address, delta_micro, kind, ref)
        values (${lot.address}, ${(-expiredMicro).toString()}, 'earn_expiry', ${ref})
        on conflict (kind, ref) where ref is not null do nothing
        returning id
      `;

      if (inserted.length > 0 && expiredMicro > 0n) {
        await tx`
          update accounts
          set credit_micro = credit_micro - ${expiredMicro.toString()}
          where address = ${lot.address}
        `;
      }
      processed += 1;
    }

    return processed;
  });
}

export async function runLedgerConsistencyQuery(sql) {
  return sql`
    select
      a.address,
      a.credit_micro::text as credit_micro,
      coalesce(sum(l.delta_micro), 0)::bigint::text as ledger_micro,
      (a.credit_micro - coalesce(sum(l.delta_micro), 0))::bigint::text as diff_micro
    from accounts a
    left join ledger l on l.address = a.address
    group by a.address, a.credit_micro
    having a.credit_micro <> coalesce(sum(l.delta_micro), 0)
  `;
}

async function runCheckSweep(sql) {
  const mismatches = await runLedgerConsistencyQuery(sql);
  if (mismatches.length > 0) {
    await sql`
      insert into audit (actor, action, detail)
      values (
        null,
        'ledger.mismatch',
        ${sql.json({
          count: mismatches.length,
          mismatches: mismatches.slice(0, 20)
        })}
      )
    `;
  }
  return mismatches.length;
}

async function runJob(sql, env, kind, fn) {
  const inserted = await sql`
    insert into sweeps (kind, started_at)
    values (${kind}, now())
    returning id
  `;
  const sweepId = inserted[0].id;

  try {
    const res = await fn();
    if (res && typeof res === "object" && res.skipped) {
      await sql`
        delete from sweeps
        where id = ${sweepId}
           or (kind = ${kind} and error like 'Missing or invalid address config%')
      `;
      return { skipped: true, reason: res.reason };
    }
    const processed = Number(res ?? 0);
    await sql`
      update sweeps
      set finished_at = now(),
          processed = ${processed},
          error = null
      where id = ${sweepId}
    `;
    return { skipped: false, processed };
  } catch (err) {
    const message = redactSecrets(err?.message || String(err), env).slice(0, 1000);
    console.error(JSON.stringify({ event: "sweep_error", kind, error: message }));
    await sql`
      update sweeps
      set finished_at = now(),
          error = ${message}
      where id = ${sweepId}
    `;
    return { skipped: false, error: message };
  }
}

export async function runAllSweeps(env) {
  const results = {};
  await withDb(env, async (sql) => {
    const jobs = [
      ["holds", () => runHoldsSweep(sql, env)],
      ["topups", () => runTopupsSweep(sql, env)],
      ["holders", () => syncHolders(sql, env)],
      ["snapshot", () => runDailySnapshot(sql, env)],
      ["lots", () => runLotsSweep(sql)],
      ["check", () => runCheckSweep(sql)]
    ];
    for (const [kind, fn] of jobs) {
      const outcome = await runJob(sql, env, kind, fn);
      if (outcome.skipped) {
        results[kind] = { ok: true, skipped: true, reason: outcome.reason };
      } else if (outcome.error) {
        results[kind] = { ok: false, error: outcome.error };
      } else {
        results[kind] = { ok: true, processed: outcome.processed };
      }
    }
  });
  console.log(JSON.stringify({ event: "sweeps_complete", results }));
  return results;
}

export async function runCatalogueRefreshCron(env) {
  return withDb(env, async (sql) => {
    let outcome;
    try {
      outcome = await refreshCatalogue(sql, env);
    } catch (err) {
      const message = redactSecrets(err?.message || String(err), env).slice(0, 1000);
      console.error(JSON.stringify({ event: "catalogue_cron_error", error: message }));
      try {
        await sql`
          insert into sweeps (kind, started_at, finished_at, processed, error)
          values ('models', now(), now(), 0, ${message})
        `;
      } catch {
        // Ignore sweep log failures so the cron remains non-fatal.
      }
      return { ok: false, error: message };
    }

    if (!outcome.skipped) {
      try {
        await sql`
          insert into sweeps (kind, started_at, finished_at, processed, error)
          values ('models', now(), now(), ${outcome.written}, null)
        `;
      } catch {
        // Ignore sweep log failures after a successful catalogue transaction.
      }
    }

    console.log(JSON.stringify({ event: "catalogue_cron_complete", ...outcome }));
    return { ok: true, ...outcome };
  });
}

export async function runGpuPriceRefreshCron(env) {
  return withDb(env, async (sql) => {
    let outcome;
    try {
      outcome = await refreshGpuPrices(sql, env);
    } catch (err) {
      const message = redactSecrets(err?.message || String(err), env).slice(0, 1000);
      console.error(JSON.stringify({ event: "gpu_prices_cron_error", error: message }));
      try {
        await sql`
          insert into sweeps (kind, started_at, finished_at, processed, error)
          values ('gpu_prices', now(), now(), 0, ${message})
        `;
      } catch {
        // Ignore sweep log failures so the cron remains non-fatal.
      }
      return { ok: false, error: message };
    }

    if (!outcome.skipped) {
      try {
        await sql`
          insert into sweeps (kind, started_at, finished_at, processed, error)
          values ('gpu_prices', now(), now(), ${outcome.updated}, null)
        `;
      } catch {
        // Ignore sweep log failures after a successful price refresh.
      }
    }

    console.log(JSON.stringify({ event: "gpu_prices_cron_complete", ...outcome }));
    return { ok: true, ...outcome };
  });
}
