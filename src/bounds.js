import { parseScaledDecimal } from "./catalogue.js";

export const HARD_BOUNDS = Object.freeze({
  MARKUP_BPS: Object.freeze({ min: 0, max: 2000 }),
  TOPUP_MIN_USD: Object.freeze({ min: 1, max: 100 }),
  TOPUP_MAX_USD: Object.freeze({ min: 1, max: 10000 }),
  FREE_CREDIT_USD: Object.freeze({ min: 0, max: 10 }),
  FREE_CREDIT_WALLETS: Object.freeze({ min: 0, max: 10000 }),
  GUEST_MESSAGES: Object.freeze({ min: 0, max: 100 }),
  GUEST_IP_DAILY: Object.freeze({ min: 0, max: 1000 }),
  EARN_MIN_TOKENS: Object.freeze({ min: 0, max: Number.MAX_SAFE_INTEGER }),
  EARN_EXPIRY_DAYS: Object.freeze({ min: 1, max: 365 }),
  PRICE_MAX_AGE_MINUTES: Object.freeze({ min: 5, max: 1440 }),
  GPU_MARKUP_BPS: Object.freeze({ min: 0, max: 2000 }),
  GPU_EXPIRY_FEE_BPS: Object.freeze({ min: 0, max: 2000 }),
  GPU_MARKET_FEE_BPS: Object.freeze({ min: 0, max: 1000 }),
  GPU_SERIES_CAP_HOURS: Object.freeze({ min: 1, max: 100000 }),
  GPU_PRICE_MAX_AGE_MINUTES: Object.freeze({ min: 10, max: 4320 })
});

export class ConfigBoundsError extends Error {
  constructor(variable, value, min, max, detail = null) {
    const message =
      detail ||
      `Config ${variable}=${JSON.stringify(value)} is outside allowed bounds [${min}, ${max}]`;
    super(message);
    this.name = "ConfigBoundsError";
    this.variable = variable;
    this.value = value;
    this.min = min;
    this.max = max;
  }
}

function parseBoundedInt(raw, name, { min, max }, { optionalDefault = undefined } = {}) {
  const isEmpty = raw === undefined || raw === null || String(raw).trim() === "";
  if (isEmpty) {
    if (optionalDefault !== undefined) {
      return optionalDefault;
    }
    throw new ConfigBoundsError(
      name,
      raw ?? "",
      min,
      max,
      `Missing required config ${name}; allowed bounds [${min}, ${max}]`
    );
  }
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw new ConfigBoundsError(
      name,
      str,
      min,
      max,
      `Invalid integer config ${name}=${JSON.stringify(str)}; allowed bounds [${min}, ${max}]`
    );
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new ConfigBoundsError(name, str, min, max);
  }
  return num;
}

function parseBoundedMarkupBps(env) {
  const { min, max } = HARD_BOUNDS.MARKUP_BPS;
  const rawBps = env?.MARKUP_BPS;
  if (rawBps !== undefined && rawBps !== null && String(rawBps).trim() !== "") {
    return parseBoundedInt(rawBps, "MARKUP_BPS", { min, max });
  }

  const rawMarkup = env?.MARKUP;
  if (rawMarkup === undefined || rawMarkup === null || String(rawMarkup).trim() === "") {
    return 0;
  }

  const str = String(rawMarkup).trim();
  let bps;
  try {
    bps = parseScaledDecimal(str, 4);
  } catch {
    throw new ConfigBoundsError(
      "MARKUP",
      str,
      min,
      max,
      `Invalid decimal config MARKUP=${JSON.stringify(str)}; allowed MARKUP_BPS bounds [${min}, ${max}]`
    );
  }

  if (bps < BigInt(min) || bps > BigInt(max)) {
    throw new ConfigBoundsError(
      "MARKUP (MARKUP_BPS)",
      `${str} (${bps.toString()} bps)`,
      min,
      max
    );
  }
  return Number(bps);
}

function parseShareBps(raw, name) {
  const isEmpty = raw === undefined || raw === null || String(raw).trim() === "";
  if (isEmpty) {
    throw new ConfigBoundsError(name, "", 0, 1, `Missing required config ${name}; allowed bounds [0, 1]`);
  }
  const str = String(raw).trim();
  let bps;
  try {
    bps = parseScaledDecimal(str, 4);
  } catch {
    throw new ConfigBoundsError(name, str, 0, 1, `Invalid decimal config ${name}=${JSON.stringify(str)}; allowed bounds [0, 1]`);
  }
  if (bps < 0n || bps > 10_000n) {
    throw new ConfigBoundsError(name, str, 0, 1);
  }
  return bps;
}

