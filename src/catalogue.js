// MARKUP is 0 by default, so prices shown equal the upstream provider cost.
import { withTransaction } from "./db.js";
import {
  readLatestModelPricesMap,
  readModelPriceHistory,
  readNewestPriceAt,
  readPreviousCataloguePricesMap,
  recordCataloguePricesBatch
} from "./priceguard.js";
import { redactSecrets } from "./security.js";

const DEFAULT_UPSTREAM_URL = "https://openrouter.ai/api/v1";
const DEFAULT_REFRESH_MINUTES = 30;
const DISALLOWED_MODEL_RE =
  /\b(uncensored|abliterated|unaligned|dolphin|no[- ]?refusal|anti[- ]?refusal|jailbroken)\b/i;

export function getRefreshIntervalMinutes(env) {
  const raw = env?.CATALOGUE_REFRESH_MINUTES;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_REFRESH_MINUTES;
  }
  const parsed = Number(String(raw).trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error("CATALOGUE_REFRESH_MINUTES must be a positive integer");
  }
  return parsed;
}

export function getUpstreamBaseUrl(env) {
  const configured = env?.MODEL_API_URL?.trim();
  return (configured || DEFAULT_UPSTREAM_URL).replace(/\/+$/, "");
}

export function requireModelApiKey(env) {
  const key = env?.MODEL_API_KEY?.trim();
  if (!key) {
    throw new Error("MODEL_API_KEY is required");
  }
  return key;
}

// Parse a decimal string (including scientific notation) and scale by 10^scale
// using pure BigInt integer arithmetic so floats never touch prices.
export function parseScaledDecimal(raw, scale) {
  const str = String(raw ?? "0").trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(str)) {
    throw new Error(`Invalid decimal value: ${str}`);
  }
  const negative = str.startsWith("-");
  const unsigned = str.replace(/^[+-]/, "");
  const [mantissa, expPart] = unsigned.toLowerCase().split("e");
  const exponent = expPart ? Number(expPart) : 0;
  const [intPart = "", fracPart = ""] = mantissa.split(".");
  const digits = `${intPart}${fracPart}`.replace(/^0+/, "") || "0";
  const shift = scale - fracPart.length + exponent;

  let value;
  if (shift >= 0) {
    value = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    const num = BigInt(digits);
    value = num === 0n ? 0n : (num + divisor - 1n) / divisor;
  }
  return negative ? -value : value;
}

export function parseMarkupBps(env) {
  const raw = env?.MARKUP;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return 0n;
  }
  const bps = parseScaledDecimal(raw, 4);
  if (bps < 0n) {
    throw new Error("MARKUP cannot be negative");
  }
  return bps;
}

export function pricePerTokenToMicroPerMillion(rawPrice, markupBps = 0n) {
  const baseMicro = parseScaledDecimal(rawPrice, 12);
  if (baseMicro <= 0n) {
    return 0n;
  }
  if (markupBps === 0n) {
    return baseMicro;
  }
  return (baseMicro * (10_000n + markupBps) + 9_999n) / 10_000n;
}

export function classifyTier(inMicro, outMicro) {
  if (inMicro === 0n && outMicro === 0n) {
    return "free";
  }
  if (outMicro >= 5_000_000n || inMicro >= 2_000_000n) {
    return "large";
  }
  return "standard";
}

function summarizeBlurb(description, name) {
  const cleaned = String(description ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return `General-purpose model (${name}).`;
  }
  if (cleaned.length <= 240) {
    return cleaned;
  }
  const sentenceEnd = cleaned.indexOf(". ", 80);
  if (sentenceEnd > 0 && sentenceEnd <= 239) {
    return cleaned.slice(0, sentenceEnd + 1);
  }
  return `${cleaned.slice(0, 237)}...`;
}

export function isGeneralUseModel(raw) {
  if (!raw || typeof raw.id !== "string" || !raw.id.includes("/")) {
    return false;
  }
  const combined = `${raw.id} ${raw.name ?? ""} ${raw.description ?? ""}`;
  return !DISALLOWED_MODEL_RE.test(combined);
}

export function normalizeUpstreamModel(raw, markupBps) {
  if (!isGeneralUseModel(raw)) {
    return null;
  }
  const id = raw.id.trim();
  const slashIdx = id.indexOf("/");
  const provider = id.slice(0, slashIdx);
  const name = (raw.name || id.slice(slashIdx + 1)).trim();
  const contextTokens =
    Number.isInteger(raw.context_length) && raw.context_length > 0
      ? raw.context_length
      : null;

  let inMicro;
  let outMicro;
  try {
    inMicro = pricePerTokenToMicroPerMillion(raw.pricing?.prompt ?? "0", markupBps);
    outMicro = pricePerTokenToMicroPerMillion(raw.pricing?.completion ?? "0", markupBps);
  } catch {
    return null;
  }

  if (inMicro < 0n || outMicro < 0n) {
    return null;
  }

  return {
    id,
    provider,
    name,
    blurb: summarizeBlurb(raw.description, name),
    contextTokens,
    inMicro,
    outMicro,
    tier: classifyTier(inMicro, outMicro)
  };
}

