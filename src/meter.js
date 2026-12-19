import { randomHex32 } from "./auth.js";
import { HARD_BOUNDS } from "./bounds.js";
import { withTransaction } from "./db.js";

const encoder = new TextEncoder();

export class HoldTransitionError extends Error {
  constructor(message) {
    super(message);
    this.name = "HoldTransitionError";
    this.status = 409;
  }
}

export function computeTokenCostMicro(tokens, pricePerMillionMicro) {
  const count = BigInt(tokens);
  const price = BigInt(pricePerMillionMicro);
  if (count <= 0n || price <= 0n) {
    return 0n;
  }
  return (count * price + 999_999n) / 1_000_000n;
}

export function estimatePromptTokens(messages) {
  let total = 16;
  for (const msg of messages) {
    const bytes = encoder.encode(msg.content).length;
    total += 4 + Math.ceil(bytes / 3);
  }
  return total;
}

export function estimateMaxCostMicro({ messages, maxTokens, inMicro, outMicro }) {
  const promptTokens = estimatePromptTokens(messages);
  const maxCostMicro =
    computeTokenCostMicro(promptTokens, inMicro) +
    computeTokenCostMicro(maxTokens, outMicro);
  return { promptTokens, maxCostMicro };
}

export async function openHold(
  sql,
  {
    address,
    modelId,
    promptTokens,
    maxCostMicro,
    inMicroPerMillion,
    outMicroPerMillion,
    markupBps,
    pricedAt,
    refreshedAt,
    apiKeyId = null
  }
) {
  if (
    inMicroPerMillion === undefined ||
    inMicroPerMillion === null ||
    outMicroPerMillion === undefined ||
    outMicroPerMillion === null ||
    markupBps === undefined ||
    markupBps === null ||
    !pricedAt ||
    !refreshedAt
  ) {
    throw new Error("openHold requires a complete guarded price snapshot");
  }
  const snapIn = BigInt(inMicroPerMillion);
  const snapOut = BigInt(outMicroPerMillion);
  const snapMarkup = Number(markupBps);
  if (snapIn < 0n || snapOut < 0n) {
    throw new Error("openHold received negative price snapshot");
  }
  if (
    !Number.isInteger(snapMarkup) ||
    snapMarkup < HARD_BOUNDS.MARKUP_BPS.min ||
    snapMarkup > HARD_BOUNDS.MARKUP_BPS.max
  ) {
    throw new Error("openHold received out-of-bounds markupBps");
  }
  const holdId = randomHex32();
  const amountStr = maxCostMicro.toString();

  return withTransaction(sql, async (tx) => {
    const acctRows = await tx`
      select credit_micro
      from accounts
      where address = ${address}
      for update
    `;

    if (acctRows.length === 0) {
      return {
        ok: false,
        status: 402,
        error: "Insufficient credit",
        availableMicro: 0,
        requiredMicro: Number(maxCostMicro)
      };
    }

    const creditMicro = BigInt(acctRows[0].credit_micro);
    if (creditMicro < maxCostMicro) {
      return {
        ok: false,
        status: 402,
        error: "Insufficient credit",
        availableMicro: Number(creditMicro),
        requiredMicro: Number(maxCostMicro)
      };
    }

    if (apiKeyId) {
      const keyRows = await tx`
        select spend_cap_micro, spent_micro, revoked_at
        from api_keys
        where id = ${apiKeyId}
          and address = ${address}
        for update
      `;
      if (keyRows.length === 0 || keyRows[0].revoked_at !== null) {
        return {
          ok: false,
          status: 401,
          error: "Invalid API key"
        };
      }
      if (keyRows[0].spend_cap_micro !== null) {
        const capMicro = BigInt(keyRows[0].spend_cap_micro);
        const spentMicro = BigInt(keyRows[0].spent_micro);
        const keyHoldRows = await tx`
          select coalesce(sum(amount_micro), 0)::bigint as held_micro
          from holds
          where api_key_id = ${apiKeyId}
            and state = 'open'
        `;
        const keyHeldMicro = BigInt(keyHoldRows[0]?.held_micro ?? 0);
        const keyRemaining = capMicro - spentMicro - keyHeldMicro;
        if (keyRemaining < maxCostMicro) {
          return {
            ok: false,
            status: 402,
            error: "API key spend cap exceeded",
            availableMicro: Number(keyRemaining > 0n ? keyRemaining : 0n),
            requiredMicro: Number(maxCostMicro)
          };
        }
      }
    }

    await tx`
      insert into holds (
        id,
        address,
        amount_micro,
        model_id,
        state,
        prompt_tokens,
        api_key_id,
        in_micro_per_million,
        out_micro_per_million,
        markup_bps,
        priced_at,
        price_refreshed_at
      ) values (
        ${holdId},
        ${address},
        ${amountStr},
        ${modelId},
        'open',
        ${promptTokens},
        ${apiKeyId},
        ${snapIn.toString()},
        ${snapOut.toString()},
        ${snapMarkup},
        ${pricedAt},
        ${refreshedAt}
      )
    `;

    await tx`
      insert into ledger (address, delta_micro, kind, ref)
      values (${address}, ${(-maxCostMicro).toString()}, 'hold', ${holdId})
      on conflict (kind, ref) where ref is not null do nothing
    `;

    if (maxCostMicro > 0n) {
      await tx`
        update accounts
        set credit_micro = credit_micro - ${amountStr}
        where address = ${address}
      `;
    }

    return {
      ok: true,
      holdId,
      amountMicro: maxCostMicro
    };
  });
}

