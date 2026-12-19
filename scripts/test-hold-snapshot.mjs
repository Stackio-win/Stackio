import assert from "node:assert/strict";
import postgres from "postgres";
import { HoldTransitionError, openHold, releaseHold, settleHold } from "../src/meter.js";
import { guardModelPrice } from "../src/priceguard.js";
import { runHoldsSweep } from "../src/sweep.js";

const TEST_ADDRESS = "0x000000000000000000000000000000000000dead";
const TEST_MODEL_A = "__test/snapshot-model-a";
const TEST_MODEL_B = "__test/snapshot-model-b";

async function resetTestEnvironment(sql) {
  await sql`delete from ledger where address = ${TEST_ADDRESS}`;
  await sql`delete from holds where address = ${TEST_ADDRESS}`;
  await sql`delete from audit where actor = ${TEST_ADDRESS}`;
  await sql`
    insert into accounts (address, position, credit_micro, spent_micro)
    values (${TEST_ADDRESS}, 999999999, 1000000, 0)
    on conflict (address) do update set credit_micro = 1000000, spent_micro = 0
  `;
  await sql`
    insert into catalogue_state (id, last_attempt_at, last_success_at, status, model_count)
    values (1, now(), now(), 'populated', 2)
    on conflict (id) do update set
      last_attempt_at = now(),
      last_success_at = now(),
      status = 'populated'
  `;
  for (const [id, inM, outM] of [
    [TEST_MODEL_A, 100000, 200000],
    [TEST_MODEL_B, 400000, 800000]
  ]) {
    await sql`
      insert into models (id, provider, name, blurb, context_tokens, in_micro, out_micro, tier, is_free, available)
      values (${id}, '__test', ${id}, 'test', 8192, ${inM}, ${outM}, 'standard', false, true)
      on conflict (id) do update set in_micro = ${inM}, out_micro = ${outM}, is_free = false, available = true
    `;
    await sql`delete from model_prices where model_id = ${id}`;
    await sql`
      insert into model_prices (model_id, in_micro, out_micro, observed_at)
      values (${id}, ${inM}, ${outM}, now() - interval '10 seconds')
    `;
  }
}

async function testSettleUsesOpeningPriceAfterModelPricesDoubled(sql, env) {
  await resetTestEnvironment(sql);
  const guarded = await guardModelPrice(sql, env, TEST_MODEL_A);
  const opened = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guarded.inMicroPerMillion,
    outMicroPerMillion: guarded.outMicroPerMillion,
    markupBps: guarded.markupBps,
    pricedAt: guarded.pricedAt,
    refreshedAt: guarded.refreshedAt
  });
  assert.equal(opened.ok, true);

  await sql`
    insert into model_prices (model_id, in_micro, out_micro, observed_at)
    values (${TEST_MODEL_A}, 200000, 400000, now())
  `;

  const settled = await settleHold(sql, {
    holdId: opened.holdId,
    inputTokens: 1000,
    outputTokens: 500
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.actualMicro, 200n);
  return { name: "testSettleUsesOpeningPriceAfterModelPricesDoubled", actualMicro: "200" };
}

async function testSweepSettleUsesOpeningPriceAfterModelPricesDoubled(sql, env) {
  await resetTestEnvironment(sql);
  const guarded = await guardModelPrice(sql, env, TEST_MODEL_A);
  const opened = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guarded.inMicroPerMillion,
    outMicroPerMillion: guarded.outMicroPerMillion,
    markupBps: guarded.markupBps,
    pricedAt: guarded.pricedAt,
    refreshedAt: guarded.refreshedAt
  });
  assert.equal(opened.ok, true);

  await sql`
    update holds
    set delivered_tokens = 500,
        created_at = now() - interval '15 minutes'
    where id = ${opened.holdId}
  `;

  await sql`
    insert into model_prices (model_id, in_micro, out_micro, observed_at)
    values (${TEST_MODEL_A}, 200000, 400000, now())
  `;

  const processed = await runHoldsSweep(sql, env);
  assert.ok(processed >= 1);

  const [holdRow] = await sql`
    select state, actual_micro
    from holds
    where id = ${opened.holdId}
  `;
  assert.equal(holdRow.state, "settled");
  assert.equal(holdRow.actual_micro, "200");
  return { name: "testSweepSettleUsesOpeningPriceAfterModelPricesDoubled", actualMicro: "200" };
}