async function recordCatalogueFailure(sql, message) {
  try {
    await sql`
      insert into catalogue_state (id, last_attempt_at, status, model_count, last_error)
      values (1, now(), 'never', 0, ${message})
      on conflict (id) do update set
        last_attempt_at = now(),
        last_error = excluded.last_error
    `;
  } catch {
    // Ignore failure recording if catalogue_state is unavailable.
  }
}

export async function getCatalogueState(sql) {
  if (!sql) {
    return {
      status: "never",
      lastSuccessAt: null,
      lastAttemptAt: null,
      modelCount: 0,
      lastError: null
    };
  }
  try {
    const [stateRows, countRows] = await Promise.all([
      sql`
        select last_attempt_at, last_success_at, status, model_count, last_error
        from catalogue_state
        where id = 1
      `,
      sql`
        select count(*)::int as active_count
        from models
        where available = true
      `
    ]);

    const activeCount = Number(countRows[0]?.active_count ?? 0);
    const state = stateRows[0] ?? null;
    const lastSuccessAt = state?.last_success_at
      ? new Date(state.last_success_at).toISOString()
      : null;
    const lastAttemptAt = state?.last_attempt_at
      ? new Date(state.last_attempt_at).toISOString()
      : null;

    let status = "never";
    if (lastSuccessAt) {
      status = activeCount > 0 ? "populated" : "empty";
    } else if (activeCount > 0) {
      status = "populated";
    }

    return {
      status,
      lastSuccessAt,
      lastAttemptAt,
      modelCount: activeCount,
      lastError: state?.last_error ?? null
    };
  } catch {
    return {
      status: "never",
      lastSuccessAt: null,
      lastAttemptAt: null,
      modelCount: 0,
      lastError: null
    };
  }
}