export async function attachGenerationId(sql, { holdId, genId }) {
  if (!holdId || !genId) {
    return;
  }
  await sql`
    update holds
    set gen_id = ${genId}
    where id = ${holdId}
      and state = 'open'
      and gen_id is null
  `;
}

export async function recordDeliveredTokens(sql, { holdId, deliveredTokens }) {
  if (!holdId || deliveredTokens <= 0) {
    return;
  }
  await sql`
    update holds
    set delivered_tokens = greatest(delivered_tokens, ${deliveredTokens})
    where id = ${holdId}
      and state = 'open'
  `;
}

function formatLotDay(dayValue) {
  if (dayValue instanceof Date) {
    return dayValue.toISOString().slice(0, 10);
  }
  return String(dayValue).slice(0, 10);
}

async function releaseHoldInTx(tx, hold, reason, detailExtra = {}) {
  const holdMicro = BigInt(hold.amount_micro);

  const transitioned = await tx`
    update holds
    set state = 'released',
        settled_at = now(),
        actual_micro = 0
    where id = ${hold.id}
      and state = 'open'
    returning id
  `;
  if (transitioned.length === 0) {
    throw new HoldTransitionError(`Hold ${hold.id} cannot be released (already ${hold.state})`);
  }

  await tx`
    insert into ledger (address, delta_micro, kind, ref)
    values (${hold.address}, ${holdMicro.toString()}, 'refund', ${hold.id})
    on conflict (kind, ref) where ref is not null do nothing
  `;

  if (holdMicro > 0n) {
    await tx`
      update accounts
      set credit_micro = credit_micro + ${holdMicro.toString()}
      where address = ${hold.address}
    `;
  }

  await tx`
    insert into audit (actor, action, detail)
    values (
      ${hold.address},
      'hold.released',
      ${tx.json({ holdId: hold.id, amountMicro: holdMicro.toString(), reason, ...detailExtra })}
    )
  `;

  return holdMicro;
}

