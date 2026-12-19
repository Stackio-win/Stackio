import { decodeEventLog, encodeFunctionData, decodeFunctionResult, parseAbi } from "viem";
import { parseScaledDecimal } from "./catalogue.js";
import { readRpc } from "./chain.js";
import { withTransaction } from "./db.js";
import { requireConfigInt, validateAddress } from "./validate.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const MAX_BLOCKS_PER_RANGE = 2000;
const MAX_RANGES_PER_RUN = 10;
const REORG_REWIND_BLOCKS = 64;
const CONTRACT_CHECK_BATCH = 50;

const ERC20_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)"
]);

function requireConfigAddress(raw, name) {
  try {
    return validateAddress(raw, name);
  } catch {
    throw new Error(`Missing or invalid address config ${name}`);
  }
}

export function getEarnConfig(env) {
  const tokenSymbol = env?.TOKEN_SYMBOL?.trim();
  if (!tokenSymbol) {
    throw new Error("Missing TOKEN_SYMBOL");
  }
  const tokenAddress = requireConfigAddress(env?.TOKEN_ADDRESS, "TOKEN_ADDRESS");
  const tokenExclude = requireConfigAddress(env?.TOKEN_EXCLUDE, "TOKEN_EXCLUDE");
  const treasuryAddress = requireConfigAddress(env?.TREASURY_ADDRESS, "TREASURY_ADDRESS");
  const usdgAddress = requireConfigAddress(env?.USDG_ADDRESS, "USDG_ADDRESS");
  const startBlock = requireConfigInt(env?.TOKEN_START_BLOCK, "TOKEN_START_BLOCK", { min: 0 });
  const minTokens = requireConfigInt(env?.EARN_MIN_TOKENS, "EARN_MIN_TOKENS", { min: 1 });
  const expiryDays = requireConfigInt(env?.EARN_EXPIRY_DAYS, "EARN_EXPIRY_DAYS", { min: 1 });
  const revenueShareBps = parseScaledDecimal(env?.EARN_REVENUE_SHARE ?? "0", 4);
  const feeShareBps = parseScaledDecimal(env?.EARN_FEE_SHARE ?? "0", 4);

  return {
    tokenSymbol,
    tokenAddress,
    tokenExclude,
    treasuryAddress,
    usdgAddress,
    startBlock,
    minTokens,
    expiryDays,
    revenueShareBps,
    feeShareBps,
    revenueShareRaw: String(env?.EARN_REVENUE_SHARE ?? "0"),
    feeShareRaw: String(env?.EARN_FEE_SHARE ?? "0")
  };
}

export async function readErc20Uint(env, tokenAddress, functionName, args = []) {
  const data = encodeFunctionData({
    abi: ERC20_ABI,
    functionName,
    args
  });
  const resultHex = await readRpc(env, "eth_call", [{ to: tokenAddress, data }, "latest"]);
  return decodeFunctionResult({
    abi: ERC20_ABI,
    functionName,
    data: resultHex
  });
}

async function getTokenDecimals(sql, env, tokenAddress) {
  const cached = await sql`
    select value
    from earn_state
    where key = 'token_decimals'
  `;
  if (cached.length > 0 && /^\d+$/.test(cached[0].value)) {
    return Number(cached[0].value);
  }
  const decimals = Number(await readErc20Uint(env, tokenAddress, "decimals"));
  await sql`
    insert into earn_state (key, value)
    values ('token_decimals', ${String(decimals)})
    on conflict (key) do update set value = excluded.value
  `;
  return decimals;
}

function balanceToUnits(balanceBigInt, unitScale) {
  if (balanceBigInt <= 0n) {
    return "0";
  }
  return (balanceBigInt / unitScale).toString();
}

async function setEarnState(tx, entries) {
  for (const [key, value] of entries) {
    await tx`
      insert into earn_state (key, value)
      values (${key}, ${String(value)})
      on conflict (key) do update set value = excluded.value
    `;
  }
}