export async function refreshCatalogue(sql, env, { force = false } = {}) {
  const apiKey = env?.MODEL_API_KEY?.trim();
  if (!apiKey) {
    console.log(
      JSON.stringify({
        event: "catalogue_refresh",
        outcome: "skipped",
        reason: "missing_model_api_key"
      })
    );
    return {
      skipped: true,
      reason: "missing_model_api_key",
      written: 0,
      status: (await getCatalogueState(sql)).status,
      lastSuccessAt: null,
      newestPriceAt: null
    };
  }

  const intervalMinutes = getRefreshIntervalMinutes(env);
  const currentState = await getCatalogueState(sql);
  if (!force && currentState.lastSuccessAt) {
    const elapsedMs = Date.now() - Date.parse(currentState.lastSuccessAt);
    if (Number.isFinite(elapsedMs) && elapsedMs < intervalMinutes * 60_000) {
      const newestPriceAt = await readNewestPriceAt(sql);
      console.log(
        JSON.stringify({
          event: "catalogue_refresh",
          outcome: "skipped",
          reason: "within_interval",
          intervalMinutes,
          lastSuccessAt: currentState.lastSuccessAt,
          modelCount: currentState.modelCount
        })
      );
      return {
        skipped: true,
        reason: "within_interval",
        intervalMinutes,
        written: 0,
        status: currentState.status,
        lastSuccessAt: currentState.lastSuccessAt,
        newestPriceAt
      };
    }
  }

  const baseUrl = getUpstreamBaseUrl(env);
  const markupBps = parseMarkupBps(env);

  let response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json"
      }
    });
  } catch (err) {
    const message = redactSecrets(`Upstream catalogue fetch failed: ${err.message}`, env);
    await recordCatalogueFailure(sql, message);
    throw new Error(message);
  }

  if (!response.ok) {
    const message = `Upstream catalogue HTTP ${response.status}`;
    await recordCatalogueFailure(sql, message);
    throw new Error(message);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    const message = "Invalid upstream catalogue JSON";
    await recordCatalogueFailure(sql, message);
    throw new Error(message);
  }

  if (!payload || !Array.isArray(payload.data)) {
    const message = "Invalid upstream catalogue response";
    await recordCatalogueFailure(sql, message);
    throw new Error(message);
  }

  const normalized = [];
  for (const item of payload.data) {
    const model = normalizeUpstreamModel(item, markupBps);
    if (model) {
      normalized.push(model);
    }
  }

  let processed = 0;
  let lastSuccessAt = null;
  let newestPriceAt = null;

  await withTransaction(sql, async (tx) => {
    const existingById = await readPreviousCataloguePricesMap(tx);
    const activeIds = [];
    const priceChanges = [];

    for (const model of normalized) {
      activeIds.push(model.id);
      const prev = existingById.get(model.id);
      const inStr = model.inMicro.toString();
      const outStr = model.outMicro.toString();
      const isFree = model.tier === "free";

      await tx`
        insert into models (
          id, provider, name, blurb, context_tokens, in_micro, out_micro, tier, is_free, available, updated_at
        ) values (
          ${model.id},
          ${model.provider},
          ${model.name},
          ${model.blurb},
          ${model.contextTokens},
          ${inStr},
          ${outStr},
          ${model.tier},
          ${isFree},
          true,
          now()
        )
        on conflict (id) do update set
          provider = excluded.provider,
          name = excluded.name,
          blurb = excluded.blurb,
          context_tokens = excluded.context_tokens,
          in_micro = excluded.in_micro,
          out_micro = excluded.out_micro,
          tier = excluded.tier,
          is_free = excluded.is_free,
          available = true,
          updated_at = now()
      `;

      const priceChanged =
        !prev ||
        BigInt(prev.in_micro) !== model.inMicro ||
        BigInt(prev.out_micro) !== model.outMicro;

      if (priceChanged) {
        priceChanges.push({ modelId: model.id, inStr, outStr });
      }
      processed += 1;
    }

    if (priceChanges.length > 0) {
      await recordCataloguePricesBatch(tx, priceChanges);
    }

    if (activeIds.length > 0) {
      await tx`
        update models
        set available = false, updated_at = now()
        where available = true
          and not (id in (select jsonb_array_elements_text(${tx.json(activeIds)})))
      `;
    } else {
      await tx`
        update models
        set available = false, updated_at = now()
        where available = true
      `;
    }

    const nextStatus = processed > 0 ? "populated" : "empty";
    const stateRows = await tx`
      insert into catalogue_state (
        id, last_attempt_at, last_success_at, status, model_count, last_error
      ) values (
        1, now(), now(), ${nextStatus}, ${processed}, null
      )
      on conflict (id) do update set
        last_attempt_at = now(),
        last_success_at = now(),
        status = excluded.status,
        model_count = excluded.model_count,
        last_error = null
      returning last_success_at
    `;
    lastSuccessAt = stateRows[0]?.last_success_at
      ? new Date(stateRows[0].last_success_at).toISOString()
      : null;

    newestPriceAt = await readNewestPriceAt(tx);
  });

  const result = {
    skipped: false,
    reason: null,
    written: processed,
    status: processed > 0 ? "populated" : "empty",
    lastSuccessAt,
    newestPriceAt
  };
  console.log(JSON.stringify({ event: "catalogue_refresh", outcome: "updated", ...result }));
  return result;
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function serializeModel(row, price) {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    blurb: row.blurb,
    contextTokens: row.context_tokens === null ? null : Number(row.context_tokens),
    inMicro: price ? price.inMicroPerMillion : null,
    outMicro: price ? price.outMicroPerMillion : null,
    tier: row.tier,
    isFree: Boolean(row.is_free),
    available: Boolean(row.available),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

export async function listModels(sql, { tier = null, q = null } = {}) {
  const searchPattern = q ? `%${escapeLike(q)}%` : null;

  const [rows, priceMap] = await Promise.all([
    sql`
      select
        id, provider, name, blurb, context_tokens, tier, is_free, available, updated_at
      from models
      where available = true
        and (${tier}::text is null or tier = ${tier})
        and (
          ${searchPattern}::text is null
          or id ilike ${searchPattern} escape '\\'
          or name ilike ${searchPattern} escape '\\'
          or provider ilike ${searchPattern} escape '\\'
          or coalesce(blurb, '') ilike ${searchPattern} escape '\\'
        )
      order by id asc
    `,
    readLatestModelPricesMap(sql)
  ]);

  const mapped = rows.map((row) => serializeModel(row, priceMap.get(row.id) ?? null));
  mapped.sort((a, b) => {
    const ai = a.inMicro ?? Number.MAX_SAFE_INTEGER;
    const bi = b.inMicro ?? Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return mapped;
}

export async function getModelWithHistory(sql, id) {
  const [modelRows, priceHistory, priceMap] = await Promise.all([
    sql`
      select
        id, provider, name, blurb, context_tokens, tier, is_free, available, updated_at
      from models
      where id = ${id}
    `,
    readModelPriceHistory(sql, id, 100),
    readLatestModelPricesMap(sql)
  ]);
  if (modelRows.length === 0) {
    return null;
  }

  return {
    model: serializeModel(modelRows[0], priceMap.get(id) ?? null),
    priceHistory
  };
}
