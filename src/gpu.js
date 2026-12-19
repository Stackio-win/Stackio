import { decodeEventLog, encodeFunctionData, parseAbi } from "viem";
import { randomHex32 } from "./auth.js";
import { validateBounds } from "./bounds.js";
import { parseScaledDecimal } from "./catalogue.js";
import { getPublicChainInfo, readRpc } from "./chain.js";
import { withTransaction } from "./db.js";
import { readErc20Uint } from "./earn.js";
import { getGpuPriceState } from "./gpu-prices.js";
import {
  isChargingEnabled,
  readJsonObject,
  validateAddress,
  validatePositiveInt,
  validateString,
  ValidationError
} from "./validate.js";

const MICRO_UNIT = 1_000_000n;
const MIN_LISTING_MICRO_HOURS = 10_000n; // 0.01 hours
const MAX_HOURS_VALUE = 100_000n * MICRO_UNIT;
const MAX_PRICE_MICRO = 100_000n * MICRO_UNIT;
const STALE_FALLBACK_MS = 3 * 24 * 60 * 60 * 1000;
const QUOTE_TTL_SECONDS = 15 * 60;
const ERC20_TRANSFER_ABI = parseAbi([
  "function transfer(address to, uint256 value) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)"
]);

export const GPU_TERMS = Object.freeze([
  Object.freeze({ days: 30, premiumBps: 200 }),
  Object.freeze({ days: 90, premiumBps: 600 }),
  Object.freeze({ days: 180, premiumBps: 1200 })
]);