async function testNullAndInvalidSnapshotReleasesInFullWithAudit(sql, env) {
  await resetTestEnvironment(sql);
  const guarded = await guardModelPrice(sql, env, TEST_MODEL_A);
  const opened = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guarded.inMicroPerMillion,
    outMicroPerMillion: guarded.outMicroPerMillion,
    markupBps: guarded.markupBps,
    pricedAt: guarded.pricedAt,
    refreshedAt: guarded.refreshedAt
  });
  assert.equal(opened.ok, true);

  await sql`
    update holds
    set in_micro_per_million = null,
        out_micro_per_million = null,
        markup_bps = null,
        priced_at = null,
        price_refreshed_at = null
    where id = ${opened.holdId}
  `;

  const resNull = await settleHold(sql, {
    holdId: opened.holdId,
    inputTokens: 1000,
    outputTokens: 500
  });
  assert.equal(resNull.settled, false);
  assert.equal(resNull.released, true);
  assert.equal(resNull.reason, "missing_price_snapshot");

  const [acct] = await sql`
    select credit_micro
    from accounts
    where address = ${TEST_ADDRESS}
  `;
  assert.equal(acct.credit_micro, "1000000");

  const auditRows = await sql`
    select action, detail
    from audit
    where actor = ${TEST_ADDRESS}
      and action = 'hold.released'
      and detail->>'holdId' = ${opened.holdId}
  `;
  assert.equal(auditRows.length, 1);

  const openedInvalid = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guarded.inMicroPerMillion,
    outMicroPerMillion: guarded.outMicroPerMillion,
    markupBps: guarded.markupBps,
    pricedAt: guarded.pricedAt,
    refreshedAt: guarded.refreshedAt
  });
  await sql`
    update holds
    set markup_bps = 9999
    where id = ${openedInvalid.holdId}
  `;
  const resInvalid = await settleHold(sql, {
    holdId: openedInvalid.holdId,
    inputTokens: 1000,
    outputTokens: 500
  });
  assert.equal(resInvalid.released, true);
  assert.equal(resInvalid.reason, "invalid_price_snapshot_markup");

  return {
    name: "testNullAndInvalidSnapshotReleasesInFullWithAudit",
    nullReason: resNull.reason,
    invalidReason: resInvalid.reason,
    balanceRestored: acct.credit_micro
  };
}

async function testDoubleSettleRaisesErrorAndPreservesBalance(sql, env) {
  await resetTestEnvironment(sql);
  const guarded = await guardModelPrice(sql, env, TEST_MODEL_A);
  const opened = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guarded.inMicroPerMillion,
    outMicroPerMillion: guarded.outMicroPerMillion,
    markupBps: guarded.markupBps,
    pricedAt: guarded.pricedAt,
    refreshedAt: guarded.refreshedAt
  });
  const first = await settleHold(sql, {
    holdId: opened.holdId,
    inputTokens: 1000,
    outputTokens: 500
  });
  assert.equal(first.settled, true);
  assert.equal(first.actualMicro, 200n);

  const [balBefore] = await sql`
    select credit_micro
    from accounts
    where address = ${TEST_ADDRESS}
  `;

  let secondErr = null;
  try {
    await settleHold(sql, {
      holdId: opened.holdId,
      inputTokens: 1000,
      outputTokens: 500
    });
  } catch (err) {
    secondErr = err;
  }
  assert.ok(secondErr instanceof HoldTransitionError);
  assert.match(secondErr.message, /cannot be settled twice/i);

  const [balAfter] = await sql`
    select credit_micro
    from accounts
    where address = ${TEST_ADDRESS}
  `;
  assert.equal(balAfter.credit_micro, balBefore.credit_micro);
  return {
    name: "testDoubleSettleRaisesErrorAndPreservesBalance",
    error: secondErr.message,
    balance: balAfter.credit_micro
  };
}

async function testReleaseHoldWritesNoLedgerDebit(sql, env) {
  await resetTestEnvironment(sql);
  const guarded = await guardModelPrice(sql, env, TEST_MODEL_A);
  const opened = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guarded.inMicroPerMillion,
    outMicroPerMillion: guarded.outMicroPerMillion,
    markupBps: guarded.markupBps,
    pricedAt: guarded.pricedAt,
    refreshedAt: guarded.refreshedAt
  });
  const rel = await releaseHold(sql, {
    holdId: opened.holdId,
    reason: "client_cancelled"
  });
  assert.equal(rel.released, true);

  const [holdRow] = await sql`
    select state, actual_micro
    from holds
    where id = ${opened.holdId}
  `;
  assert.equal(holdRow.state, "released");
  assert.equal(holdRow.actual_micro, "0");

  const settleRows = await sql`
    select id
    from ledger
    where address = ${TEST_ADDRESS}
      and kind = 'settle'
  `;
  assert.equal(settleRows.length, 0);

  const [acct] = await sql`
    select credit_micro
    from accounts
    where address = ${TEST_ADDRESS}
  `;
  assert.equal(acct.credit_micro, "1000000");
  return { name: "testReleaseHoldWritesNoLedgerDebit", settleRows: 0, balance: acct.credit_micro };
}

