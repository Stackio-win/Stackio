import { HARD_BOUNDS, ConfigBoundsError } from "./bounds.js";
import { parseMarkupBps } from "./catalogue.js";
import { ValidationError } from "./validate.js";

export const DEFAULT_PRICE_MAX_AGE_MINUTES = 90;

export class PriceGuardError extends Error {
  constructor(code, message, status = 503, extra = {}) {
    super(message);
    this.name = code;
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export class CatalogueNeverLoadedError extends PriceGuardError {
  constructor(modelId) {
    super(
      "CatalogueNeverLoaded",
      `Catalogue has never successfully refreshed; cannot price model ${modelId}`,
      503,
      { modelId }
    );
  }
}

export class MissingPriceError extends PriceGuardError {
  constructor(modelId) {
    super(
      "MissingPrice",
      `No recorded price exists in model_prices for model ${modelId}`,
      503,
      { modelId }
    );
  }
}

export class StalePriceError extends PriceGuardError {
  constructor(modelId, ageMinutes, limitMinutes) {
    super(
      "StalePrice",
      `Price for model ${modelId} is stale: last catalogue refresh was ${ageMinutes} minute(s) ago (limit: ${limitMinutes} minutes)`,
      503,
      { modelId, ageMinutes, limitMinutes }
    );
  }
}

export class InvalidPriceError extends PriceGuardError {
  constructor(modelId, detail) {
    super(
      "InvalidPrice",
      `Refused invalid price for model ${modelId}: ${detail}`,
      503,
      { modelId }
    );
  }
}

export function resolvePriceMaxAgeMinutes(env) {
  const raw = env?.PRICE_MAX_AGE_MINUTES;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_PRICE_MAX_AGE_MINUTES;
  }
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw new ConfigBoundsError(
      "PRICE_MAX_AGE_MINUTES",
      str,
      HARD_BOUNDS.PRICE_MAX_AGE_MINUTES.min,
      HARD_BOUNDS.PRICE_MAX_AGE_MINUTES.max
    );
  }
  const parsed = Number(str);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < HARD_BOUNDS.PRICE_MAX_AGE_MINUTES.min ||
    parsed > HARD_BOUNDS.PRICE_MAX_AGE_MINUTES.max
  ) {
    throw new ConfigBoundsError(
      "PRICE_MAX_AGE_MINUTES",
      str,
      HARD_BOUNDS.PRICE_MAX_AGE_MINUTES.min,
      HARD_BOUNDS.PRICE_MAX_AGE_MINUTES.max
    );
  }
  // Configurable downward only: config may tighten the 90-minute default, never widen it.
  return Math.min(DEFAULT_PRICE_MAX_AGE_MINUTES, parsed);
}

function parseStrictPositiveMicro(raw, modelId, label) {
  const str = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(str)) {
    throw new InvalidPriceError(modelId, `${label} is not an integer`);
  }
  const val = BigInt(str);
  if (val <= 0n) {
    throw new InvalidPriceError(modelId, `${label} must be > 0 for non-free models`);
  }
  return val;
}