async function applyBalanceDelta(tx, address, deltaBigInt, unitScale) {
  if (address === ZERO_ADDRESS || deltaBigInt === 0n) {
    return;
  }

  const rows = await tx`
    select balance
    from earn_holders
    where address = ${address}
    for update
  `;

  const current = rows.length > 0 ? BigInt(rows[0].balance) : 0n;
  const next = current + deltaBigInt;
  const clamped = next > 0n ? next : 0n;
  const unitsStr = balanceToUnits(clamped, unitScale);

  await tx`
    insert into earn_holders (address, balance, units)
    values (${address}, ${clamped.toString()}, ${unitsStr})
    on conflict (address) do update set
      balance = excluded.balance,
      units = excluded.units
  `;
}

async function checkReorgAndRewind(sql, env, startBlock, unitScale) {
  const stateRows = await sql`
    select key, value
    from earn_state
    where key in ('holder_last_block', 'holder_last_hash')
  `;
  const stateMap = new Map(stateRows.map((r) => [r.key, r.value]));
  const lastBlockRaw = stateMap.get("holder_last_block");
  const lastHash = stateMap.get("holder_last_hash");

  if (!lastBlockRaw || !lastHash) {
    return startBlock - 1;
  }

  const lastBlock = Number(lastBlockRaw);
  if (lastBlock < startBlock) {
    return startBlock - 1;
  }

  const blockHex = `0x${lastBlock.toString(16)}`;
  const chainBlock = await readRpc(env, "eth_getBlockByNumber", [blockHex, false]);
  if (chainBlock && typeof chainBlock.hash === "string" && chainBlock.hash.toLowerCase() === lastHash.toLowerCase()) {
    return lastBlock;
  }

  const rewindTo = Math.max(startBlock - 1, lastBlock - REORG_REWIND_BLOCKS);
  let rewindHash = "";
  if (rewindTo >= startBlock) {
    const rewindBlock = await readRpc(env, "eth_getBlockByNumber", [
      `0x${rewindTo.toString(16)}`,
      false
    ]);
    rewindHash = rewindBlock?.hash ?? "";
  }

  await withTransaction(sql, async (tx) => {
    const reverted = await tx`
      delete from earn_transfers
      where block_number > ${rewindTo}
      returning from_addr, to_addr, value
    `;
    for (const row of reverted) {
      const value = BigInt(row.value);
      await applyBalanceDelta(tx, row.from_addr.toLowerCase(), value, unitScale);
      await applyBalanceDelta(tx, row.to_addr.toLowerCase(), -value, unitScale);
    }
    await setEarnState(tx, [
      ["holder_last_block", String(rewindTo)],
      ["holder_last_hash", rewindHash]
    ]);
    await tx`
      insert into audit (actor, action, detail)
      values (
        null,
        'earn.reorg_rewind',
        ${tx.json({ fromBlock: lastBlock, rewindTo, revertedLogs: reverted.length })}
      )
    `;
  });

  return rewindTo;
}

async function resolveContractFlags(sql, env, limit = CONTRACT_CHECK_BATCH) {
  const unchecked = await sql`
    select address
    from earn_holders
    where is_contract is null
      and balance > 0
    order by units desc
    limit ${limit}
  `;

  for (const row of unchecked) {
    const code = await readRpc(env, "eth_getCode", [row.address, "latest"]);
    const isContract = typeof code === "string" && code !== "0x" && code.length > 2;
    await sql`
      update earn_holders
      set is_contract = ${isContract}
      where address = ${row.address}
    `;
  }
}

function isPlaceholderConfig(raw) {
  const trimmed = raw?.trim() || "";
  return !trimmed || /^<[^>]+>$/.test(trimmed);
}