export function validateBounds(env) {
  const markupBps = parseBoundedMarkupBps(env);
  const topupMinUsd = parseBoundedInt(env?.TOPUP_MIN_USD, "TOPUP_MIN_USD", HARD_BOUNDS.TOPUP_MIN_USD);
  const topupMaxUsd = parseBoundedInt(env?.TOPUP_MAX_USD, "TOPUP_MAX_USD", HARD_BOUNDS.TOPUP_MAX_USD);

  if (topupMaxUsd <= topupMinUsd) {
    throw new ConfigBoundsError(
      "TOPUP_MAX_USD",
      topupMaxUsd,
      topupMinUsd + 1,
      HARD_BOUNDS.TOPUP_MAX_USD.max,
      `Config TOPUP_MAX_USD=${topupMaxUsd} must be greater than TOPUP_MIN_USD=${topupMinUsd} (max ${HARD_BOUNDS.TOPUP_MAX_USD.max})`
    );
  }

  const freeCreditUsd = parseBoundedInt(
    env?.FREE_CREDIT_USD,
    "FREE_CREDIT_USD",
    HARD_BOUNDS.FREE_CREDIT_USD
  );
  const freeCreditWallets = parseBoundedInt(
    env?.FREE_CREDIT_WALLETS,
    "FREE_CREDIT_WALLETS",
    HARD_BOUNDS.FREE_CREDIT_WALLETS
  );
  const guestMessages = parseBoundedInt(
    env?.GUEST_MESSAGES,
    "GUEST_MESSAGES",
    HARD_BOUNDS.GUEST_MESSAGES
  );
  const guestIpDaily = parseBoundedInt(
    env?.GUEST_IP_DAILY,
    "GUEST_IP_DAILY",
    HARD_BOUNDS.GUEST_IP_DAILY
  );
  const earnMinTokens = parseBoundedInt(
    env?.EARN_MIN_TOKENS,
    "EARN_MIN_TOKENS",
    HARD_BOUNDS.EARN_MIN_TOKENS
  );
  const earnExpiryDays = parseBoundedInt(
    env?.EARN_EXPIRY_DAYS,
    "EARN_EXPIRY_DAYS",
    HARD_BOUNDS.EARN_EXPIRY_DAYS
  );
  const priceMaxAgeMinutes = parseBoundedInt(
    env?.PRICE_MAX_AGE_MINUTES,
    "PRICE_MAX_AGE_MINUTES",
    HARD_BOUNDS.PRICE_MAX_AGE_MINUTES,
    { optionalDefault: 90 }
  );

  const revenueShareBps = parseShareBps(env?.EARN_REVENUE_SHARE, "EARN_REVENUE_SHARE");
  const feeShareBps = parseShareBps(env?.EARN_FEE_SHARE, "EARN_FEE_SHARE");
  if (revenueShareBps + feeShareBps > 10_000n) {
    throw new ConfigBoundsError(
      "EARN_REVENUE_SHARE + EARN_FEE_SHARE",
      `${env?.EARN_REVENUE_SHARE} + ${env?.EARN_FEE_SHARE}`,
      0,
      1,
      `Config EARN_REVENUE_SHARE (${env?.EARN_REVENUE_SHARE}) + EARN_FEE_SHARE (${env?.EARN_FEE_SHARE}) exceeds maximum 1.0 (bounds [0, 1.0])`
    );
  }

  const gpuMarkupBps = parseBoundedInt(
    env?.GPU_MARKUP_BPS,
    "GPU_MARKUP_BPS",
    HARD_BOUNDS.GPU_MARKUP_BPS,
    { optionalDefault: 500 }
  );
  const gpuExpiryFeeBps = parseBoundedInt(
    env?.GPU_EXPIRY_FEE_BPS,
    "GPU_EXPIRY_FEE_BPS",
    HARD_BOUNDS.GPU_EXPIRY_FEE_BPS,
    { optionalDefault: 500 }
  );
  const gpuMarketFeeBps = parseBoundedInt(
    env?.GPU_MARKET_FEE_BPS,
    "GPU_MARKET_FEE_BPS",
    HARD_BOUNDS.GPU_MARKET_FEE_BPS,
    { optionalDefault: 0 }
  );
  const gpuSeriesCapHours = parseBoundedInt(
    env?.GPU_SERIES_CAP_HOURS,
    "GPU_SERIES_CAP_HOURS",
    HARD_BOUNDS.GPU_SERIES_CAP_HOURS,
    { optionalDefault: 500 }
  );
  const gpuPriceMaxAgeMinutes = parseBoundedInt(
    env?.GPU_PRICE_MAX_AGE_MINUTES,
    "GPU_PRICE_MAX_AGE_MINUTES",
    HARD_BOUNDS.GPU_PRICE_MAX_AGE_MINUTES,
    { optionalDefault: 720 }
  );

  return {
    markupBps,
    topupMinUsd,
    topupMaxUsd,
    freeCreditUsd,
    freeCreditWallets,
    guestMessages,
    guestIpDaily,
    earnMinTokens,
    earnExpiryDays,
    priceMaxAgeMinutes,
    revenueShareBps,
    feeShareBps,
    gpuMarkupBps,
    gpuExpiryFeeBps,
    gpuMarketFeeBps,
    gpuSeriesCapHours,
    gpuPriceMaxAgeMinutes
  };
}