function classifyInvalidSnapshot(hold) {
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

export async function settleHold(
  sql,
  { holdId, inputTokens, outputTokens, fallbackReason = null }
) {
  return withTransaction(sql, async (tx) => {
    const holdRows = await tx`
      select
        id,
        address,
        amount_micro,
        state,
        api_key_id,
        in_micro_per_million,
        out_micro_per_million,
        markup_bps,
        priced_at,
        price_refreshed_at
      from holds
      where id = ${holdId}
      for update
    `;

    if (holdRows.length === 0) {
      throw new HoldTransitionError(`Hold ${holdId} not found`);
    }

    const hold = holdRows[0];
    if (hold.state !== "open") {
      throw new HoldTransitionError(
        `Hold ${holdId} cannot be settled twice (current state: ${hold.state})`
      );
    }

    const holdMicro = BigInt(hold.amount_micro);
    const invalidReason = classifyInvalidSnapshot(hold);
    if (invalidReason) {
      await releaseHoldInTx(tx, hold, invalidReason, {
        inMicroPerMillion: hold.in_micro_per_million,
        outMicroPerMillion: hold.out_micro_per_million,
        markupBps: hold.markup_bps
      });
      console.error(
        JSON.stringify({
          event: "hold_released_invalid_snapshot",
          holdId,
          address: hold.address,
          reason: invalidReason,
          amountMicro: holdMicro.toString()
        })
      );
      return {
        settled: false,
        released: true,
        reason: invalidReason,
        holdId,
        amountMicro: holdMicro
      };
    }

    const openInMicro = BigInt(hold.in_micro_per_million);
    const openOutMicro = BigInt(hold.out_micro_per_million);
    const computedCost =
      computeTokenCostMicro(inputTokens, openInMicro) +
      computeTokenCostMicro(outputTokens, openOutMicro);

    const acctRows = await tx`
      select credit_micro
      from accounts
      where address = ${hold.address}
      for update
    `;
    const remainingBalance = BigInt(acctRows[0].credit_micro);
    const maxChargeable = holdMicro + (remainingBalance > 0n ? remainingBalance : 0n);
    const actualMicro = computedCost <= maxChargeable ? computedCost : maxChargeable;

    // Spend earned lots nearest expiry first before drawing from general credit.
    const lotRows = await tx`
      select day, left_micro
      from earn_lots
      where address = ${hold.address}
        and left_micro > 0
        and expires_at > now()
      order by expires_at asc, day asc
      for update
    `;

    let remainingToCover = actualMicro;
    let totalEarnedUsed = 0n;
    const lotRefs = [];

    for (const lot of lotRows) {
      if (remainingToCover <= 0n) {
        break;
      }
      const leftMicro = BigInt(lot.left_micro);
      const take = remainingToCover < leftMicro ? remainingToCover : leftMicro;
      if (take > 0n) {
        await tx`
          update earn_lots
          set left_micro = left_micro - ${take.toString()}
          where address = ${hold.address}
            and day = ${lot.day}
        `;
        lotRefs.push(`${formatLotDay(lot.day)}=${take.toString()}`);
        totalEarnedUsed += take;
        remainingToCover -= take;
      }
    }

    const settleRef = lotRefs.length > 0 ? `${holdId}:lots:${lotRefs.join(",")}` : holdId;
    const netDelta = holdMicro - actualMicro;

    const transitioned = await tx`
      update holds
      set state = 'settled',
          settled_at = now(),
          actual_micro = ${actualMicro.toString()}
      where id = ${holdId}
        and state = 'open'
      returning id
    `;
    if (transitioned.length === 0) {
      throw new HoldTransitionError(`Hold ${holdId} status transition failed (not open)`);
    }

    // Release the full hold and charge actual cost so sum(ledger.delta_micro)
    // stays equal to accounts.credit_micro while recording both events.
    await tx`
      insert into ledger (address, delta_micro, kind, ref)
      values (${hold.address}, ${holdMicro.toString()}, 'refund', ${holdId})
      on conflict (kind, ref) where ref is not null do nothing
    `;

    await tx`
      insert into ledger (address, delta_micro, kind, ref)
      values (${hold.address}, ${(-actualMicro).toString()}, 'settle', ${settleRef})
      on conflict (kind, ref) where ref is not null do nothing
    `;

    await tx`
      update accounts
      set credit_micro = credit_micro + ${netDelta.toString()},
          spent_micro = spent_micro + ${actualMicro.toString()},
          earn_mark = earn_mark + ${totalEarnedUsed.toString()}
      where address = ${hold.address}
    `;

    if (hold.api_key_id) {
      await tx`
        update api_keys
        set spent_micro = spent_micro + ${actualMicro.toString()}
        where id = ${hold.api_key_id}
      `;
    }

    if (fallbackReason) {
      await tx`
        insert into audit (actor, action, detail)
        values (
          ${hold.address},
          'hold.settled_fallback',
          ${tx.json({
            holdId,
            inputTokens,
            outputTokens,
            actualMicro: actualMicro.toString(),
            reason: fallbackReason
          })}
        )
      `;
    }

    return {
      settled: true,
      holdId,
      address: hold.address,
      holdMicro,
      actualMicro,
      refundMicro: netDelta,
      earnedUsedMicro: totalEarnedUsed
    };
  });
}

export async function releaseHold(sql, { holdId, reason = "timeout" }) {
  return withTransaction(sql, async (tx) => {
    const holdRows = await tx`
      select id, address, amount_micro, state, api_key_id
      from holds
      where id = ${holdId}
      for update
    `;

    if (holdRows.length === 0 || holdRows[0].state !== "open") {
      return { released: false };
    }

    const hold = holdRows[0];
    const holdMicro = await releaseHoldInTx(tx, hold, reason);

    return {
      released: true,
      holdId,
      amountMicro: holdMicro
    };
  });
}