export async function syncHolders(sql, env) {
  if (
    isPlaceholderConfig(env?.TOKEN_ADDRESS) ||
    isPlaceholderConfig(env?.TOKEN_EXCLUDE) ||
    isPlaceholderConfig(env?.TOKEN_START_BLOCK)
  ) {
    console.log(JSON.stringify({ event: "holders_sweep_skipped", reason: "token_not_configured" }));
    return { skipped: true, reason: "token_not_configured" };
  }
  const config = getEarnConfig(env);
  const decimals = await getTokenDecimals(sql, env, config.tokenAddress);
  const unitScale = 10n ** BigInt(decimals);

  const headHex = await readRpc(env, "eth_blockNumber", []);
  const headBlock = Number(BigInt(headHex));

  let cursor = await checkReorgAndRewind(sql, env, config.startBlock, unitScale);
  let processed = 0;

  for (let rangeCount = 0; rangeCount < MAX_RANGES_PER_RUN && cursor < headBlock; rangeCount += 1) {
    const fromBlock = cursor + 1;
    const toBlock = Math.min(headBlock, fromBlock + MAX_BLOCKS_PER_RANGE - 1);

    const logs = await readRpc(env, "eth_getLogs", [
      {
        address: config.tokenAddress,
        fromBlock: `0x${fromBlock.toString(16)}`,
        toBlock: `0x${toBlock.toString(16)}`,
        topics: [TRANSFER_TOPIC]
      }
    ]);

    const endBlockObj = await readRpc(env, "eth_getBlockByNumber", [
      `0x${toBlock.toString(16)}`,
      false
    ]);
    const endBlockHash = endBlockObj?.hash || "";

    await withTransaction(sql, async (tx) => {
      if (Array.isArray(logs)) {
        for (const log of logs) {
          let decoded;
          try {
            decoded = decodeEventLog({
              abi: ERC20_ABI,
              eventName: "Transfer",
              topics: log.topics,
              data: log.data
            });
          } catch {
            continue;
          }

          const fromAddr = decoded.args.from.toLowerCase();
          const toAddr = decoded.args.to.toLowerCase();
          const value = BigInt(decoded.args.value);
          const blockNumber = Number(BigInt(log.blockNumber));
          const logIndex = Number(BigInt(log.logIndex));

          const inserted = await tx`
            insert into earn_transfers (block_number, log_index, from_addr, to_addr, value)
            values (${blockNumber}, ${logIndex}, ${fromAddr}, ${toAddr}, ${value.toString()})
            on conflict (block_number, log_index) do nothing
            returning block_number
          `;

          if (inserted.length > 0) {
            await applyBalanceDelta(tx, fromAddr, -value, unitScale);
            await applyBalanceDelta(tx, toAddr, value, unitScale);
            processed += 1;
          }
        }
      }

      await setEarnState(tx, [
        ["holder_last_block", String(toBlock)],
        ["holder_last_hash", endBlockHash]
      ]);
    });

    cursor = toBlock;
  }

  await resolveContractFlags(sql, env);
  return processed;
}