async function testTwoHoldsDifferentPricesSettleAtOwnSnapshots(sql, env) {
  await resetTestEnvironment(sql);
  const guardedA = await guardModelPrice(sql, env, TEST_MODEL_A);
  const holdA = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guardedA.inMicroPerMillion,
    outMicroPerMillion: guardedA.outMicroPerMillion,
    markupBps: guardedA.markupBps,
    pricedAt: guardedA.pricedAt,
    refreshedAt: guardedA.refreshedAt
  });

  await sql`
    insert into model_prices (model_id, in_micro, out_micro, observed_at)
    values (${TEST_MODEL_A}, 400000, 800000, now())
  `;
  const guardedB = await guardModelPrice(sql, env, TEST_MODEL_A);
  const holdB = await openHold(sql, {
    address: TEST_ADDRESS,
    modelId: TEST_MODEL_A,
    promptTokens: 1000,
    maxCostMicro: 50000n,
    inMicroPerMillion: guardedB.inMicroPerMillion,
    outMicroPerMillion: guardedB.outMicroPerMillion,
    markupBps: guardedB.markupBps,
    pricedAt: guardedB.pricedAt,
    refreshedAt: guardedB.refreshedAt
  });

  const settledA = await settleHold(sql, {
    holdId: holdA.holdId,
    inputTokens: 1000,
    outputTokens: 500
  });
  const settledB = await settleHold(sql, {
    holdId: holdB.holdId,
    inputTokens: 1000,
    outputTokens: 500
  });

  assert.equal(settledA.actualMicro, 200n);
  assert.equal(settledB.actualMicro, 800n);

  const [acct] = await sql`
    select credit_micro, spent_micro
    from accounts
    where address = ${TEST_ADDRESS}
  `;
  assert.equal(acct.spent_micro, "1000");
  assert.equal(acct.credit_micro, "999000");

  return {
    name: "testTwoHoldsDifferentPricesSettleAtOwnSnapshots",
    chargeA: settledA.actualMicro.toString(),
    chargeB: settledB.actualMicro.toString(),
    totalSpent: acct.spent_micro
  };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  const sql = postgres(databaseUrl, { max: 1 });
  const env = { MARKUP: "0", PRICE_MAX_AGE_MINUTES: "90" };

  try {
    const prevState = await sql`
      select last_success_at, status, model_count
      from catalogue_state
      where id = 1
    `;
    const savedState = prevState[0] ?? null;

    try {
      const results = [
        await testSettleUsesOpeningPriceAfterModelPricesDoubled(sql, env),
        await testSweepSettleUsesOpeningPriceAfterModelPricesDoubled(sql, env),
        await testNullAndInvalidSnapshotReleasesInFullWithAudit(sql, env),
        await testDoubleSettleRaisesErrorAndPreservesBalance(sql, env),
        await testReleaseHoldWritesNoLedgerDebit(sql, env),
        await testTwoHoldsDifferentPricesSettleAtOwnSnapshots(sql, env)
      ];
      console.log(JSON.stringify({ passed: results.length, tests: results }, null, 2));
    } finally {
      await sql`delete from ledger where address = ${TEST_ADDRESS}`;
      await sql`delete from holds where address = ${TEST_ADDRESS}`;
      await sql`delete from audit where actor = ${TEST_ADDRESS}`;
      await sql`delete from accounts where address = ${TEST_ADDRESS}`;
      await sql`delete from model_prices where model_id in (${TEST_MODEL_A}, ${TEST_MODEL_B})`;
      await sql`delete from models where id in (${TEST_MODEL_A}, ${TEST_MODEL_B})`;
      if (savedState) {
        await sql`
          update catalogue_state
          set last_success_at = ${savedState.last_success_at},
              status = ${savedState.status},
              model_count = ${savedState.model_count}
          where id = 1
        `;
      }
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main();