function ceilDiv(numerator, denominator) {
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

function shortAddress(addr) {
  if (!addr || addr.length < 12) return addr || "unavailable";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function formatDayStr(val) {
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

function parseClientKey(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return randomHex32();
  }
  return validateString(raw, "clientKey", {
    min: 8,
    max: 128,
    pattern: /^[a-zA-Z0-9_-]+$/
  });
}

function parseDecimalToMicro(raw, field, { minMicro = 1n, maxMicro = MAX_HOURS_VALUE } = {}) {
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw new ValidationError(field, `${field} must be a positive number`);
  }
  const str = String(raw).trim();
  if (!str || !/^\d+(\.\d+)?$/.test(str)) {
    throw new ValidationError(field, `${field} must be a positive decimal`);
  }
  let micro;
  try {
    micro = parseScaledDecimal(str, 6);
  } catch {
    throw new ValidationError(field, `${field} must have at most 6 decimal places`);
  }
  if (micro < minMicro || micro > maxMicro) {
    throw new ValidationError(field, `${field} is outside allowed bounds`);
  }
  return micro;
}

export function getGpuConfig(env) {
  const bounds = validateBounds(env);
  const paused = String(env?.GPU_MARKET_PAUSED ?? "").trim().toLowerCase() === "true";
  return {
    markupBps: bounds.gpuMarkupBps,
    expiryFeeBps: bounds.gpuExpiryFeeBps,
    marketFeeBps: bounds.gpuMarketFeeBps,
    capHours: bounds.gpuSeriesCapHours,
    priceMaxAgeMinutes: bounds.gpuPriceMaxAgeMinutes,
    paused
  };
}

export function computeSeriesUnitPrices(marketMicro, { markupBps, premiumBps, expiryFeeBps }) {
  if (marketMicro === null || marketMicro === undefined) {
    return {
      lockedPriceMicro: null,
      preMarkupPriceMicro: null,
      expiryFloorMicro: null
    };
  }
  const m = BigInt(marketMicro);
  if (m <= 0n) {
    return {
      lockedPriceMicro: null,
      preMarkupPriceMicro: null,
      expiryFloorMicro: null
    };
  }
  const preMarkupPriceMicro = ceilDiv(m * (10_000n + BigInt(premiumBps)), 10_000n);
  const lockedPriceMicro = ceilDiv(
    m * (10_000n + BigInt(markupBps) + BigInt(premiumBps)),
    10_000n
  );
  const expiryFloorMicro = (m * (10_000n - BigInt(expiryFeeBps))) / 10_000n;
  return {
    lockedPriceMicro,
    preMarkupPriceMicro,
    expiryFloorMicro
  };
}

function isPriceFresh(updatedAt, maxAgeMinutes) {
  if (!updatedAt) return false;
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts <= maxAgeMinutes * 60_000;
}

// Consume earned lots nearest expiry first before drawing from general credit.
async function consumeEarnLotsInTx(tx, address, debitMicro) {
  if (debitMicro <= 0n) return;
  const lotRows = await tx`
    select day, left_micro
    from earn_lots
    where address = ${address}
      and left_micro > 0
      and expires_at > now()
    order by expires_at asc, day asc
    for update
  `;

  let remaining = debitMicro;
  for (const lot of lotRows) {
    if (remaining <= 0n) break;
    const avail = BigInt(lot.left_micro);
    if (avail <= 0n) continue;
    const take = avail < remaining ? avail : remaining;
    await tx`
      update earn_lots
      set left_micro = left_micro - ${take.toString()}
      where address = ${address}
        and day = ${formatDayStr(lot.day)}::date
    `;
    remaining -= take;
  }
}

export async function getGpuOverview(sql, env, session = null) {
  const config = getGpuConfig(env);
  const state = await getGpuPriceState(sql);
  if (!sql) {
    return {
      status: "unavailable",
      lastSuccessAt: null,
      lastAttemptAt: null,
      sources: [],
      chargingEnabled: isChargingEnabled(env),
      config,
      terms: GPU_TERMS,
      gpus: [],
      series: [],
      history: {},
      account: null
    };
  }

  const usdgAddress = safeConfigAddress(env?.USDG_ADDRESS);
  const treasuryAddress = safeConfigAddress(env?.TREASURY_ADDRESS);
  const chain = getPublicChainInfo(env);

  const [catalogRows, seriesRows, historyRows, accountRows] = await Promise.all([
    sql`
      select
        key,
        gpu_id,
        name,
        token_prefix,
        blurb,
        buyable,
        market_micro,
        low_30d_micro,
        high_30d_micro,
        change_30d_bps,
        providers,
        sources_json,
        price_updated_at
      from gpu_catalog
      order by sort_order asc
    `,
    sql`
      select
        s.id,
        s.symbol,
        s.gpu_key,
        c.name as gpu_name,
        c.buyable,
        c.market_micro,
        c.price_updated_at,
        s.term_days,
        s.premium_bps,
        s.expires_at,
        s.cap_micro_hours,
        s.sold_micro_hours,
        s.reserve_micro,
        s.active
      from gpu_series s
      join gpu_catalog c on c.key = s.gpu_key
      where s.active = true
        and s.expires_at > now()
      order by c.sort_order asc, s.term_days asc, s.expires_at asc
    `,
    sql`
      select gpu_key, day, price_micro
      from gpu_price_history
      where source = 'gpuperhour'
      order by gpu_key asc, day asc
    `,
    session
      ? sql`select credit_micro from accounts where address = ${session.address}`
      : Promise.resolve([])
  ]);

  const gpus = catalogRows.map((row) => {
    const marketMicro = row.market_micro !== null ? BigInt(row.market_micro) : null;
    const expiryFloorMicro =
      marketMicro !== null
        ? (marketMicro * (10_000n - BigInt(config.expiryFeeBps))) / 10_000n
        : null;
    return {
      key: row.key,
      gpuId: Number(row.gpu_id),
      name: row.name,
      tokenPrefix: row.token_prefix,
      blurb: row.blurb,
      buyable: Boolean(row.buyable),
      marketMicro: marketMicro !== null ? marketMicro.toString() : null,
      low30dMicro: row.low_30d_micro !== null ? String(row.low_30d_micro) : null,
      high30dMicro: row.high_30d_micro !== null ? String(row.high_30d_micro) : null,
      change30dBps: row.change_30d_bps !== null ? Number(row.change_30d_bps) : null,
      providers: row.providers !== null ? Number(row.providers) : null,
      priceUpdatedAt: row.price_updated_at ? new Date(row.price_updated_at).toISOString() : null,
      priceFresh: isPriceFresh(row.price_updated_at, config.priceMaxAgeMinutes),
      expiryFloorMicro: expiryFloorMicro !== null ? expiryFloorMicro.toString() : null
    };
  });

  const series = seriesRows.map((row) => {
    const marketMicro = row.market_micro !== null ? BigInt(row.market_micro) : null;
    const quotes = computeSeriesUnitPrices(marketMicro, {
      markupBps: config.markupBps,
      premiumBps: Number(row.premium_bps),
      expiryFeeBps: config.expiryFeeBps
    });
    const capMicroHours = BigInt(row.cap_micro_hours);
    const soldMicroHours = BigInt(row.sold_micro_hours);
    const remainingMicroHours = capMicroHours > soldMicroHours ? capMicroHours - soldMicroHours : 0n;
    return {
      id: Number(row.id),
      symbol: row.symbol,
      gpuKey: row.gpu_key,
      gpuName: row.gpu_name,
      buyable: Boolean(row.buyable),
      termDays: Number(row.term_days),
      premiumBps: Number(row.premium_bps),
      markupBps: config.markupBps,
      expiryFeeBps: config.expiryFeeBps,
      expiresAt: new Date(row.expires_at).toISOString(),
      capMicroHours: capMicroHours.toString(),
      soldMicroHours: soldMicroHours.toString(),
      remainingMicroHours: remainingMicroHours.toString(),
      marketMicro: marketMicro !== null ? marketMicro.toString() : null,
      lockedPriceMicro:
        quotes.lockedPriceMicro !== null ? quotes.lockedPriceMicro.toString() : null,
      preMarkupPriceMicro:
        quotes.preMarkupPriceMicro !== null ? quotes.preMarkupPriceMicro.toString() : null,
      expiryFloorMicro:
        quotes.expiryFloorMicro !== null ? quotes.expiryFloorMicro.toString() : null,
      priceFresh: isPriceFresh(row.price_updated_at, config.priceMaxAgeMinutes)
    };
  });

  const history = {};
  for (const h of historyRows) {
    if (!history[h.gpu_key]) {
      history[h.gpu_key] = [];
    }
    history[h.gpu_key].push({
      day: formatDayStr(h.day),
      priceMicro: String(h.price_micro)
    });
  }

  return {
    status: state.status,
    lastSuccessAt: state.lastSuccessAt,
    lastAttemptAt: state.lastAttemptAt,
    lastError: state.lastError,
    sources: state.sources,
    chargingEnabled: isChargingEnabled(env),
    chain,
    usdgAddress,
    treasuryAddress,
    onchainReady: Boolean(usdgAddress && treasuryAddress),
    config,
    terms: GPU_TERMS,
    gpus,
    series,
    history,
    account:
      session && accountRows.length > 0
        ? {
            address: session.address,
            creditMicro: String(accountRows[0].credit_micro)
          }
        : null
  };
}

export async function handleGpuPrices({ request, env, sql, session }) {
  const overview = await getGpuOverview(sql, env, session);
  const status = overview.status === "unavailable" ? 503 : 200;
  const cacheControl = !session && status === 200 ? "public, max-age=10, s-maxage=20" : "no-store";
  return jsonOut(overview, status, request.method, cacheControl);
}

export async function handleGpuWalletBalance({ request, env, session }) {
  if (!session) {
    return jsonOut({ authenticated: false, walletUsdgMicro: null }, 200, request.method);
  }
  const usdgAddress = safeConfigAddress(env?.USDG_ADDRESS);
  const walletUsdgMicro = usdgAddress
    ? await readWalletUsdgMicro(env, usdgAddress, session.address)
    : "unavailable";
  return jsonOut({ authenticated: true, walletUsdgMicro }, 200, request.method);
}

export async function buyGpuHours(sql, env, { address, seriesId, hours, clientKey }) {
  const config = getGpuConfig(env);
  if (config.paused) {
    return { ok: false, status: 503, error: "GPU hour purchases are currently paused" };
  }

  const amountHours = BigInt(hours);
  const amountMicroHours = amountHours * MICRO_UNIT;
  const idempRef = `${address.toLowerCase()}:${clientKey}`;

  return withTransaction(sql, async (tx) => {
    const existing = await tx`
      select id, address, series_id, gpu_key, symbol, hours_micro, locked_price_micro, pre_markup_price_micro, expires_at
      from gpu_hour_lots
      where source_kind = 'mint'
        and source_ref = ${idempRef}
    `;
    if (existing.length > 0) {
      const acct = await tx`select credit_micro from accounts where address = ${address}`;
      const lot = existing[0];
      return {
        ok: true,
        idempotent: true,
        costMicro: (amountHours * BigInt(lot.locked_price_micro)).toString(),
        creditMicro: String(acct[0].credit_micro),
        lot: {
          id: lot.id,
          seriesId: Number(lot.series_id),
          gpuKey: lot.gpu_key,
          symbol: lot.symbol,
          hoursMicro: String(lot.hours_micro),
          lockedPriceMicro: String(lot.locked_price_micro),
          preMarkupPriceMicro: String(lot.pre_markup_price_micro),
          expiresAt: new Date(lot.expires_at).toISOString()
        }
      };
    }

    const seriesRows = await tx`
      select
        s.id,
        s.symbol,
        s.gpu_key,
        s.term_days,
        s.premium_bps,
        s.expires_at,
        s.cap_micro_hours,
        s.sold_micro_hours,
        s.active,
        c.buyable,
        c.market_micro,
        c.price_updated_at
      from gpu_series s
      join gpu_catalog c on c.key = s.gpu_key
      where s.id = ${seriesId}
      for update of s
    `;

    if (seriesRows.length === 0) {
      return { ok: false, status: 404, error: "Series not found" };
    }
    const series = seriesRows[0];
    if (!series.active || !series.buyable) {
      return { ok: false, status: 400, error: "This GPU series is not open for purchase" };
    }
    if (new Date(series.expires_at).getTime() <= Date.now()) {
      return { ok: false, status: 400, error: "This GPU series has expired" };
    }
    if (
      series.market_micro === null ||
      !isPriceFresh(series.price_updated_at, config.priceMaxAgeMinutes)
    ) {
      return {
        ok: false,
        status: 503,
        error: "GPU price feed is unavailable or stale; purchase refused to protect pricing"
      };
    }

    const capMicro = BigInt(series.cap_micro_hours);
    const soldMicro = BigInt(series.sold_micro_hours);
    if (soldMicro + amountMicroHours > capMicro) {
      const remainingHours = (capMicro - soldMicro) / MICRO_UNIT;
      return {
        ok: false,
        status: 409,
        error: `Series cap exceeded (${remainingHours.toString()} hours remaining)`
      };
    }

    const { lockedPriceMicro, preMarkupPriceMicro } = computeSeriesUnitPrices(series.market_micro, {
      markupBps: config.markupBps,
      premiumBps: Number(series.premium_bps),
      expiryFeeBps: config.expiryFeeBps
    });
    if (!lockedPriceMicro || !preMarkupPriceMicro) {
      return { ok: false, status: 503, error: "GPU quote could not be computed" };
    }

    const totalCostMicro = amountHours * lockedPriceMicro;
    const reserveAddMicro = amountHours * preMarkupPriceMicro;

    const acctRows = await tx`
      select credit_micro
      from accounts
      where address = ${address}
      for update
    `;
    if (acctRows.length === 0) {
      return { ok: false, status: 404, error: "Account not found" };
    }

    const creditMicro = BigInt(acctRows[0].credit_micro);
    if (creditMicro < totalCostMicro) {
      return {
        ok: false,
        status: 402,
        error: "Insufficient USDG credit balance",
        availableMicro: creditMicro.toString(),
        requiredMicro: totalCostMicro.toString()
      };
    }

    await consumeEarnLotsInTx(tx, address, totalCostMicro);

    await tx`
      update accounts
      set credit_micro = credit_micro - ${totalCostMicro.toString()},
          spent_micro = spent_micro + ${totalCostMicro.toString()}
      where address = ${address}
    `;

    await tx`
      insert into ledger (address, delta_micro, kind, ref)
      values (${address}, ${(-totalCostMicro).toString()}, 'gpu_buy', ${idempRef})
    `;

    await tx`
      update gpu_series
      set sold_micro_hours = sold_micro_hours + ${amountMicroHours.toString()},
          reserve_micro = reserve_micro + ${reserveAddMicro.toString()}
      where id = ${series.id}
    `;

    const lotId = randomHex32();
    await tx`
      insert into gpu_hour_lots (
        id, address, series_id, gpu_key, symbol,
        hours_micro, listed_micro, locked_price_micro, pre_markup_price_micro,
        expires_at, source_kind, source_ref
      ) values (
        ${lotId},
        ${address},
        ${series.id},
        ${series.gpu_key},
        ${series.symbol},
        ${amountMicroHours.toString()},
        0,
        ${lockedPriceMicro.toString()},
        ${preMarkupPriceMicro.toString()},
        ${series.expires_at},
        'mint',
        ${idempRef}
      )
    `;

    const newCredit = creditMicro - totalCostMicro;
    return {
      ok: true,
      idempotent: false,
      costMicro: totalCostMicro.toString(),
      creditMicro: newCredit.toString(),
      lot: {
        id: lotId,
        seriesId: Number(series.id),
        gpuKey: series.gpu_key,
        symbol: series.symbol,
        hoursMicro: amountMicroHours.toString(),
        lockedPriceMicro: lockedPriceMicro.toString(),
        preMarkupPriceMicro: preMarkupPriceMicro.toString(),
        expiresAt: new Date(series.expires_at).toISOString()
      }
    };
  });
}

export async function handleGpuBuy({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonOut({ error: "Charging is paused until launch mode is enabled" }, 503, request.method);
  }

  const body = await readJsonObject(request, {
    allowedKeys: ["seriesId", "hours", "clientKey"]
  });
  const seriesId = validatePositiveInt(body.seriesId, "seriesId", { min: 1, max: 1_000_000_000 });
  const hours = validatePositiveInt(body.hours, "hours", { min: 1, max: 100_000 });
  const clientKey = parseClientKey(body.clientKey);

  const result = await buyGpuHours(sql, env, {
    address: session.address,
    seriesId,
    hours,
    clientKey
  });

  if (!result.ok) {
    return jsonOut(
      {
        error: result.error,
        availableMicro: result.availableMicro,
        requiredMicro: result.requiredMicro
      },
      result.status,
      request.method
    );
  }

  return jsonOut(result, result.idempotent ? 200 : 201, request.method);
}

export async function getGpuMarketData(sql, env, session = null, { onlyMine = false, gpuKey = "" } = {}) {
  const overview = await getGpuOverview(sql, env, session);
  if (!sql) {
    return {
      ...overview,
      listings: [],
      balancesBySeries: {},
      trades: []
    };
  }

  const listingsRows = onlyMine && session
    ? await sql`
        select
          l.id,
          l.seller,
          l.series_id,
          l.gpu_key,
          c.name as gpu_name,
          l.symbol,
          l.total_micro_hours,
          l.remaining_micro_hours,
          l.price_micro,
          l.expires_at,
          l.state,
          l.created_at
        from gpu_market_listings l
        join gpu_catalog c on c.key = l.gpu_key
        where l.state = 'open'
          and l.seller = ${session.address}
        order by l.series_id asc, l.price_micro asc, l.id asc
      `
    : await sql`
        select
          l.id,
          l.seller,
          l.series_id,
          l.gpu_key,
          c.name as gpu_name,
          l.symbol,
          l.total_micro_hours,
          l.remaining_micro_hours,
          l.price_micro,
          l.expires_at,
          l.state,
          l.created_at
        from gpu_market_listings l
        join gpu_catalog c on c.key = l.gpu_key
        where l.state = 'open'
          and l.expires_at > now()
          and l.remaining_micro_hours > 0
        order by l.series_id asc, l.price_micro asc, l.id asc
      `;

  const balancesBySeries = {};
  let trades = [];
  if (session) {
    const [balRows, tradeRows] = await Promise.all([
      sql`
        select
          series_id,
          coalesce(sum(hours_micro), 0)::bigint as available_micro,
          coalesce(sum(listed_micro), 0)::bigint as listed_micro
        from gpu_hour_lots
        where address = ${session.address}
          and expires_at > now()
        group by series_id
      `,
      sql`
        select
          t.id,
          t.listing_id,
          t.buyer,
          t.seller,
          l.symbol,
          l.gpu_key,
          t.hours_micro,
          t.price_micro,
          t.cost_micro,
          t.fee_micro,
          t.seller_proceeds_micro,
          t.payment_method,
          t.tx_hash,
          t.created_at
        from gpu_market_trades t
        join gpu_market_listings l on l.id = t.listing_id
        where t.buyer = ${session.address} or t.seller = ${session.address}
        order by t.created_at desc
        limit 25
      `
    ]);
    for (const r of balRows) {
      balancesBySeries[String(r.series_id)] = {
        availableMicroHours: String(r.available_micro),
        listedMicroHours: String(r.listed_micro)
      };
    }
    const me = session.address.toLowerCase();
    trades = tradeRows.map((t) => ({
      id: t.id,
      listingId: Number(t.listing_id),
      side: t.buyer.toLowerCase() === me ? "buy" : "sell",
      symbol: t.symbol,
      gpuKey: t.gpu_key,
      hoursMicro: String(t.hours_micro),
      priceMicro: String(t.price_micro),
      costMicro: String(t.cost_micro),
      feeMicro: String(t.fee_micro),
      proceedsMicro: String(t.seller_proceeds_micro),
      paymentMethod: t.payment_method,
      txHash: t.tx_hash ?? null,
      createdAt: new Date(t.created_at).toISOString()
    }));
  }

  const seriesById = new Map(overview.series.map((s) => [s.id, s]));
  const normalizedFilter = gpuKey.trim().toLowerCase();

  const listings = listingsRows
    .filter((row) => !normalizedFilter || row.gpu_key === normalizedFilter)
    .map((row) => {
      const s = seriesById.get(Number(row.series_id));
      const mintQuoteMicro = s?.lockedPriceMicro ? BigInt(s.lockedPriceMicro) : null;
      const priceMicro = BigInt(row.price_micro);
      let vsMintBps = null;
      if (mintQuoteMicro !== null && mintQuoteMicro > 0n) {
        vsMintBps = Number(((priceMicro - mintQuoteMicro) * 10_000n) / mintQuoteMicro);
      }
      const isMine = Boolean(session && row.seller.toLowerCase() === session.address.toLowerCase());
      return {
        id: Number(row.id),
        sellerLabel: shortAddress(row.seller),
        isMine,
        seriesId: Number(row.series_id),
        gpuKey: row.gpu_key,
        gpuName: row.gpu_name,
        symbol: row.symbol,
        totalMicroHours: String(row.total_micro_hours),
        remainingMicroHours: String(row.remaining_micro_hours),
        priceMicro: priceMicro.toString(),
        mintQuoteMicro: mintQuoteMicro !== null ? mintQuoteMicro.toString() : null,
        vsMintBps,
        expiresAt: new Date(row.expires_at).toISOString(),
        expired: new Date(row.expires_at).getTime() <= Date.now(),
        createdAt: new Date(row.created_at).toISOString()
      };
    });

  return {
    ...overview,
    listings,
    balancesBySeries,
    trades
  };
}

export async function handleGpuMarket({ request, env, sql, session }) {
  const url = new URL(request.url);
  const onlyMine = url.searchParams.get("onlyMine") === "1";
  const gpuKey = (url.searchParams.get("gpu") || "").trim();
  if (gpuKey && !/^[a-z0-9]{2,20}$/.test(gpuKey)) {
    throw new ValidationError("gpu", "Invalid gpu filter");
  }
  const data = await getGpuMarketData(sql, env, session, { onlyMine, gpuKey });
  const status = data.status === "unavailable" ? 503 : 200;
  const cacheControl = !session && status === 200 ? "public, max-age=10, s-maxage=20" : "no-store";
  return jsonOut(data, status, request.method, cacheControl);
}

export async function listGpuHoursOnMarket(sql, env, { address, seriesId, amountMicroHours, priceMicro, clientKey }) {
  const config = getGpuConfig(env);
  if (config.paused) {
    return { ok: false, status: 503, error: "Market listings are currently paused" };
  }

  return withTransaction(sql, async (tx) => {
    const existing = await tx`
      select id, series_id, gpu_key, symbol, total_micro_hours, remaining_micro_hours, price_micro, expires_at, state
      from gpu_market_listings
      where seller = ${address}
        and client_key = ${clientKey}
    `;
    if (existing.length > 0) {
      const l = existing[0];
      return {
        ok: true,
        idempotent: true,
        listing: {
          id: Number(l.id),
          seriesId: Number(l.series_id),
          gpuKey: l.gpu_key,
          symbol: l.symbol,
          totalMicroHours: String(l.total_micro_hours),
          remainingMicroHours: String(l.remaining_micro_hours),
          priceMicro: String(l.price_micro),
          expiresAt: new Date(l.expires_at).toISOString(),
          state: l.state
        }
      };
    }

    const seriesRows = await tx`
      select id, symbol, gpu_key, expires_at, active
      from gpu_series
      where id = ${seriesId}
    `;
    if (seriesRows.length === 0) {
      return { ok: false, status: 404, error: "Series not found" };
    }
    const series = seriesRows[0];
    if (new Date(series.expires_at).getTime() <= Date.now()) {
      return { ok: false, status: 400, error: "Cannot list expired hours on the market" };
    }

    const lotRows = await tx`
      select id, hours_micro
      from gpu_hour_lots
      where address = ${address}
        and series_id = ${seriesId}
        and expires_at > now()
        and swapped_back_at is null
        and hours_micro > 0
      order by created_at asc, id asc
      for update
    `;

    let totalAvailable = 0n;
    for (const lot of lotRows) {
      totalAvailable += BigInt(lot.hours_micro);
    }
    if (totalAvailable < amountMicroHours) {
      return {
        ok: false,
        status: 400,
        error: `Insufficient ${series.symbol} hours to list`
      };
    }

    const inserted = await tx`
      insert into gpu_market_listings (
        seller, series_id, gpu_key, symbol,
        total_micro_hours, remaining_micro_hours, price_micro,
        expires_at, state, client_key
      ) values (
        ${address},
        ${series.id},
        ${series.gpu_key},
        ${series.symbol},
        ${amountMicroHours.toString()},
        ${amountMicroHours.toString()},
        ${priceMicro.toString()},
        ${series.expires_at},
        'open',
        ${clientKey}
      )
      returning id, expires_at
    `;
    const listingId = Number(inserted[0].id);

    let remainingToReserve = amountMicroHours;
    for (const lot of lotRows) {
      if (remainingToReserve <= 0n) break;
      const avail = BigInt(lot.hours_micro);
      const take = avail < remainingToReserve ? avail : remainingToReserve;
      await tx`
        update gpu_hour_lots
        set hours_micro = hours_micro - ${take.toString()},
            listed_micro = listed_micro + ${take.toString()}
        where id = ${lot.id}
      `;
      await tx`
        insert into gpu_listing_reservations (listing_id, lot_id, hours_micro)
        values (${listingId}, ${lot.id}, ${take.toString()})
      `;
      remainingToReserve -= take;
    }

    return {
      ok: true,
      idempotent: false,
      listing: {
        id: listingId,
        seriesId: Number(series.id),
        gpuKey: series.gpu_key,
        symbol: series.symbol,
        totalMicroHours: amountMicroHours.toString(),
        remainingMicroHours: amountMicroHours.toString(),
        priceMicro: priceMicro.toString(),
        expiresAt: new Date(inserted[0].expires_at).toISOString(),
        state: "open"
      }
    };
  });
}

export async function handleGpuMarketList({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  const body = await readJsonObject(request, {
    allowedKeys: ["seriesId", "hours", "priceUsd", "clientKey"]
  });
  const seriesId = validatePositiveInt(body.seriesId, "seriesId", { min: 1, max: 1_000_000_000 });
  const amountMicroHours = parseDecimalToMicro(body.hours, "hours", {
    minMicro: MIN_LISTING_MICRO_HOURS,
    maxMicro: MAX_HOURS_VALUE
  });
  const priceMicro = parseDecimalToMicro(body.priceUsd, "priceUsd", {
    minMicro: 1n,
    maxMicro: MAX_PRICE_MICRO
  });
  const clientKey = parseClientKey(body.clientKey);

  const result = await listGpuHoursOnMarket(sql, env, {
    address: session.address,
    seriesId,
    amountMicroHours,
    priceMicro,
    clientKey
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, result.idempotent ? 200 : 201, request.method);
}

export async function buyListedGpuHours(
  sql,
  env,
  { buyerAddress, listingId, requestMicroHours, maxCostMicro = null, clientKey }
) {
  const config = getGpuConfig(env);
  if (config.paused) {
    return { ok: false, status: 503, error: "Market trading is currently paused" };
  }

  return withTransaction(sql, async (tx) => {
    const existingTrade = await tx`
      select id, buyer_lot_id, hours_micro, price_micro, cost_micro, fee_micro, seller_proceeds_micro
      from gpu_market_trades
      where buyer = ${buyerAddress}
        and client_key = ${clientKey}
    `;
    if (existingTrade.length > 0) {
      const t = existingTrade[0];
      const acct = await tx`select credit_micro from accounts where address = ${buyerAddress}`;
      return {
        ok: true,
        idempotent: true,
        trade: {
          id: t.id,
          lotId: t.buyer_lot_id,
          hoursMicro: String(t.hours_micro),
          priceMicro: String(t.price_micro),
          costMicro: String(t.cost_micro),
          feeMicro: String(t.fee_micro)
        },
        creditMicro: String(acct[0].credit_micro)
      };
    }

    const listingRows = await tx`
      select
        l.id,
        l.seller,
        l.series_id,
        l.gpu_key,
        l.symbol,
        l.remaining_micro_hours,
        l.price_micro,
        l.expires_at,
        l.state,
        s.reserve_micro,
        s.sold_micro_hours
      from gpu_market_listings l
      join gpu_series s on s.id = l.series_id
      where l.id = ${listingId}
      for update of l
    `;
    if (listingRows.length === 0) {
      return { ok: false, status: 404, error: "Listing not found" };
    }
    const listing = listingRows[0];
    if (listing.state !== "open" || BigInt(listing.remaining_micro_hours) <= 0n) {
      return { ok: false, status: 409, error: "Listing is no longer open" };
    }
    if (new Date(listing.expires_at).getTime() <= Date.now()) {
      return { ok: false, status: 400, error: "Listing has expired" };
    }
    if (listing.seller.toLowerCase() === buyerAddress.toLowerCase()) {
      return { ok: false, status: 400, error: "Cannot buy your own listing; cancel it instead" };
    }

    const remaining = BigInt(listing.remaining_micro_hours);
    let buyMicro = requestMicroHours > remaining ? remaining : requestMicroHours;
    const leftAfter = remaining - buyMicro;
    if (leftAfter > 0n && leftAfter < MIN_LISTING_MICRO_HOURS) {
      buyMicro = remaining;
    }

    const priceMicro = BigInt(listing.price_micro);
    const costMicro = ceilDiv(buyMicro * priceMicro, MICRO_UNIT);
    if (costMicro <= 0n) {
      return { ok: false, status: 400, error: "Order total rounds to zero" };
    }
    if (maxCostMicro !== null && costMicro > BigInt(maxCostMicro)) {
      return { ok: false, status: 409, error: "Listing cost exceeds maximum accepted total" };
    }

    const feeMicro = (costMicro * BigInt(config.marketFeeBps)) / 10_000n;
    const sellerProceedsMicro = costMicro - feeMicro;

    // Lock buyer and seller accounts in deterministic address order to prevent deadlocks.
    const acctRows = await tx`
      select address, credit_micro
      from accounts
      where address in (${buyerAddress}, ${listing.seller})
      order by address asc
      for update
    `;
    const buyerAcct = acctRows.find((a) => a.address.toLowerCase() === buyerAddress.toLowerCase());
    const sellerAcct = acctRows.find(
      (a) => a.address.toLowerCase() === listing.seller.toLowerCase()
    );
    if (!buyerAcct || !sellerAcct) {
      return { ok: false, status: 404, error: "Account not found" };
    }

    const buyerCredit = BigInt(buyerAcct.credit_micro);
    if (buyerCredit < costMicro) {
      return {
        ok: false,
        status: 402,
        error: "Insufficient USDG credit balance",
        availableMicro: buyerCredit.toString(),
        requiredMicro: costMicro.toString()
      };
    }

    const tradeId = randomHex32();
    const tradeRef = `market:${tradeId}`;

    await consumeEarnLotsInTx(tx, buyerAddress, costMicro);

    await tx`
      update accounts
      set credit_micro = credit_micro - ${costMicro.toString()},
          spent_micro = spent_micro + ${costMicro.toString()}
      where address = ${buyerAcct.address}
    `;
    await tx`
      insert into ledger (address, delta_micro, kind, ref)
      values (${buyerAcct.address}, ${(-costMicro).toString()}, 'gpu_market_buy', ${tradeRef})
    `;

    if (sellerProceedsMicro > 0n) {
      await tx`
        update accounts
        set credit_micro = credit_micro + ${sellerProceedsMicro.toString()}
        where address = ${sellerAcct.address}
      `;
      await tx`
        insert into ledger (address, delta_micro, kind, ref)
        values (${sellerAcct.address}, ${sellerProceedsMicro.toString()}, 'gpu_market_sell', ${tradeRef})
      `;
    }

    // Consume reservation allocations from seller's backing lots.
    const resRows = await tx`
      select r.lot_id, r.hours_micro, l.pre_markup_price_micro
      from gpu_listing_reservations r
      join gpu_hour_lots l on l.id = r.lot_id
      where r.listing_id = ${listing.id}
        and r.hours_micro > 0
      order by r.lot_id asc
      for update
    `;

    let leftToConsume = buyMicro;
    let weightedPreMarkup = 0n;
    for (const r of resRows) {
      if (leftToConsume <= 0n) break;
      const avail = BigInt(r.hours_micro);
      const take = avail < leftToConsume ? avail : leftToConsume;
      await tx`
        update gpu_listing_reservations
        set hours_micro = hours_micro - ${take.toString()}
        where listing_id = ${listing.id}
          and lot_id = ${r.lot_id}
      `;
      await tx`
        update gpu_hour_lots
        set listed_micro = listed_micro - ${take.toString()}
        where id = ${r.lot_id}
      `;
      weightedPreMarkup += take * BigInt(r.pre_markup_price_micro);
      leftToConsume -= take;
    }

    const avgSellerPreMarkup = buyMicro > 0n ? weightedPreMarkup / buyMicro : priceMicro;
    const preMarkupForBuyer =
      avgSellerPreMarkup > 0n && avgSellerPreMarkup < priceMicro ? avgSellerPreMarkup : priceMicro;

    const newRemaining = remaining - buyMicro;
    const newState = newRemaining === 0n ? "filled" : "open";
    await tx`
      update gpu_market_listings
      set remaining_micro_hours = ${newRemaining.toString()},
          state = ${newState},
          updated_at = now()
      where id = ${listing.id}
    `;

    const buyerLotId = randomHex32();
    await tx`
      insert into gpu_hour_lots (
        id, address, series_id, gpu_key, symbol,
        hours_micro, listed_micro, locked_price_micro, pre_markup_price_micro,
        expires_at, source_kind, source_ref
      ) values (
        ${buyerLotId},
        ${buyerAcct.address},
        ${listing.series_id},
        ${listing.gpu_key},
        ${listing.symbol},
        ${buyMicro.toString()},
        0,
        ${priceMicro.toString()},
        ${preMarkupForBuyer.toString()},
        ${listing.expires_at},
        'market',
        ${tradeId}
      )
    `;

    await tx`
      insert into gpu_market_trades (
        id, listing_id, buyer, seller, buyer_lot_id,
        hours_micro, price_micro, cost_micro, fee_micro, seller_proceeds_micro,
        client_key
      ) values (
        ${tradeId},
        ${listing.id},
        ${buyerAcct.address},
        ${sellerAcct.address},
        ${buyerLotId},
        ${buyMicro.toString()},
        ${priceMicro.toString()},
        ${costMicro.toString()},
        ${feeMicro.toString()},
        ${sellerProceedsMicro.toString()},
        ${clientKey}
      )
    `;

    return {
      ok: true,
      idempotent: false,
      trade: {
        id: tradeId,
        lotId: buyerLotId,
        hoursMicro: buyMicro.toString(),
        priceMicro: priceMicro.toString(),
        costMicro: costMicro.toString(),
        feeMicro: feeMicro.toString()
      },
      creditMicro: (buyerCredit - costMicro).toString()
    };
  });
}

export async function handleGpuMarketBuy({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonOut({ error: "Charging is paused until launch mode is enabled" }, 503, request.method);
  }
  const body = await readJsonObject(request, {
    allowedKeys: ["listingId", "hours", "maxCostMicro", "clientKey"]
  });
  const listingId = validatePositiveInt(body.listingId, "listingId", { min: 1, max: 1_000_000_000 });
  const requestMicroHours = parseDecimalToMicro(body.hours, "hours", {
    minMicro: MIN_LISTING_MICRO_HOURS,
    maxMicro: MAX_HOURS_VALUE
  });
  let maxCostMicro = null;
  if (body.maxCostMicro !== undefined && body.maxCostMicro !== null) {
    const str = String(body.maxCostMicro).trim();
    if (!/^\d+$/.test(str)) {
      throw new ValidationError("maxCostMicro", "maxCostMicro must be a non-negative integer string");
    }
    maxCostMicro = str;
  }
  const clientKey = parseClientKey(body.clientKey);

  const result = await buyListedGpuHours(sql, env, {
    buyerAddress: session.address,
    listingId,
    requestMicroHours,
    maxCostMicro,
    clientKey
  });

  if (!result.ok) {
    return jsonOut(
      {
        error: result.error,
        availableMicro: result.availableMicro,
        requiredMicro: result.requiredMicro
      },
      result.status,
      request.method
    );
  }
  return jsonOut(result, result.idempotent ? 200 : 201, request.method);
}

export async function cancelGpuListing(sql, { sellerAddress, listingId }) {
  return withTransaction(sql, async (tx) => {
    const listingRows = await tx`
      select id, seller, remaining_micro_hours, state
      from gpu_market_listings
      where id = ${listingId}
      for update
    `;
    if (listingRows.length === 0) {
      return { ok: false, status: 404, error: "Listing not found" };
    }
    const listing = listingRows[0];
    if (listing.seller.toLowerCase() !== sellerAddress.toLowerCase()) {
      return { ok: false, status: 404, error: "Listing not found" };
    }
    if (listing.state !== "open") {
      return { ok: false, status: 409, error: `Listing is already ${listing.state}` };
    }

    const resRows = await tx`
      select lot_id, hours_micro
      from gpu_listing_reservations
      where listing_id = ${listing.id}
        and hours_micro > 0
      order by lot_id asc
      for update
    `;

    let returnedMicroHours = 0n;
    for (const r of resRows) {
      const qty = BigInt(r.hours_micro);
      await tx`
        update gpu_hour_lots
        set hours_micro = hours_micro + ${qty.toString()},
            listed_micro = listed_micro - ${qty.toString()}
        where id = ${r.lot_id}
      `;
      await tx`
        update gpu_listing_reservations
        set hours_micro = 0
        where listing_id = ${listing.id}
          and lot_id = ${r.lot_id}
      `;
      returnedMicroHours += qty;
    }

    await tx`
      update gpu_market_listings
      set remaining_micro_hours = 0,
          state = 'cancelled',
          updated_at = now()
      where id = ${listing.id}
    `;

    return {
      ok: true,
      listingId: Number(listing.id),
      returnedMicroHours: returnedMicroHours.toString()
    };
  });
}

export async function handleGpuMarketCancel({ request, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  const body = await readJsonObject(request, { allowedKeys: ["listingId"] });
  const listingId = validatePositiveInt(body.listingId, "listingId", { min: 1, max: 1_000_000_000 });
  const result = await cancelGpuListing(sql, {
    sellerAddress: session.address,
    listingId
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, 200, request.method);
}

export async function getGpuHoldings(sql, env, session) {
  const config = getGpuConfig(env);
  if (!session || !sql) {
    return {
      authenticated: Boolean(session),
      config,
      lots: [],
      summary: null
    };
  }

  const rows = await sql`
    select
      h.id,
      h.series_id,
      h.gpu_key,
      c.name as gpu_name,
      c.market_micro,
      c.price_updated_at,
      h.symbol,
      h.hours_micro,
      h.listed_micro,
      h.locked_price_micro,
      h.pre_markup_price_micro,
      h.expires_at,
      h.swapped_back_at,
      h.source_kind,
      h.payment_method,
      h.tx_hash,
      h.created_at
    from gpu_hour_lots h
    join gpu_catalog c on c.key = h.gpu_key
    where h.address = ${session.address}
      and (h.hours_micro > 0 or h.listed_micro > 0)
    order by h.expires_at asc, h.created_at desc
  `;

  let totalAvailableMicroHours = 0n;
  let totalListedMicroHours = 0n;
  let totalValueMicro = 0n;
  let valueUnavailable = false;
  const nowMs = Date.now();

  const lots = rows.map((r) => {
    const avail = BigInt(r.hours_micro);
    const listed = BigInt(r.listed_micro);
    const totalLot = avail + listed;
    totalAvailableMicroHours += avail;
    totalListedMicroHours += listed;

    const marketMicro = r.market_micro !== null ? BigInt(r.market_micro) : null;
    if (marketMicro === null) {
      valueUnavailable = true;
    } else {
      totalValueMicro += (totalLot * marketMicro) / MICRO_UNIT;
    }

    const preMarkup = BigInt(r.pre_markup_price_micro);
    let expiryFloorMicro = null;
    if (marketMicro !== null) {
      const afterFee = (marketMicro * (10_000n - BigInt(config.expiryFeeBps))) / 10_000n;
      expiryFloorMicro = afterFee < preMarkup ? afterFee : preMarkup;
    }

    const expMs = new Date(r.expires_at).getTime();
    return {
      id: r.id,
      seriesId: Number(r.series_id),
      gpuKey: r.gpu_key,
      gpuName: r.gpu_name,
      symbol: r.symbol,
      hoursMicro: avail.toString(),
      listedMicro: listed.toString(),
      lockedPriceMicro: String(r.locked_price_micro),
      preMarkupPriceMicro: preMarkup.toString(),
      todayMarketMicro: marketMicro !== null ? marketMicro.toString() : null,
      expiryFloorMicro: expiryFloorMicro !== null ? expiryFloorMicro.toString() : null,
      expiresAt: new Date(r.expires_at).toISOString(),
      expired: expMs <= nowMs,
      swappedBackAt: r.swapped_back_at ? new Date(r.swapped_back_at).toISOString() : null,
      sourceKind: r.source_kind,
      paymentMethod: r.payment_method || "credit",
      txHash: r.tx_hash ?? null,
      createdAt: new Date(r.created_at).toISOString()
    };
  });

  return {
    authenticated: true,
    config,
    lots,
    summary: {
      totalAvailableMicroHours: totalAvailableMicroHours.toString(),
      totalListedMicroHours: totalListedMicroHours.toString(),
      valueAtTodayMicro: valueUnavailable ? "unavailable" : totalValueMicro.toString(),
      lotsCount: lots.length
    }
  };
}

export async function handleGpuHours({ request, env, sql, session }) {
  if (!sql) {
    return jsonOut({ authenticated: false, error: "Database unavailable" }, 503, request.method);
  }
  const data = await getGpuHoldings(sql, env, session);
  return jsonOut(data, 200, request.method);
}

export async function swapExpiredGpuLot(sql, env, { address, lotId }) {
  const config = getGpuConfig(env);
  const swapRef = `swap:${lotId}`;

  return withTransaction(sql, async (tx) => {
    const lotRows = await tx`
      select
        h.id,
        h.address,
        h.series_id,
        h.gpu_key,
        h.symbol,
        h.hours_micro,
        h.listed_micro,
        h.pre_markup_price_micro,
        h.expires_at,
        h.swapped_back_at,
        c.market_micro,
        c.price_updated_at
      from gpu_hour_lots h
      join gpu_catalog c on c.key = h.gpu_key
      where h.id = ${lotId}
      for update of h
    `;
    if (lotRows.length === 0 || lotRows[0].address.toLowerCase() !== address.toLowerCase()) {
      return { ok: false, status: 404, error: "Lot not found" };
    }
    const lot = lotRows[0];
    if (lot.swapped_back_at !== null) {
      return { ok: false, status: 409, error: "Lot was already swapped back" };
    }
    if (new Date(lot.expires_at).getTime() > Date.now()) {
      return { ok: false, status: 400, error: "Lot has not expired yet" };
    }
    if (BigInt(lot.listed_micro) > 0n) {
      return {
        ok: false,
        status: 409,
        error: "Cancel open market listings for this lot before swapping back"
      };
    }
    const availMicroHours = BigInt(lot.hours_micro);
    if (availMicroHours <= 0n) {
      return { ok: false, status: 400, error: "No available hours remaining in this lot" };
    }

    const preMarkup = BigInt(lot.pre_markup_price_micro);
    const updatedMs = lot.price_updated_at ? new Date(lot.price_updated_at).getTime() : 0;
    const withinThreeDays = updatedMs > 0 && Date.now() - updatedMs <= STALE_FALLBACK_MS;

    let ratePerHour = preMarkup;
    if (withinThreeDays && lot.market_micro !== null && BigInt(lot.market_micro) > 0n) {
      const marketMicro = BigInt(lot.market_micro);
      const afterFee = (marketMicro * (10_000n - BigInt(config.expiryFeeBps))) / 10_000n;
      ratePerHour = afterFee < preMarkup ? afterFee : preMarkup;
    }

    const refundMicro = (availMicroHours * ratePerHour) / MICRO_UNIT;

    await tx`
      update gpu_hour_lots
      set hours_micro = 0,
          swapped_back_at = now()
      where id = ${lot.id}
    `;

    const insertedLedger = await tx`
      insert into ledger (address, delta_micro, kind, ref)
      values (${lot.address}, ${refundMicro.toString()}, 'gpu_expiry_refund', ${swapRef})
      on conflict (kind, ref) where ref is not null do nothing
      returning id
    `;

    let creditMicro;
    if (insertedLedger.length > 0 && refundMicro > 0n) {
      const updatedAcct = await tx`
        update accounts
        set credit_micro = credit_micro + ${refundMicro.toString()}
        where address = ${lot.address}
        returning credit_micro
      `;
      creditMicro = String(updatedAcct[0].credit_micro);
    } else {
      const acct = await tx`select credit_micro from accounts where address = ${lot.address}`;
      creditMicro = String(acct[0].credit_micro);
    }

    return {
      ok: true,
      lotId: lot.id,
      refundMicro: refundMicro.toString(),
      ratePerHourMicro: ratePerHour.toString(),
      creditMicro
    };
  });
}

export async function handleGpuSwapExpired({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  const body = await readJsonObject(request, { allowedKeys: ["lotId"] });
  const lotId = validateString(body.lotId, "lotId", {
    min: 8,
    max: 128,
    pattern: /^[a-zA-Z0-9_-]+$/
  });

  const result = await swapExpiredGpuLot(sql, env, {
    address: session.address,
    lotId
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, 200, request.method);
}

function safeConfigAddress(raw) {
  if (!raw || /^<[^>]+>$/.test(String(raw).trim())) {
    return null;
  }
  try {
    return validateAddress(String(raw).trim(), "address");
  } catch {
    return null;
  }
}

async function readWalletUsdgMicro(env, usdgAddress, walletAddress) {
  try {
    const raw = await readErc20Uint(env, usdgAddress, "balanceOf", [walletAddress]);
    return raw.toString();
  } catch {
    return "unavailable";
  }
}

function validateTxHash(raw) {
  return validateString(raw, "txHash", {
    min: 66,
    max: 66,
    pattern: /^0x[0-9a-fA-F]{64}$/
  }).toLowerCase();
}

function requireOnchainTargets(env) {
  const usdgAddress = safeConfigAddress(env?.USDG_ADDRESS);
  const treasuryAddress = safeConfigAddress(env?.TREASURY_ADDRESS);
  if (!usdgAddress || !treasuryAddress) {
    throw new ValidationError(
      "config",
      "USDG_ADDRESS and TREASURY_ADDRESS must be configured for mainnet payments"
    );
  }
  const chain = getPublicChainInfo(env);
  return { usdgAddress, treasuryAddress, chain };
}

async function verifyUsdgTransferInReceipt(
  env,
  { txHash, usdgAddress, expectedFrom, expectedTo, minAmountMicro }
) {
  const receipt = await readRpc(env, "eth_getTransactionReceipt", [txHash]);
  if (!receipt) {
    return { pending: true };
  }
  if (BigInt(receipt.status || "0x0") !== 1n) {
    return { pending: false, reverted: true };
  }

  let matchedTotal = 0n;
  const fromTarget = expectedFrom.toLowerCase();
  const toTarget = expectedTo.toLowerCase();
  const tokenTarget = usdgAddress.toLowerCase();

  for (const log of receipt.logs || []) {
    if (!log || typeof log.address !== "string" || log.address.toLowerCase() !== tokenTarget) {
      continue;
    }
    try {
      const decoded = decodeEventLog({
        abi: ERC20_TRANSFER_ABI,
        data: log.data,
        topics: log.topics,
        strict: false
      });
      if (decoded.eventName !== "Transfer") continue;
      const from = String(decoded.args?.from || "").toLowerCase();
      const to = String(decoded.args?.to || "").toLowerCase();
      const value = BigInt(decoded.args?.value ?? 0);
      if (from === fromTarget && to === toTarget && value > 0n) {
        matchedTotal += value;
      }
    } catch {
      // Ignore non-Transfer logs.
    }
  }

  if (matchedTotal < BigInt(minAmountMicro)) {
    return { pending: false, reverted: false, verified: false };
  }

  return {
    pending: false,
    reverted: false,
    verified: true,
    transferredMicro: matchedTotal.toString(),
    blockNumber: BigInt(receipt.blockNumber || "0x0").toString()
  };
}

async function assertUnusedTxHash(tx, txHash) {
  const lower = txHash.toLowerCase();
  const [buyHit, marketHit, topupHit] = await Promise.all([
    tx`select id from gpu_buy_orders where lower(tx_hash) = ${lower} limit 1`,
    tx`select id from gpu_market_orders where lower(tx_hash) = ${lower} limit 1`,
    tx`select id from topups where lower(tx_hash) = ${lower} limit 1`
  ]);
  return buyHit.length === 0 && marketHit.length === 0 && topupHit.length === 0;
}

export async function quoteBuyGpuHoursOnChain(sql, env, { address, seriesId, hours, clientKey }) {
  const config = getGpuConfig(env);
  if (config.paused) {
    return { ok: false, status: 503, error: "GPU hour purchases are currently paused" };
  }
  const { usdgAddress, treasuryAddress, chain } = requireOnchainTargets(env);
  const amountHours = BigInt(hours);
  const amountMicroHours = amountHours * MICRO_UNIT;

  return withTransaction(sql, async (tx) => {
    const existing = await tx`
      select id, series_id, hours_micro, locked_price_micro, pre_markup_price_micro, cost_micro, state, expires_at
      from gpu_buy_orders
      where address = ${address}
        and client_key = ${clientKey}
    `;
    if (existing.length > 0 && existing[0].state === "quoted" && new Date(existing[0].expires_at).getTime() > Date.now()) {
      const o = existing[0];
      const data = encodeFunctionData({
        abi: ERC20_TRANSFER_ABI,
        functionName: "transfer",
        args: [treasuryAddress, BigInt(o.cost_micro)]
      });
      return {
        ok: true,
        orderId: o.id,
        seriesId: Number(o.series_id),
        hours,
        costMicro: String(o.cost_micro),
        usdgAddress,
        treasuryAddress,
        chain,
        tx: { from: address, to: usdgAddress, data }
      };
    }

    const seriesRows = await tx`
      select
        s.id,
        s.symbol,
        s.gpu_key,
        s.term_days,
        s.premium_bps,
        s.expires_at,
        s.cap_micro_hours,
        s.sold_micro_hours,
        s.active,
        c.buyable,
        c.market_micro,
        c.price_updated_at
      from gpu_series s
      join gpu_catalog c on c.key = s.gpu_key
      where s.id = ${seriesId}
      for update of s
    `;
    if (seriesRows.length === 0) {
      return { ok: false, status: 404, error: "Series not found" };
    }
    const series = seriesRows[0];
    if (!series.active || !series.buyable) {
      return { ok: false, status: 400, error: "This GPU series is not open for purchase" };
    }
    if (new Date(series.expires_at).getTime() <= Date.now()) {
      return { ok: false, status: 400, error: "This GPU series has expired" };
    }
    if (
      series.market_micro === null ||
      !isPriceFresh(series.price_updated_at, config.priceMaxAgeMinutes)
    ) {
      return {
        ok: false,
        status: 503,
        error: "GPU price feed is unavailable or stale; purchase refused to protect pricing"
      };
    }

    const quotedRows = await tx`
      select coalesce(sum(hours_micro), 0)::bigint as reserved_micro
      from gpu_buy_orders
      where series_id = ${series.id}
        and state = 'quoted'
        and expires_at > now()
    `;
    const capMicro = BigInt(series.cap_micro_hours);
    const soldMicro = BigInt(series.sold_micro_hours);
    const reservedMicro = BigInt(quotedRows[0]?.reserved_micro ?? 0);
    if (soldMicro + reservedMicro + amountMicroHours > capMicro) {
      const rem = (capMicro - soldMicro - reservedMicro) / MICRO_UNIT;
      return {
        ok: false,
        status: 409,
        error: `Series cap exceeded (${rem > 0n ? rem.toString() : "0"} hours remaining)`
      };
    }

    const { lockedPriceMicro, preMarkupPriceMicro } = computeSeriesUnitPrices(series.market_micro, {
      markupBps: config.markupBps,
      premiumBps: Number(series.premium_bps),
      expiryFeeBps: config.expiryFeeBps
    });
    if (!lockedPriceMicro || !preMarkupPriceMicro) {
      return { ok: false, status: 503, error: "GPU quote could not be computed" };
    }

    const costMicro = amountHours * lockedPriceMicro;
    const orderId = randomHex32();
    const expiresAt = new Date(Date.now() + QUOTE_TTL_SECONDS * 1000).toISOString();

    await tx`
      insert into gpu_buy_orders (
        id, address, series_id, hours_micro, locked_price_micro, pre_markup_price_micro,
        cost_micro, usdg_address, treasury, chain_id, state, client_key, expires_at
      ) values (
        ${orderId},
        ${address},
        ${series.id},
        ${amountMicroHours.toString()},
        ${lockedPriceMicro.toString()},
        ${preMarkupPriceMicro.toString()},
        ${costMicro.toString()},
        ${usdgAddress},
        ${treasuryAddress},
        ${chain.chainId},
        'quoted',
        ${clientKey},
        ${expiresAt}
      )
    `;

    const data = encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: "transfer",
      args: [treasuryAddress, costMicro]
    });

    return {
      ok: true,
      orderId,
      seriesId: Number(series.id),
      symbol: series.symbol,
      hours,
      costMicro: costMicro.toString(),
      usdgAddress,
      treasuryAddress,
      chain,
      tx: {
        from: address,
        to: usdgAddress,
        data
      }
    };
  });
}

export async function confirmBuyGpuHoursOnChain(sql, env, { address, orderId, txHash }) {
  const orderRows = await sql`
    select id, address, series_id, hours_micro, locked_price_micro, pre_markup_price_micro,
           cost_micro, usdg_address, treasury, state, tx_hash, lot_id
    from gpu_buy_orders
    where id = ${orderId}
  `;
  if (orderRows.length === 0 || orderRows[0].address.toLowerCase() !== address.toLowerCase()) {
    return { ok: false, status: 404, error: "Order not found" };
  }
  const order = orderRows[0];
  if (order.state === "confirmed") {
    return {
      ok: true,
      confirmed: true,
      idempotent: true,
      orderId: order.id,
      txHash: order.tx_hash,
      lotId: order.lot_id,
      costMicro: String(order.cost_micro)
    };
  }
  if (order.state === "cancelled") {
    return { ok: false, status: 409, error: "Order was cancelled" };
  }

  const verification = await verifyUsdgTransferInReceipt(env, {
    txHash,
    usdgAddress: order.usdg_address,
    expectedFrom: order.address,
    expectedTo: order.treasury,
    minAmountMicro: order.cost_micro
  });
  if (verification.pending) {
    return { ok: true, pending: true, confirmed: false, orderId: order.id };
  }
  if (verification.reverted) {
    await sql`
      update gpu_buy_orders
      set state = 'cancelled', updated_at = now()
      where id = ${order.id} and state = 'quoted'
    `;
    return { ok: false, status: 400, error: "Mainnet transaction reverted on chain" };
  }
  if (!verification.verified) {
    return {
      ok: false,
      status: 400,
      error: "Transaction does not contain a matching USDG transfer to Stackio treasury"
    };
  }

  return withTransaction(sql, async (tx) => {
    const lockedOrderRows = await tx`
      select id, address, series_id, hours_micro, locked_price_micro, pre_markup_price_micro,
             cost_micro, state, tx_hash, lot_id
      from gpu_buy_orders
      where id = ${orderId}
      for update
    `;
    const cur = lockedOrderRows[0];
    if (cur.state === "confirmed") {
      return {
        ok: true,
        confirmed: true,
        idempotent: true,
        orderId: cur.id,
        txHash: cur.tx_hash,
        lotId: cur.lot_id,
        costMicro: String(cur.cost_micro)
      };
    }

    const unused = await assertUnusedTxHash(tx, txHash);
    if (!unused) {
      return { ok: false, status: 409, error: "Transaction hash was already used for another order" };
    }

    const seriesRows = await tx`
      select id, gpu_key, symbol, expires_at, cap_micro_hours, sold_micro_hours
      from gpu_series
      where id = ${cur.series_id}
      for update
    `;
    const series = seriesRows[0];
    const hoursMicro = BigInt(cur.hours_micro);
    const reserveAdd = (hoursMicro * BigInt(cur.pre_markup_price_micro)) / MICRO_UNIT;
    const lotId = randomHex32();
    const idempRef = `onchain:${cur.id}`;

    await tx`
      update gpu_series
      set sold_micro_hours = sold_micro_hours + ${hoursMicro.toString()},
          reserve_micro = reserve_micro + ${reserveAdd.toString()}
      where id = ${series.id}
    `;

    await tx`
      insert into gpu_hour_lots (
        id, address, series_id, gpu_key, symbol,
        hours_micro, listed_micro, locked_price_micro, pre_markup_price_micro,
        expires_at, source_kind, source_ref, payment_method, tx_hash
      ) values (
        ${lotId},
        ${cur.address},
        ${series.id},
        ${series.gpu_key},
        ${series.symbol},
        ${hoursMicro.toString()},
        0,
        ${String(cur.locked_price_micro)},
        ${String(cur.pre_markup_price_micro)},
        ${series.expires_at},
        'mint',
        ${idempRef},
        'onchain_usdg',
        ${txHash}
      )
    `;

    await tx`
      update gpu_buy_orders
      set state = 'confirmed',
          tx_hash = ${txHash},
          lot_id = ${lotId},
          updated_at = now()
      where id = ${cur.id}
    `;

    return {
      ok: true,
      confirmed: true,
      idempotent: false,
      orderId: cur.id,
      txHash,
      costMicro: String(cur.cost_micro),
      lot: {
        id: lotId,
        seriesId: Number(series.id),
        gpuKey: series.gpu_key,
        symbol: series.symbol,
        hoursMicro: hoursMicro.toString(),
        lockedPriceMicro: String(cur.locked_price_micro),
        expiresAt: new Date(series.expires_at).toISOString(),
        paymentMethod: "onchain_usdg",
        txHash
      }
    };
  });
}

export async function handleGpuBuyQuote({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonOut({ error: "Charging is paused until launch mode is enabled" }, 503, request.method);
  }
  const body = await readJsonObject(request, {
    allowedKeys: ["seriesId", "hours", "clientKey"]
  });
  const seriesId = validatePositiveInt(body.seriesId, "seriesId", { min: 1, max: 1_000_000_000 });
  const hours = validatePositiveInt(body.hours, "hours", { min: 1, max: 100_000 });
  const clientKey = parseClientKey(body.clientKey);

  const result = await quoteBuyGpuHoursOnChain(sql, env, {
    address: session.address,
    seriesId,
    hours,
    clientKey
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, 200, request.method);
}

export async function handleGpuBuyConfirm({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonOut({ error: "Charging is paused until launch mode is enabled" }, 503, request.method);
  }
  const body = await readJsonObject(request, {
    allowedKeys: ["orderId", "txHash"]
  });
  const orderId = validateString(body.orderId, "orderId", {
    min: 8,
    max: 128,
    pattern: /^[a-zA-Z0-9_-]+$/
  });
  const txHash = validateTxHash(body.txHash);

  const result = await confirmBuyGpuHoursOnChain(sql, env, {
    address: session.address,
    orderId,
    txHash
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, result.pending ? 202 : 200, request.method);
}

export async function handleGpuBuyCancel({ request, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  const body = await readJsonObject(request, { allowedKeys: ["orderId"] });
  const orderId = validateString(body.orderId, "orderId", {
    min: 8,
    max: 128,
    pattern: /^[a-zA-Z0-9_-]+$/
  });

  const rows = await sql`
    update gpu_buy_orders
    set state = 'cancelled', updated_at = now()
    where id = ${orderId}
      and address = ${session.address}
      and state = 'quoted'
    returning id
  `;
  return jsonOut({ ok: rows.length > 0 }, 200, request.method);
}

export async function quoteMarketOrderOnChain(
  sql,
  env,
  { buyerAddress, listingId, requestMicroHours, maxCostMicro = null, clientKey }
) {
  const config = getGpuConfig(env);
  if (config.paused) {
    return { ok: false, status: 503, error: "Market trading is currently paused" };
  }
  if (config.marketFeeBps !== 0) {
    return {
      ok: false,
      status: 400,
      error: "Direct mainnet market settlement requires zero market fee"
    };
  }
  const { usdgAddress, chain } = requireOnchainTargets(env);

  return withTransaction(sql, async (tx) => {
    const existing = await tx`
      select id, listing_id, seller, hours_micro, price_micro, cost_micro, state, expires_at
      from gpu_market_orders
      where buyer = ${buyerAddress}
        and client_key = ${clientKey}
    `;
    if (existing.length > 0 && existing[0].state === "quoted" && new Date(existing[0].expires_at).getTime() > Date.now()) {
      const o = existing[0];
      const data = encodeFunctionData({
        abi: ERC20_TRANSFER_ABI,
        functionName: "transfer",
        args: [o.seller, BigInt(o.cost_micro)]
      });
      return {
        ok: true,
        orderId: o.id,
        listingId: Number(o.listing_id),
        hoursMicro: String(o.hours_micro),
        costMicro: String(o.cost_micro),
        sellerAddress: o.seller,
        chain,
        tx: { from: buyerAddress, to: usdgAddress, data }
      };
    }

    const listingRows = await tx`
      select id, seller, series_id, gpu_key, symbol, remaining_micro_hours, price_micro, expires_at, state
      from gpu_market_listings
      where id = ${listingId}
      for update
    `;
    if (listingRows.length === 0) {
      return { ok: false, status: 404, error: "Listing not found" };
    }
    const listing = listingRows[0];
    if (listing.state !== "open" || BigInt(listing.remaining_micro_hours) <= 0n) {
      return { ok: false, status: 409, error: "Listing is no longer open" };
    }
    if (new Date(listing.expires_at).getTime() <= Date.now()) {
      return { ok: false, status: 400, error: "Listing has expired" };
    }
    if (listing.seller.toLowerCase() === buyerAddress.toLowerCase()) {
      return { ok: false, status: 400, error: "Cannot buy your own listing; cancel it instead" };
    }

    const remaining = BigInt(listing.remaining_micro_hours);
    let buyMicro = requestMicroHours > remaining ? remaining : requestMicroHours;
    const leftAfter = remaining - buyMicro;
    if (leftAfter > 0n && leftAfter < MIN_LISTING_MICRO_HOURS) {
      buyMicro = remaining;
    }

    const priceMicro = BigInt(listing.price_micro);
    const costMicro = ceilDiv(buyMicro * priceMicro, MICRO_UNIT);
    if (costMicro <= 0n) {
      return { ok: false, status: 400, error: "Order total rounds to zero" };
    }
    if (maxCostMicro !== null && costMicro > BigInt(maxCostMicro)) {
      return { ok: false, status: 409, error: "Listing cost exceeds maximum accepted total" };
    }

    await tx`
      update gpu_market_listings
      set remaining_micro_hours = remaining_micro_hours - ${buyMicro.toString()},
          updated_at = now()
      where id = ${listing.id}
    `;

    const orderId = randomHex32();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    await tx`
      insert into gpu_market_orders (
        id, listing_id, buyer, seller, hours_micro, price_micro, cost_micro,
        usdg_address, chain_id, state, client_key, expires_at
      ) values (
        ${orderId},
        ${listing.id},
        ${buyerAddress},
        ${listing.seller},
        ${buyMicro.toString()},
        ${priceMicro.toString()},
        ${costMicro.toString()},
        ${usdgAddress},
        ${chain.chainId},
        'quoted',
        ${clientKey},
        ${expiresAt}
      )
    `;

    const data = encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: "transfer",
      args: [listing.seller, costMicro]
    });

    return {
      ok: true,
      orderId,
      listingId: Number(listing.id),
      symbol: listing.symbol,
      hoursMicro: buyMicro.toString(),
      costMicro: costMicro.toString(),
      sellerAddress: listing.seller,
      chain,
      tx: { from: buyerAddress, to: usdgAddress, data }
    };
  });
}

export async function confirmMarketOrderOnChain(sql, env, { buyerAddress, orderId, txHash }) {
  const orderRows = await sql`
    select id, listing_id, buyer, seller, hours_micro, price_micro, cost_micro,
           usdg_address, state, tx_hash, trade_id
    from gpu_market_orders
    where id = ${orderId}
  `;
  if (orderRows.length === 0 || orderRows[0].buyer.toLowerCase() !== buyerAddress.toLowerCase()) {
    return { ok: false, status: 404, error: "Market order not found" };
  }
  const order = orderRows[0];
  if (order.state === "confirmed") {
    return {
      ok: true,
      confirmed: true,
      idempotent: true,
      orderId: order.id,
      txHash: order.tx_hash,
      tradeId: order.trade_id,
      hoursMicro: String(order.hours_micro),
      costMicro: String(order.cost_micro)
    };
  }
  if (order.state === "cancelled") {
    return { ok: false, status: 409, error: "Market order was cancelled" };
  }

  const verification = await verifyUsdgTransferInReceipt(env, {
    txHash,
    usdgAddress: order.usdg_address,
    expectedFrom: order.buyer,
    expectedTo: order.seller,
    minAmountMicro: order.cost_micro
  });
  if (verification.pending) {
    return { ok: true, pending: true, confirmed: false, orderId: order.id };
  }
  if (verification.reverted) {
    await releaseMarketOrderOnChain(sql, { buyerAddress, orderId });
    return { ok: false, status: 400, error: "Mainnet transaction reverted on chain" };
  }
  if (!verification.verified) {
    return {
      ok: false,
      status: 400,
      error: "Transaction does not contain a matching USDG transfer to the seller"
    };
  }

  return withTransaction(sql, async (tx) => {
    const lockedOrders = await tx`
      select id, listing_id, buyer, seller, hours_micro, price_micro, cost_micro,
             state, tx_hash, trade_id
      from gpu_market_orders
      where id = ${orderId}
      for update
    `;
    const cur = lockedOrders[0];
    if (cur.state === "confirmed") {
      return {
        ok: true,
        confirmed: true,
        idempotent: true,
        orderId: cur.id,
        txHash: cur.tx_hash,
        tradeId: cur.trade_id,
        hoursMicro: String(cur.hours_micro),
        costMicro: String(cur.cost_micro)
      };
    }

    const unused = await assertUnusedTxHash(tx, txHash);
    if (!unused) {
      return { ok: false, status: 409, error: "Transaction hash was already used for another order" };
    }

    const listingRows = await tx`
      select id, series_id, gpu_key, symbol, remaining_micro_hours, expires_at, state
      from gpu_market_listings
      where id = ${cur.listing_id}
      for update
    `;
    const listing = listingRows[0];
    const buyMicro = BigInt(cur.hours_micro);
    const priceMicro = BigInt(cur.price_micro);

    // If order expired and hours were restored to listing, re-reserve cleanly.
    if (cur.state === "expired") {
      if (BigInt(listing.remaining_micro_hours) < buyMicro) {
        return {
          ok: false,
          status: 409,
          error: "Order expired before confirmation and remaining listing hours were bought"
        };
      }
      await tx`
        update gpu_market_listings
        set remaining_micro_hours = remaining_micro_hours - ${buyMicro.toString()},
            updated_at = now()
        where id = ${listing.id}
      `;
    }

    const resRows = await tx`
      select r.lot_id, r.hours_micro, l.pre_markup_price_micro
      from gpu_listing_reservations r
      join gpu_hour_lots l on l.id = r.lot_id
      where r.listing_id = ${listing.id}
        and r.hours_micro > 0
      order by r.lot_id asc
      for update
    `;

    let leftToConsume = buyMicro;
    let weightedPreMarkup = 0n;
    for (const r of resRows) {
      if (leftToConsume <= 0n) break;
      const avail = BigInt(r.hours_micro);
      const take = avail < leftToConsume ? avail : leftToConsume;
      await tx`
        update gpu_listing_reservations
        set hours_micro = hours_micro - ${take.toString()}
        where listing_id = ${listing.id}
          and lot_id = ${r.lot_id}
      `;
      await tx`
        update gpu_hour_lots
        set listed_micro = listed_micro - ${take.toString()}
        where id = ${r.lot_id}
      `;
      weightedPreMarkup += take * BigInt(r.pre_markup_price_micro);
      leftToConsume -= take;
    }

    const otherQuoted = await tx`
      select count(*)::int as cnt
      from gpu_market_orders
      where listing_id = ${listing.id}
        and id <> ${cur.id}
        and state = 'quoted'
    `;
    const refreshedListing = await tx`
      select remaining_micro_hours
      from gpu_market_listings
      where id = ${listing.id}
    `;
    if (
      BigInt(refreshedListing[0].remaining_micro_hours) === 0n &&
      Number(otherQuoted[0].cnt) === 0
    ) {
      await tx`
        update gpu_market_listings
        set state = 'filled', updated_at = now()
        where id = ${listing.id}
      `;
    }

    const avgSellerPreMarkup = buyMicro > 0n ? weightedPreMarkup / buyMicro : priceMicro;
    const preMarkupForBuyer =
      avgSellerPreMarkup > 0n && avgSellerPreMarkup < priceMicro ? avgSellerPreMarkup : priceMicro;

    const tradeId = randomHex32();
    const buyerLotId = randomHex32();

    await tx`
      insert into gpu_hour_lots (
        id, address, series_id, gpu_key, symbol,
        hours_micro, listed_micro, locked_price_micro, pre_markup_price_micro,
        expires_at, source_kind, source_ref, payment_method, tx_hash
      ) values (
        ${buyerLotId},
        ${cur.buyer},
        ${listing.series_id},
        ${listing.gpu_key},
        ${listing.symbol},
        ${buyMicro.toString()},
        0,
        ${priceMicro.toString()},
        ${preMarkupForBuyer.toString()},
        ${listing.expires_at},
        'market',
        ${tradeId},
        'onchain_usdg',
        ${txHash}
      )
    `;

    await tx`
      insert into gpu_market_trades (
        id, listing_id, buyer, seller, buyer_lot_id,
        hours_micro, price_micro, cost_micro, fee_micro, seller_proceeds_micro,
        client_key, payment_method, tx_hash
      ) values (
        ${tradeId},
        ${listing.id},
        ${cur.buyer},
        ${cur.seller},
        ${buyerLotId},
        ${buyMicro.toString()},
        ${priceMicro.toString()},
        ${String(cur.cost_micro)},
        0,
        ${String(cur.cost_micro)},
        ${`onchain:${cur.id}`},
        'onchain_usdg',
        ${txHash}
      )
    `;

    await tx`
      update gpu_market_orders
      set state = 'confirmed',
          tx_hash = ${txHash},
          trade_id = ${tradeId},
          updated_at = now()
      where id = ${cur.id}
    `;

    return {
      ok: true,
      confirmed: true,
      idempotent: false,
      orderId: cur.id,
      txHash,
      tradeId,
      hoursMicro: buyMicro.toString(),
      costMicro: String(cur.cost_micro)
    };
  });
}

export async function releaseMarketOrderOnChain(sql, { buyerAddress, orderId }) {
  return withTransaction(sql, async (tx) => {
    const orderRows = await tx`
      select id, listing_id, buyer, hours_micro, state
      from gpu_market_orders
      where id = ${orderId}
      for update
    `;
    if (orderRows.length === 0 || orderRows[0].buyer.toLowerCase() !== buyerAddress.toLowerCase()) {
      return { ok: false, status: 404, error: "Order not found" };
    }
    const order = orderRows[0];
    if (order.state !== "quoted") {
      return { ok: true, released: false };
    }

    await tx`
      update gpu_market_orders
      set state = 'cancelled', updated_at = now()
      where id = ${order.id}
    `;
    await tx`
      update gpu_market_listings
      set remaining_micro_hours = remaining_micro_hours + ${String(order.hours_micro)},
          state = case when state = 'filled' then 'open' else state end,
          updated_at = now()
      where id = ${order.listing_id}
    `;
    return { ok: true, released: true };
  });
}

export async function handleGpuMarketQuote({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonOut({ error: "Charging is paused until launch mode is enabled" }, 503, request.method);
  }
  const body = await readJsonObject(request, {
    allowedKeys: ["listingId", "hours", "maxCostMicro", "clientKey"]
  });
  const listingId = validatePositiveInt(body.listingId, "listingId", { min: 1, max: 1_000_000_000 });
  const requestMicroHours = parseDecimalToMicro(body.hours, "hours", {
    minMicro: MIN_LISTING_MICRO_HOURS,
    maxMicro: MAX_HOURS_VALUE
  });
  let maxCostMicro = null;
  if (body.maxCostMicro !== undefined && body.maxCostMicro !== null) {
    const str = String(body.maxCostMicro).trim();
    if (!/^\d+$/.test(str)) {
      throw new ValidationError("maxCostMicro", "maxCostMicro must be a non-negative integer string");
    }
    maxCostMicro = str;
  }
  const clientKey = parseClientKey(body.clientKey);

  const result = await quoteMarketOrderOnChain(sql, env, {
    buyerAddress: session.address,
    listingId,
    requestMicroHours,
    maxCostMicro,
    clientKey
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, 200, request.method);
}

export async function handleGpuMarketConfirm({ request, env, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonOut({ error: "Charging is paused until launch mode is enabled" }, 503, request.method);
  }
  const body = await readJsonObject(request, {
    allowedKeys: ["orderId", "txHash"]
  });
  const orderId = validateString(body.orderId, "orderId", {
    min: 8,
    max: 128,
    pattern: /^[a-zA-Z0-9_-]+$/
  });
  const txHash = validateTxHash(body.txHash);

  const result = await confirmMarketOrderOnChain(sql, env, {
    buyerAddress: session.address,
    orderId,
    txHash
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, result.pending ? 202 : 200, request.method);
}

export async function handleGpuMarketRelease({ request, sql, session }) {
  if (!session) {
    return jsonOut({ error: "Authentication required" }, 401, request.method);
  }
  const body = await readJsonObject(request, { allowedKeys: ["orderId"] });
  const orderId = validateString(body.orderId, "orderId", {
    min: 8,
    max: 128,
    pattern: /^[a-zA-Z0-9_-]+$/
  });
  const result = await releaseMarketOrderOnChain(sql, {
    buyerAddress: session.address,
    orderId
  });
  if (!result.ok) {
    return jsonOut({ error: result.error }, result.status, request.method);
  }
  return jsonOut(result, 200, request.method);
}

export async function releaseExpiredGpuOrders(sql) {
  return withTransaction(sql, async (tx) => {
    const expiredBuy = await tx`
      update gpu_buy_orders
      set state = 'expired', updated_at = now()
      where state = 'quoted'
        and expires_at <= now()
      returning id
    `;

    const expiredMarket = await tx`
      update gpu_market_orders
      set state = 'expired', updated_at = now()
      where state = 'quoted'
        and expires_at <= now()
      returning id, listing_id, hours_micro
    `;

    for (const row of expiredMarket) {
      await tx`
        update gpu_market_listings
        set remaining_micro_hours = remaining_micro_hours + ${String(row.hours_micro)},
            state = case when state = 'filled' then 'open' else state end,
            updated_at = now()
        where id = ${row.listing_id}
      `;
    }

    return expiredBuy.length + expiredMarket.length;
  });
}

function jsonOut(payload, status = 200, method = "GET", cacheControl = "no-store") {
  return new Response(method === "HEAD" ? null : JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl
    }
  });
}