function utcDayString(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function previousDayString(dayStr) {
  const date = new Date(`${dayStr}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function padTopicAddress(address) {
  return `0x${address.toLowerCase().slice(2).padStart(64, "0")}`;
}

async function readChainFeesMicro(sql, env, config, fromBlock, toBlock) {
  if (fromBlock > toBlock) {
    return 0n;
  }
  const logs = await readRpc(env, "eth_getLogs", [
    {
      address: config.usdgAddress,
      fromBlock: `0x${fromBlock.toString(16)}`,
      toBlock: `0x${toBlock.toString(16)}`,
      topics: [TRANSFER_TOPIC, null, padTopicAddress(config.treasuryAddress)]
    }
  ]);

  if (!Array.isArray(logs) || logs.length === 0) {
    return 0n;
  }

  const txHashes = Array.from(
    new Set(logs.map((l) => l.transactionHash).filter((h) => typeof h === "string"))
  );
  const topupHashes = new Set();
  if (txHashes.length > 0) {
    const rows = await sql`
      select tx_hash
      from topups
      where tx_hash in (select jsonb_array_elements_text(${sql.json(txHashes)}))
    `;
    for (const r of rows) {
      if (r.tx_hash) {
        topupHashes.add(r.tx_hash.toLowerCase());
      }
    }
  }

  let totalFees = 0n;
  for (const log of logs) {
    const hash = typeof log.transactionHash === "string" ? log.transactionHash.toLowerCase() : "";
    if (hash && topupHashes.has(hash)) {
      continue;
    }
    try {
      totalFees += BigInt(log.data);
    } catch {
      // Ignore malformed log payloads.
    }
  }
  return totalFees;
}

export async function runDailySnapshot(sql, env, { day = utcDayString(), forceDay = null } = {}) {
  if (
    isPlaceholderConfig(env?.TOKEN_ADDRESS) ||
    isPlaceholderConfig(env?.TOKEN_EXCLUDE) ||
    isPlaceholderConfig(env?.TOKEN_START_BLOCK) ||
    isPlaceholderConfig(env?.TREASURY_ADDRESS)
  ) {
    console.log(
      JSON.stringify({ event: "snapshot_sweep_skipped", reason: "token_or_treasury_not_configured" })
    );
    return { skipped: true, reason: "token_or_treasury_not_configured" };
  }
  const config = getEarnConfig(env);
  const targetDay = forceDay || day;
  const yesterday = previousDayString(targetDay);

  const existingToday = await sql`
    select day
    from earn_days
    where day = ${targetDay}::date
  `;
  if (existingToday.length > 0) {
    return 0;
  }

  // Ensure every candidate above EARN_MIN_TOKENS has its contract flag resolved.
  await resolveContractFlags(sql, env, 500);

  const headHex = await readRpc(env, "eth_blockNumber", []);
  const headBlock = Number(BigInt(headHex));

  const existingCountRows = await sql`select count(*)::int as total from earn_days`;
  const isFirstSnapshotEver = Number(existingCountRows[0].total) === 0;

  const yesterdayRows = await sql`
    select day, block, pool_micro, claimed_micro
    from earn_days
    where day = ${yesterday}::date
  `;

  if (!isFirstSnapshotEver && yesterdayRows.length === 0) {
    throw new Error(`Missing previous snapshot row for ${yesterday}`);
  }

  const prevBlock = yesterdayRows.length > 0 ? Number(yesterdayRows[0].block) : config.startBlock - 1;
  const rolloverMicro =
    yesterdayRows.length > 0
      ? BigInt(yesterdayRows[0].pool_micro) - BigInt(yesterdayRows[0].claimed_micro)
      : 0n;

  const revRows = await sql`
    select coalesce(sum(-delta_micro), 0)::bigint as revenue
    from ledger
    where kind = 'settle'
      and created_at >= (${yesterday}::date)::timestamptz
      and created_at < (${targetDay}::date)::timestamptz
  `;
  const grossRevenueMicro = BigInt(revRows[0]?.revenue ?? 0);
  const revenueShareMicro = (grossRevenueMicro * config.revenueShareBps) / 10_000n;

  const grossFeesMicro = await readChainFeesMicro(sql, env, config, prevBlock + 1, headBlock);
  const feeShareMicro = (grossFeesMicro * config.feeShareBps) / 10_000n;

  const poolMicro =
    (rolloverMicro > 0n ? rolloverMicro : 0n) + revenueShareMicro + feeShareMicro;

  return withTransaction(sql, async (tx) => {
    const doubleCheckToday = await tx`
      select day
      from earn_days
      where day = ${targetDay}::date
    `;
    if (doubleCheckToday.length > 0) {
      return 0;
    }

    const candidates = await tx`
      select
        h.address,
        h.balance,
        coalesce(p.balance, 0) as prev_balance
      from earn_holders h
      left join earn_shares p
        on p.address = h.address
       and p.day = ${yesterday}::date
      where coalesce(h.is_contract, false) = false
        and h.address <> ${config.tokenExclude}
        and h.units >= ${config.minTokens}
    `;

    const evaluated = candidates.map((row) => {
      const todayBal = BigInt(row.balance);
      const prevBal = BigInt(row.prev_balance);
      const eligible = todayBal < prevBal ? todayBal : prevBal;
      return {
        address: row.address,
        balance: todayBal,
        eligible
      };
    });

    evaluated.sort((a, b) => {
      if (a.eligible !== b.eligible) {
        return b.eligible > a.eligible ? 1 : -1;
      }
      if (a.balance !== b.balance) {
        return b.balance > a.balance ? 1 : -1;
      }
      return a.address.localeCompare(b.address);
    });

    let totalEligible = 0n;
    let eligibleWallets = 0;
    for (const item of evaluated) {
      totalEligible += item.eligible;
      if (item.eligible > 0n) {
        eligibleWallets += 1;
      }
    }

    await tx`
      insert into earn_days (
        day, block, pool_micro, revenue_micro, fees_micro, eligible, wallets
      ) values (
        ${targetDay}::date,
        ${headBlock},
        ${poolMicro.toString()},
        ${revenueShareMicro.toString()},
        ${feeShareMicro.toString()},
        ${totalEligible.toString()},
        ${eligibleWallets}
      )
    `;

    for (let i = 0; i < evaluated.length; i += 1) {
      const item = evaluated[i];
      const rank = i + 1;
      const amountMicro =
        totalEligible > 0n && poolMicro > 0n && item.eligible > 0n
          ? (poolMicro * item.eligible) / totalEligible
          : 0n;

      await tx`
        insert into earn_shares (
          day, address, balance, eligible, rank, amount_micro
        ) values (
          ${targetDay}::date,
          ${item.address},
          ${item.balance.toString()},
          ${item.eligible.toString()},
          ${rank},
          ${amountMicro.toString()}
        )
      `;
    }

    return evaluated.length;
  });
}

export async function handleEarnClaim({ request, env, sql, session }) {
  if (!session) {
    return new Response(JSON.stringify({ error: "Authentication required" }), {
      status: 401,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  }

  const config = getEarnConfig(env);

  return withTransaction(sql, async (tx) => {
    const latestDayRows = await tx`
      select day
      from earn_days
      order by day desc
      limit 1
    `;
    if (latestDayRows.length === 0) {
      return new Response(
        JSON.stringify({
          claimed: false,
          claimedMicro: 0,
          message: "No earn snapshot available yet"
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store"
          }
        }
      );
    }

    const latestDay = latestDayRows[0].day;
    const dayIso =
      latestDay instanceof Date
        ? latestDay.toISOString().slice(0, 10)
        : String(latestDay).slice(0, 10);

    const shareRows = await tx`
      select amount_micro, claimed_at
      from earn_shares
      where day = ${dayIso}::date
        and address = ${session.address}
      for update
    `;

    if (shareRows.length === 0) {
      return new Response(
        JSON.stringify({ claimed: false, claimedMicro: 0, day: dayIso }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store"
          }
        }
      );
    }

    const share = shareRows[0];
    const amountMicro = BigInt(share.amount_micro);
    if (share.claimed_at !== null || amountMicro <= 0n) {
      return new Response(
        JSON.stringify({
          claimed: false,
          alreadyClaimed: share.claimed_at !== null,
          claimedMicro: 0,
          day: dayIso
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store"
          }
        }
      );
    }

    const marked = await tx`
      update earn_shares
      set claimed_at = now()
      where day = ${dayIso}::date
        and address = ${session.address}
        and claimed_at is null
      returning day
    `;

    if (marked.length === 0) {
      return new Response(
        JSON.stringify({
          claimed: false,
          alreadyClaimed: true,
          claimedMicro: 0,
          day: dayIso
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store"
          }
        }
      );
    }

    const insertedLot = await tx`
      insert into earn_lots (address, day, amount_micro, left_micro, expires_at)
      values (
        ${session.address},
        ${dayIso}::date,
        ${amountMicro.toString()},
        ${amountMicro.toString()},
        now() + make_interval(days => ${config.expiryDays})
      )
      on conflict (address, day) do nothing
      returning expires_at
    `;

    if (insertedLot.length > 0) {
      await tx`
        update earn_days
        set claimed_micro = claimed_micro + ${amountMicro.toString()},
            claims = claims + 1
        where day = ${dayIso}::date
      `;

      const claimRef = `${dayIso}:${session.address}`;
      const insertedLedger = await tx`
        insert into ledger (address, delta_micro, kind, ref)
        values (${session.address}, ${amountMicro.toString()}, 'earn_claim', ${claimRef})
        on conflict (kind, ref) where ref is not null do nothing
        returning id
      `;

      if (insertedLedger.length > 0) {
        await tx`
          update accounts
          set credit_micro = credit_micro + ${amountMicro.toString()}
          where address = ${session.address}
        `;
      }

      await tx`
        insert into audit (actor, action, detail)
        values (
          ${session.address},
          'earn.claim',
          ${tx.json({ day: dayIso, amountMicro: amountMicro.toString() })}
        )
      `;
    }

    return new Response(
      JSON.stringify({
        claimed: true,
        alreadyClaimed: false,
        claimedMicro: Number(amountMicro),
        day: dayIso,
        expiresAt:
          insertedLot[0]?.expires_at instanceof Date
            ? insertedLot[0].expires_at.toISOString()
            : null
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        }
      }
    );
  });
}

function serializeDay(row) {
  const dayIso =
    row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day).slice(0, 10);
  return {
    day: dayIso,
    block: Number(row.block),
    poolMicro: Number(row.pool_micro),
    revenueMicro: Number(row.revenue_micro),
    feesMicro: Number(row.fees_micro),
    eligible: String(row.eligible),
    wallets: Number(row.wallets),
    claimedMicro: Number(row.claimed_micro),
    claims: Number(row.claims),
    createdAt: new Date(row.created_at).toISOString()
  };
}

function getEarnPublicConfig(env) {
  const minTokens = requireConfigInt(env?.EARN_MIN_TOKENS, "EARN_MIN_TOKENS", { min: 1 });
  const expiryDays = requireConfigInt(env?.EARN_EXPIRY_DAYS, "EARN_EXPIRY_DAYS", { min: 1 });
  const rawToken = env?.TOKEN_ADDRESS?.trim() || "";
  const tokenAddress = /^0x[0-9a-fA-F]{40}$/.test(rawToken) ? rawToken.toLowerCase() : null;

  return {
    tokenLive: Boolean(tokenAddress),
    tokenAddress,
    minTokens,
    expiryDays,
    revenueShareRaw: String(env?.EARN_REVENUE_SHARE ?? "0"),
    feeShareRaw: String(env?.EARN_FEE_SHARE ?? "0")
  };
}

export async function handleGetEarn({ request, env, sql, session }) {
  const config = getEarnPublicConfig(env);
  const todayIso = utcDayString();

  let history = [];
  if (sql) {
    try {
      const historyRows = await sql`
        select
          day, block, pool_micro, revenue_micro, fees_micro, eligible,
          wallets, claimed_micro, claims, created_at
        from earn_days
        order by day desc
        limit 30
      `;
      history = historyRows.map(serializeDay);
    } catch {
      history = [];
    }
  }

  const latest = history[0] || null;
  const hasTodaySnapshot = Boolean(latest && latest.day === todayIso);
  const today = hasTodaySnapshot ? latest : null;
  const lastSnapshotAt = latest ? latest.createdAt : null;

  let accountData = null;
  if (session && sql) {
    let holderBalance = "unavailable";
    let holderUnits = "unavailable";
    let share = null;
    let lots = "unavailable";

    try {
      const holderRows = await sql`
        select balance, units
        from earn_holders
        where address = ${session.address}
      `;
      if (holderRows.length > 0) {
        holderBalance = String(holderRows[0].balance);
        holderUnits = Number(holderRows[0].units);
      } else {
        holderBalance = "0";
        holderUnits = 0;
      }

      if (latest) {
        const shareRows = await sql`
          select balance, eligible, rank, amount_micro, claimed_at
          from earn_shares
          where day = ${latest.day}::date
            and address = ${session.address}
        `;
        if (shareRows.length > 0) {
          const s = shareRows[0];
          const amountMicro = Number(s.amount_micro);
          share = {
            day: latest.day,
            block: latest.block,
            balance: String(s.balance),
            eligible: String(s.eligible),
            rank: Number(s.rank),
            amountMicro,
            claimableMicro: s.claimed_at === null ? amountMicro : 0,
            claimedAt: s.claimed_at ? new Date(s.claimed_at).toISOString() : null
          };
        }
      }

      const lotRows = await sql`
        select day, amount_micro, left_micro, expires_at
        from earn_lots
        where address = ${session.address}
          and left_micro > 0
        order by expires_at asc
      `;
      lots = lotRows.map((row) => ({
        day:
          row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day).slice(0, 10),
        amountMicro: Number(row.amount_micro),
        leftMicro: Number(row.left_micro),
        expiresAt: new Date(row.expires_at).toISOString()
      }));
    } catch {
      holderBalance = "unavailable";
      holderUnits = "unavailable";
      lots = "unavailable";
    }

    accountData = {
      address: session.address,
      currentBalance: holderBalance,
      currentUnits: holderUnits,
      share,
      lots
    };
  }

  return new Response(
    JSON.stringify({
      tokenLive: config.tokenLive,
      todayDay: todayIso,
      hasTodaySnapshot,
      lastSnapshotAt,
      today,
      account: accountData,
      history,
      rules: {
        minTokens: config.minTokens,
        revenueShare: config.revenueShareRaw,
        feeShare: config.feeShareRaw,
        expiryDays: config.expiryDays
      }
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    }
  );
}

function shortenAddress(address) {
  const str = String(address || "");
  if (str.length < 12) {
    return str;
  }
  return `${str.slice(0, 6)}...${str.slice(-4)}`;
}

export async function handleGetEarnLeaderboard({ sql }) {
  const todayIso = utcDayString();
  if (!sql) {
    return new Response(
      JSON.stringify({
        day: null,
        block: null,
        hasTodaySnapshot: false,
        lastSnapshotAt: null,
        leaders: []
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=30"
        }
      }
    );
  }
  const latestRows = await sql`
    select day, block, created_at
    from earn_days
    order by day desc
    limit 1
  `;

  if (latestRows.length === 0) {
    return new Response(
      JSON.stringify({
        day: null,
        block: null,
        hasTodaySnapshot: false,
        lastSnapshotAt: null,
        leaders: []
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=30"
        }
      }
    );
  }

  const latest = latestRows[0];
  const dayIso =
    latest.day instanceof Date
      ? latest.day.toISOString().slice(0, 10)
      : String(latest.day).slice(0, 10);

  const shareRows = await sql`
    select rank, address, eligible, amount_micro
    from earn_shares
    where day = ${dayIso}::date
      and eligible > 0
    order by rank asc
    limit 50
  `;

  return new Response(
    JSON.stringify({
      day: dayIso,
      block: Number(latest.block),
      hasTodaySnapshot: dayIso === todayIso,
      lastSnapshotAt: new Date(latest.created_at).toISOString(),
      leaders: shareRows.map((row) => ({
        rank: Number(row.rank),
        address: shortenAddress(row.address),
        eligible: String(row.eligible),
        shareMicro: Number(row.amount_micro)
      }))
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=30"
      }
    }
  );
}