export async function guardModelPrice(sql, env, modelId) {
  const maxAgeMinutes = resolvePriceMaxAgeMinutes(env);
  const markupBps = Number(parseMarkupBps(env));
  if (
    !Number.isInteger(markupBps) ||
    markupBps < HARD_BOUNDS.MARKUP_BPS.min ||
    markupBps > HARD_BOUNDS.MARKUP_BPS.max
  ) {
    throw new ConfigBoundsError(
      "MARKUP_BPS",
      markupBps,
      HARD_BOUNDS.MARKUP_BPS.min,
      HARD_BOUNDS.MARKUP_BPS.max
    );
  }

  const [stateRows, modelRows, priceRows] = await Promise.all([
    sql`
      select last_success_at
      from catalogue_state
      where id = 1
    `,
    sql`
      select id, tier, is_free, available, context_tokens
      from models
      where id = ${modelId}
    `,
    sql`
      select in_micro, out_micro, observed_at
      from model_prices
      where model_id = ${modelId}
      order by observed_at desc
      limit 1
    `
  ]);

  const refreshedRaw = stateRows[0]?.last_success_at ?? null;
  if (!refreshedRaw) {
    throw new CatalogueNeverLoadedError(modelId);
  }

  const model = modelRows[0];
  if (!model || !model.available) {
    throw new ValidationError("model", "Unknown or unavailable model");
  }

  if (priceRows.length === 0) {
    throw new MissingPriceError(modelId);
  }

  const refreshedMs = Date.parse(refreshedRaw);
  const ageMs = Date.now() - refreshedMs;
  if (!Number.isFinite(refreshedMs) || ageMs < 0 || ageMs > maxAgeMinutes * 60_000) {
    const ageMinutes = Number.isFinite(ageMs) ? Math.max(0, Math.floor(ageMs / 60_000)) : "unknown";
    throw new StalePriceError(modelId, ageMinutes, maxAgeMinutes);
  }

  const priceRow = priceRows[0];
  const pricedAt = new Date(priceRow.observed_at).toISOString();
  const refreshedAt = new Date(refreshedRaw).toISOString();

  if (model.is_free === true) {
    return {
      inMicroPerMillion: 0n,
      outMicroPerMillion: 0n,
      markupBps,
      isFree: true,
      tier: model.tier,
      contextTokens: model.context_tokens === null ? null : Number(model.context_tokens),
      pricedAt,
      refreshedAt,
      source: "free_flag"
    };
  }

  const inMicroPerMillion = parseStrictPositiveMicro(priceRow.in_micro, modelId, "in_micro");
  const outMicroPerMillion = parseStrictPositiveMicro(priceRow.out_micro, modelId, "out_micro");

  return {
    inMicroPerMillion,
    outMicroPerMillion,
    markupBps,
    isFree: false,
    tier: model.tier,
    contextTokens: model.context_tokens === null ? null : Number(model.context_tokens),
    pricedAt,
    refreshedAt,
    source: "model_prices"
  };
}

export async function readModelPriceHistory(sql, modelId, limit = 100) {
  const rows = await sql`
    select in_micro, out_micro, observed_at
    from model_prices
    where model_id = ${modelId}
    order by observed_at desc
    limit ${limit}
  `;
  return rows.map((row) => ({
    inMicro: Number(row.in_micro),
    outMicro: Number(row.out_micro),
    observedAt: new Date(row.observed_at).toISOString()
  }));
}

export async function readLatestModelPricesMap(sql) {
  const rows = await sql`
    select distinct on (model_id)
      model_id,
      in_micro,
      out_micro,
      observed_at
    from model_prices
    order by model_id, observed_at desc
  `;
  return new Map(
    rows.map((row) => [
      row.model_id,
      {
        inMicroPerMillion: Number(row.in_micro),
        outMicroPerMillion: Number(row.out_micro),
        pricedAt: new Date(row.observed_at).toISOString()
      }
    ])
  );
}

export async function readNewestPriceAt(sql) {
  const rows = await sql`
    select max(observed_at) as newest_price_at
    from model_prices
  `;
  const val = rows[0]?.newest_price_at;
  return val ? new Date(val).toISOString() : null;
}

export async function readPreviousCataloguePricesMap(sql) {
  const rows = await sql`
    select distinct on (model_id)
      model_id,
      in_micro,
      out_micro
    from model_prices
    order by model_id, observed_at desc
  `;
  return new Map(rows.map((row) => [row.model_id, row]));
}

export async function recordCataloguePricesBatch(tx, entries) {
  for (const entry of entries) {
    await tx`
      insert into model_prices (model_id, in_micro, out_micro)
      values (${entry.modelId}, ${entry.inStr}, ${entry.outStr})
    `;
  }
}
