import {
  clearSessionCookie,
  issueNonce,
  resolveSession,
  revokeSession,
  setSessionCookie,
  verifyAndCreateSession
} from "./auth.js";
import { ConfigBoundsError, validateBounds } from "./bounds.js";
import {
  getCatalogueState,
  getModelWithHistory,
  listModels,
  parseMarkupBps
} from "./catalogue.js";
import { PriceGuardError } from "./priceguard.js";
import { getPublicChainInfo, readRpc } from "./chain.js";
import { handleChat } from "./chat.js";
import { handleCheckOfficial } from "./check.js";
import { checkDatabase, withDb } from "./db.js";
import {
  handleEarnClaim,
  handleGetEarn,
  handleGetEarnLeaderboard,
  readErc20Uint
} from "./earn.js";
import {
  handleGpuBuy,
  handleGpuBuyCancel,
  handleGpuBuyConfirm,
  handleGpuBuyQuote,
  handleGpuHours,
  handleGpuMarket,
  handleGpuMarketBuy,
  handleGpuMarketCancel,
  handleGpuMarketConfirm,
  handleGpuMarketList,
  handleGpuMarketQuote,
  handleGpuMarketRelease,
  handleGpuPrices,
  handleGpuSwapExpired,
  handleGpuWalletBalance
} from "./gpu.js";
import { getGuestLimits, getGuestState, readGuestId } from "./guests.js";
import { html, raw } from "./html.js";
import { handleCreateKey, handleLedger, handleListKeys, handleRevokeKey } from "./keys.js";
import {
  applySecurityHeaders,
  check as checkRateLimit,
  clearCsrfCookie,
  getCookieValue,
  hashIp,
  issueCsrfToken,
  redactSecrets,
  setCsrfCookie,
  verifyCsrf
} from "./security.js";
import {
  runAllSweeps,
  runCatalogueRefreshCron,
  runGpuPriceRefreshCron,
  runLedgerConsistencyQuery
} from "./sweep.js";
import { handleGetTopup, handleTopupQuote, handleTopupSubmit } from "./topup.js";
import { handleV1ChatCompletions, handleV1Models, withV1Cors } from "./v1.js";
import {
  isChargingEnabled,
  readJsonObject,
  requireConfigInt,
  validateAddress,
  validateSignature,
  validateString,
  ValidationError
} from "./validate.js";

const SWEEP_KINDS = ["holds", "models", "gpu_prices", "lots", "check", "topups", "holders", "snapshot"];
const PRIVATE_PAGE_PREFIXES = ["/account", "/keys", "/topup"];
const VALID_TIERS = new Set(["free", "standard", "large"]);

function parseHostHeader(hostHeader) {
  if (!hostHeader) {
    return null;
  }
  const trimmed = hostHeader.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    return close > 1 ? trimmed.slice(0, close + 1) : null;
  }
  return trimmed.split(":")[0];
}

function resolveHost(request, env) {
  const rawHost = parseHostHeader(request.headers.get("host")) || new URL(request.url).hostname;
  const normalized = rawHost.toLowerCase();
  const rootHost = env?.ROOT_HOST?.toLowerCase();
  const apiHost = env?.API_HOST?.toLowerCase();
  const docsHost = env?.DOCS_HOST?.toLowerCase();

  if (apiHost && normalized === apiHost) {
    return { hostname: normalized, role: "api" };
  }
  if (docsHost && normalized === docsHost) {
    return { hostname: normalized, role: "docs" };
  }
  if (rootHost && (normalized === rootHost || normalized === `www.${rootHost}`)) {
    return { hostname: normalized, role: "root" };
  }
  if (normalized === "localhost" || normalized === "127.0.0.1") {
    return { hostname: normalized, role: "root" };
  }
  return { hostname: normalized, role: "unknown" };
}

function renderShellPage({ title, code, heading, detail }) {
  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0b0d10;
      color: #e6ebf2;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      padding: 24px;
    }
    main {
      width: 100%;
      max-width: 520px;
      border: 1px solid #1e242d;
      border-radius: 12px;
      background: #11151b;
      padding: 28px;
    }
    .code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      color: #8b97a8;
      margin-bottom: 8px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 22px;
      font-weight: 600;
    }
    p {
      margin: 0;
      font-size: 14px;
      line-height: 1.5;
      color: #aab5c4;
    }
  </style>
</head>
<body>
  <main>
    <div class="code">${code}</div>
    <h1>${heading}</h1>
    <p>${detail}</p>
  </main>
</body>
</html>`;
}

function htmlResponse(body, status, method, extraHeaders = null) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  });
  if (extraHeaders) {
    for (const [k, v] of extraHeaders.entries()) {
      headers.append(k, v);
    }
  }
  return new Response(method === "HEAD" ? null : body, { status, headers });
}

function jsonResponse(payload, status, method, extraHeaders = null, cacheControl = "no-store") {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": cacheControl
  });
  if (extraHeaders) {
    for (const [k, v] of extraHeaders.entries()) {
      headers.append(k, v);
    }
  }
  return new Response(method === "HEAD" ? null : JSON.stringify(payload), { status, headers });
}

function normalizeSegments(pathname) {
  if (pathname === "/") {
    return [];
  }
  const trimmed = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return trimmed.split("/").filter(Boolean);
}

function parseParam(rawValue, type) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawValue);
  } catch {
    throw new ValidationError("param", "Malformed URL parameter");
  }

  if (type === "int") {
    if (!/^\d+$/.test(decoded)) {
      throw new ValidationError("param", "Expected an integer parameter");
    }
    const num = Number(decoded);
    if (!Number.isSafeInteger(num)) {
      throw new ValidationError("param", "Integer parameter out of range");
    }
    return num;
  }

  if (type === "address") {
    return validateAddress(decoded, "address");
  }

  return decoded;
}

function matchRoute(routeTable, method, pathname) {
  const pathSegments = normalizeSegments(pathname);
  const effectiveMethod = method === "HEAD" ? "GET" : method;

  for (const route of routeTable) {
    if (route.method !== method && !(route.method === "GET" && effectiveMethod === "GET")) {
      continue;
    }
    const patternSegments = normalizeSegments(route.pattern);
    if (patternSegments.length !== pathSegments.length) {
      continue;
    }

    const params = {};
    let matched = true;
    for (let i = 0; i < patternSegments.length; i += 1) {
      const expected = patternSegments[i];
      const actual = pathSegments[i];
      if (expected.startsWith(":")) {
        const name = expected.slice(1);
        const paramType = route.paramTypes?.[name] || "string";
        params[name] = parseParam(actual, paramType);
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }

    if (matched) {
      return { route, params };
    }
  }

  return null;
}

async function enforceRateLimit(sql, { ipHash, session, guestId, pathname, method }) {
  const checks = [];
  if (pathname === "/api/nonce") {
    checks.push({ key: `ip:${ipHash}:nonce`, limit: 10, window: 60 });
  } else if (pathname === "/api/auth") {
    checks.push({ key: `ip:${ipHash}:auth`, limit: 10, window: 60 });
  } else if (pathname === "/api/topup/quote") {
    if (session) {
      checks.push({ key: `sess:${session.id}:topup_quote`, limit: 10, window: 60 });
    }
    checks.push({ key: `ip:${ipHash}:topup_quote`, limit: 10, window: 60 });
  } else if (pathname === "/api/earn/claim") {
    if (session) {
      checks.push({ key: `sess:${session.id}:earn_claim`, limit: 10, window: 60 });
    }
    checks.push({ key: `ip:${ipHash}:earn_claim`, limit: 10, window: 60 });
  } else if (
    pathname === "/api/gpu/buy" ||
    pathname === "/api/gpu/buy/quote" ||
    pathname === "/api/gpu/buy/cancel" ||
    pathname === "/api/gpu/market/list" ||
    pathname === "/api/gpu/market/buy" ||
    pathname === "/api/gpu/market/quote" ||
    pathname === "/api/gpu/market/cancel" ||
    pathname === "/api/gpu/market/release" ||
    pathname === "/api/gpu/swap-expired"
  ) {
    if (session) {
      checks.push({ key: `sess:${session.id}:gpu_write`, limit: 20, window: 60 });
    }
    checks.push({ key: `ip:${ipHash}:gpu_write`, limit: 20, window: 60 });
  } else if (pathname === "/api/chat" || pathname === "/v1/chat/completions") {
    if (session) {
      checks.push({ key: `sess:${session.id}:chat`, limit: 30, window: 60 });
    } else if (guestId) {
      checks.push({ key: `guest:${guestId}:chat`, limit: 30, window: 60 });
    }
    checks.push({ key: `ip:${ipHash}:chat`, limit: 30, window: 60 });
  } else if (method === "GET" || method === "HEAD") {
    checks.push({ key: `ip:${ipHash}:read`, limit: 120, window: 60 });
    if (session) {
      checks.push({ key: `sess:${session.id}:read`, limit: 120, window: 60 });
    }
  } else {
    checks.push({ key: `ip:${ipHash}:write`, limit: 60, window: 60 });
    if (session) {
      checks.push({ key: `sess:${session.id}:write`, limit: 60, window: 60 });
    }
  }

  for (const item of checks) {
    const result = await checkRateLimit(sql, item.key, item.limit, item.window);
    if (!result.allowed) {
      const headers = new Headers({ "Retry-After": String(result.retryAfter) });
      return jsonResponse(
        { error: "Too many requests", retryAfter: result.retryAfter },
        429,
        method,
        headers
      );
    }
  }

  return null;
}

async function handleNonce({ request, env, sql }) {
  const body = await readJsonObject(request, { allowedKeys: ["address"] });
  const address = validateAddress(body.address, "address");
  const result = await issueNonce(sql, request, env, address);
  return jsonResponse(result, 200, request.method);
}

async function handleAuth({ request, env, sql }) {
  const body = await readJsonObject(request, { allowedKeys: ["address", "signature"] });
  const address = validateAddress(body.address, "address");
  const signature = validateSignature(body.signature, "signature");
  const ipHash = await hashIp(request, env);

  const authResult = await verifyAndCreateSession(sql, request, env, {
    address,
    signature,
    ipHash
  });

  if (!authResult.ok) {
    return jsonResponse({ error: authResult.error }, authResult.status, request.method);
  }

  const headers = new Headers();
  setSessionCookie(headers, authResult.sessionId);
  const csrfToken = await issueCsrfToken(env, authResult.sessionId);
  setCsrfCookie(headers, csrfToken);

  return jsonResponse(
    { ok: true, address: authResult.address, csrfToken },
    200,
    request.method,
    headers
  );
}

async function handleLogout({ request, sql, session }) {
  await revokeSession(sql, session);
  const headers = new Headers();
  clearSessionCookie(headers);
  clearCsrfCookie(headers);
  return jsonResponse({ ok: true }, 200, request.method, headers);
}

async function handleAccount({ request, env, sql, session }) {
  const headers = new Headers();
  if (!getCookieValue(request, "stackio_csrf")) {
    const csrfToken = await issueCsrfToken(env, session?.id ?? "");
    setCsrfCookie(headers, csrfToken);
  }

  const chain = getPublicChainInfo(env);

  if (session) {
    let balanceMicro = "unavailable";
    let availableMicro = "unavailable";
    let spentMicro = "unavailable";

    try {
      const accountRows = await sql`
        select credit_micro, spent_micro
        from accounts
        where address = ${session.address}
      `;
      const holdRows = await sql`
        select coalesce(sum(amount_micro), 0)::bigint as held_micro
        from holds
        where address = ${session.address}
          and state = 'open'
      `;
      if (accountRows.length > 0) {
        const credit = Number(accountRows[0].credit_micro);
        const spent = Number(accountRows[0].spent_micro);
        const held = Number(holdRows[0]?.held_micro ?? 0);
        balanceMicro = credit;
        spentMicro = spent;
        availableMicro = credit - held;
      }
    } catch {
      balanceMicro = "unavailable";
      availableMicro = "unavailable";
      spentMicro = "unavailable";
    }

    return jsonResponse(
      {
        authenticated: true,
        address: session.address,
        balanceMicro,
        availableMicro,
        spentMicro,
        session: {
          authenticated: true,
          expiresAt: session.expiresAt
        },
        guest: null,
        chain
      },
      200,
      request.method,
      headers
    );
  }

  const guestId = readGuestId(request);
  const limits = getGuestLimits(env);
  let guest;
  try {
    const ipHash = await hashIp(request, env);
    guest = await getGuestState(sql, { guestId, ipHash, limits });
  } catch {
    guest = {
      idPresent: Boolean(guestId),
      messagesUsed: "unavailable",
      messagesLimit: limits.guestMessages,
      dailyIpUsed: "unavailable",
      dailyIpLimit: limits.guestIpDaily,
      remaining: "unavailable"
    };
  }

  return jsonResponse(
    {
      authenticated: false,
      address: null,
      balanceMicro: null,
      availableMicro: null,
      spentMicro: null,
      session: { authenticated: false },
      guest,
      chain
    },
    200,
    request.method,
    headers
  );
}

async function handleListModels({ request, env, sql }) {
  const url = new URL(request.url);
  const rawTier = url.searchParams.get("tier");
  const rawQuery = url.searchParams.get("q");

  let tier = null;
  if (rawTier !== null && rawTier !== "") {
    if (!VALID_TIERS.has(rawTier)) {
      throw new ValidationError("tier", "tier must be free, standard, or large");
    }
    tier = rawTier;
  }

  let q = null;
  if (rawQuery !== null && rawQuery.trim() !== "") {
    q = validateString(rawQuery.trim(), "q", { min: 1, max: 80 });
  }

  const [models, catalogue] = await Promise.all([
    listModels(sql, { tier, q }),
    getCatalogueState(sql)
  ]);
  const markupBps = Number(parseMarkupBps(env));
  return jsonResponse(
    { models, markupBps, catalogue },
    200,
    request.method,
    null,
    "public, max-age=30"
  );
}

async function handleGetModel({ request, params, sql }) {
  const rawId = params.provider ? `${params.provider}/${params.name}` : params.id;
  const id = validateString(rawId, "id", { min: 1, max: 160 });
  const result = await getModelWithHistory(sql, id);
  if (!result) {
    return jsonResponse({ error: "Model not found" }, 404, request.method);
  }
  return jsonResponse(result, 200, request.method);
}

function formatMarkupPercent(markupBps) {
  const whole = markupBps / 100n;
  const frac = markupBps % 100n;
  if (frac === 0n) {
    return whole.toString();
  }
  return `${whole}.${frac.toString().padStart(2, "0").replace(/0+$/, "")}`;
}

function handlePricingPage({ request, env }) {
  const markupBps = parseMarkupBps(env);
  const sentence =
    markupBps === 0n
      ? "Stackio markup is 0%, so the price shown is the upstream cost."
      : `Prices shown include a ${formatMarkupPercent(markupBps)}% Stackio markup over the upstream cost.`;

  const page = renderShellPage({
    title: "Pricing - Stackio",
    code: "PRICING",
    heading: "Transparent Model Pricing",
    detail: sentence
  });
  return htmlResponse(page, 200, request.method);
}

async function readChainStatus(env) {
  const info = getPublicChainInfo(env);
  try {
    const block = await readRpc(env, "eth_getBlockByNumber", ["latest", false]);
    if (!block || typeof block !== "object" || !block.number || !block.timestamp) {
      return { ...info, headBlock: "unavailable", headAgeSeconds: "unavailable" };
    }
    const headBlock = Number(BigInt(block.number));
    const blockTimestamp = Number(BigInt(block.timestamp));
    const headAgeSeconds = Math.max(0, Math.floor(Date.now() / 1000) - blockTimestamp);
    return { ...info, headBlock, headAgeSeconds };
  } catch {
    return { ...info, headBlock: "unavailable", headAgeSeconds: "unavailable" };
  }
}

async function handleStatus({ request, env, sql }) {
  const chainPromise = readChainStatus(env);
  const freeWalletLimit = requireConfigInt(env?.FREE_CREDIT_WALLETS, "FREE_CREDIT_WALLETS", {
    min: 0
  });

  if (!sql) {
    const chain = await chainPromise;
    return jsonResponse(
      {
        database: { reachable: false },
        chain,
        sweeps: "unavailable",
        launchMode: "unavailable",
        ledgerCheck: "unavailable",
        operator: "unavailable"
      },
      200,
      request.method
    );
  }

  let sweeps = {};
  let launchMode = "unavailable";
  let ledgerCheck = "unavailable";
  let operator = "unavailable";

  try {
    const sweepRows = await sql`
      select distinct on (kind)
        kind,
        started_at,
        finished_at,
        processed,
        error
      from sweeps
      order by kind, started_at desc
    `;
    const byKind = new Map(sweepRows.map((row) => [row.kind, row]));
    for (const kind of SWEEP_KINDS) {
      const row = byKind.get(kind);
      sweeps[kind] = row
        ? {
            startedAt: new Date(row.started_at).toISOString(),
            finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
            processed: Number(row.processed),
            error: row.error ?? null
          }
        : null;
    }

    const mismatches = await runLedgerConsistencyQuery(sql);
    ledgerCheck = {
      healthy: mismatches.length === 0,
      mismatches: mismatches.length,
      lastSweepAt: sweeps.check?.finishedAt ?? null
    };

    const opRows = await sql`
      select value
      from earn_state
      where key = 'operator_gas_low'
    `;
    if (opRows.length > 0) {
      operator = { gasLow: opRows[0].value === "true" };
    } else {
      operator = { gasLow: false };
    }

    const countRows = await sql`select count(*)::int as total from accounts`;
    const walletsRegistered = Number(countRows[0].total);
    const chargingEnabled = isChargingEnabled(env);
    launchMode = {
      mode: !chargingEnabled
        ? "locked"
        : walletsRegistered < freeWalletLimit
          ? "free_starter"
          : "standard",
      chargingEnabled,
      freeWalletsLimit: freeWalletLimit,
      walletsRegistered
    };
  } catch {
    sweeps = "unavailable";
    launchMode = "unavailable";
    ledgerCheck = "unavailable";
    operator = "unavailable";
  }

  const chain = await chainPromise;
  return jsonResponse(
    {
      database: { reachable: true },
      chain,
      sweeps,
      launchMode,
      ledgerCheck,
      operator
    },
    200,
    request.method
  );
}

function formatTokenUnits(rawBalance, decimals) {
  const scale = 10n ** BigInt(decimals);
  const whole = BigInt(rawBalance) / scale;
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatRatioPercent(rawRatio) {
  const bps = Number(rawRatio) * 100;
  return Number.isFinite(bps) ? `${bps}%` : "unavailable";
}

async function handleTokenPage({ request, env, sql }) {
  const symbol = env?.TOKEN_SYMBOL?.trim() || "STACKIO";
  const rawTokenAddr = env?.TOKEN_ADDRESS?.trim() || "";
  const rawExcludeAddr = env?.TOKEN_EXCLUDE?.trim() || "";
  const validTokenAddr = /^0x[0-9a-fA-F]{40}$/.test(rawTokenAddr)
    ? rawTokenAddr.toLowerCase()
    : null;
  const validExcludeAddr = /^0x[0-9a-fA-F]{40}$/.test(rawExcludeAddr)
    ? rawExcludeAddr.toLowerCase()
    : null;

  let totalSupplyText = "unavailable";
  let poolBalanceText = "unavailable";

  if (validTokenAddr) {
    try {
      const [decimals, supply] = await Promise.all([
        readErc20Uint(env, validTokenAddr, "decimals"),
        readErc20Uint(env, validTokenAddr, "totalSupply")
      ]);
      totalSupplyText = `${formatTokenUnits(supply, Number(decimals))} ${symbol}`;
      if (validExcludeAddr) {
        const poolBal = await readErc20Uint(env, validTokenAddr, "balanceOf", [validExcludeAddr]);
        poolBalanceText = `${formatTokenUnits(poolBal, Number(decimals))} ${symbol}`;
      }
    } catch {
      totalSupplyText = "unavailable";
      poolBalanceText = "unavailable";
    }
  }

  let stateMap = new Map();
  let eligibleHoldersText = "unavailable";
  const minTokens = Number(env?.EARN_MIN_TOKENS ?? 1000);
  try {
    const stateRows = await sql`
      select key, value
      from earn_state
      where key in ('launch_venue', 'token_allocation', 'liquidity_locked', 'trading_fee')
    `;
    stateMap = new Map(stateRows.map((r) => [r.key, r.value]));
    const countRows = await sql`
      select count(*)::int as total
      from earn_holders
      where coalesce(is_contract, false) = false
        and address <> ${validExcludeAddr || "0x0000000000000000000000000000000000000000"}
        and units >= ${Number.isInteger(minTokens) ? minTokens : 1000}
    `;
    eligibleHoldersText = String(countRows[0].total);
  } catch {
    eligibleHoldersText = "unavailable";
  }

  const launchVenue = env?.TOKEN_LAUNCH_VENUE?.trim() || stateMap.get("launch_venue") || "unavailable";
  const allocation = env?.TOKEN_ALLOCATION?.trim() || stateMap.get("token_allocation") || "unavailable";
  const liquidityLocked =
    env?.TOKEN_LP_LOCKED?.trim() || stateMap.get("liquidity_locked") || "unavailable";
  const tradingFee = env?.TOKEN_TRADING_FEE?.trim() || stateMap.get("trading_fee") || "unavailable";

  const revSharePct = formatRatioPercent(env?.EARN_REVENUE_SHARE ?? "0.5");
  const feeSharePct = formatRatioPercent(env?.EARN_FEE_SHARE ?? "0.1");
  const expiryDays = env?.EARN_EXPIRY_DAYS?.trim() || "unavailable";
  const minTokensText = env?.EARN_MIN_TOKENS?.trim() || "unavailable";

  const contractSection = validTokenAddr
    ? raw(html`<span id="token-address" class="mono">${validTokenAddr}</span>
        <button type="button" id="copy-token-btn">Copy</button>
        <a href="${`https://robinhoodchain.blockscout.com/token/${validTokenAddr}`}" target="_blank" rel="noopener noreferrer">View on Explorer</a>`)
    : raw("unavailable");

  const page = html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${symbol} Token - Stackio</title>
  <link rel="stylesheet" href="/css/app.css">
</head>
<body>
  <div class="wrap">
    <header>
      <a class="brand" href="/">STACKIO</a>
      <nav class="nav">
        <a href="/pricing">Pricing</a>
        <a href="/earn">Earn</a>
        <a href="/token">Token</a>
      </nav>
    </header>

    <section class="card">
      <h1>$${symbol}</h1>
      <p class="muted">Contract: ${contractSection}</p>
      <p class="muted">Total supply (on chain): <strong>${totalSupplyText}</strong></p>
      <p class="muted">Excluded pool balance (on chain): <strong>${poolBalanceText}</strong></p>
      <p class="muted">Wallets meeting minimum (${minTokensText} ${symbol}): <strong>${eligibleHoldersText}</strong></p>
      <p class="muted">Launch venue: <strong>${launchVenue}</strong></p>
      <p class="muted">Allocation: <strong>${allocation}</strong></p>
      <p class="muted">Liquidity locked: <strong>${liquidityLocked}</strong></p>
      <p class="muted">Trading fee: <strong>${tradingFee}</strong></p>
    </section>

    <section class="card">
      <h2>Hold-to-Earn Rules</h2>
      <ul>
        <li>No staking, no lockup, and no deposit contract: tokens remain in your wallet.</li>
        <li>Each UTC day at 00:00 UTC, the credit pool is filled from ${revSharePct} of Stackio platform revenue for the day, ${feeSharePct} of creator trading fees earned by Stackio, and any unclaimed shares rolled over from the day before.</li>
        <li>A wallet's counted balance is the lower of its last two daily snapshot balances.</li>
        <li>Tokens held in smart contracts or in the excluded liquidity pool do not count.</li>
        <li>A wallet needs at least ${minTokensText} ${symbol} to qualify for a share.</li>
        <li>Shares are claimed with one click as Stackio compute credit, never money or tokens, and are never sent on chain.</li>
        <li>Claimed credit expires after ${expiryDays} days and is spent before purchased credit.</li>
        <li>Unclaimed shares roll into the next day's pool.</li>
      </ul>
      <p class="muted">
        ${symbol} is not an investment, gives no claim on income, and can lose all its value.
      </p>
    </section>
  </div>
  <script type="module" src="/js/token.js"></script>
</body>
</html>`;

  return htmlResponse(page, 200, request.method);
}

const PAGE_ASSET_MAP = new Map([
  ["/", "/"],
  ["/chat", "/chat"],
  ["/models", "/models"],
  ["/model", "/model"],
  ["/buy", "/buy"],
  ["/market", "/market"],
  ["/hours", "/hours"],
  ["/account", "/account"],
  ["/topup", "/topup"],
  ["/earn", "/earn"],
  ["/keys", "/keys"],
  ["/token", "/token"],
  ["/check", "/check"],
  ["/docs", "/docs"],
  ["/terms", "/terms"],
  ["/privacy", "/privacy"],
  ["/disclosures", "/disclosures"],
  ["/security", "/security"]
]);

const STATIC_PREFIXES = ["/css/", "/js/", "/fonts/", "/brand/"];
const STATIC_FILES = new Set(["/favicon.ico", "/apple-touch-icon.png", "/site.webmanifest"]);

function isStaticAssetPath(pathname) {
  return (
    STATIC_FILES.has(pathname) ||
    STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

async function handleTokenData({ request, env, sql }) {
  const symbol = env?.TOKEN_SYMBOL?.trim() || "STACKIO";
  const rawTokenAddr = env?.TOKEN_ADDRESS?.trim() || "";
  const rawExcludeAddr = env?.TOKEN_EXCLUDE?.trim() || "";
  const validTokenAddr = /^0x[0-9a-fA-F]{40}$/.test(rawTokenAddr)
    ? rawTokenAddr.toLowerCase()
    : null;
  const validExcludeAddr = /^0x[0-9a-fA-F]{40}$/.test(rawExcludeAddr)
    ? rawExcludeAddr.toLowerCase()
    : null;

  let totalSupplyText = "unavailable";
  let poolBalanceText = "unavailable";

  if (validTokenAddr) {
    try {
      const [decimals, supply] = await Promise.all([
        readErc20Uint(env, validTokenAddr, "decimals"),
        readErc20Uint(env, validTokenAddr, "totalSupply")
      ]);
      totalSupplyText = `${formatTokenUnits(supply, Number(decimals))} ${symbol}`;
      if (validExcludeAddr) {
        const poolBal = await readErc20Uint(env, validTokenAddr, "balanceOf", [validExcludeAddr]);
        poolBalanceText = `${formatTokenUnits(poolBal, Number(decimals))} ${symbol}`;
      }
    } catch {
      totalSupplyText = "unavailable";
      poolBalanceText = "unavailable";
    }
  }

  let stateMap = new Map();
  let eligibleHoldersText = "unavailable";
  const minTokens = Number(env?.EARN_MIN_TOKENS ?? 1000);
  if (sql) {
    try {
      const stateRows = await sql`
        select key, value
        from earn_state
        where key in ('launch_venue', 'token_allocation', 'liquidity_locked', 'trading_fee')
      `;
      stateMap = new Map(stateRows.map((r) => [r.key, r.value]));
      const countRows = await sql`
        select count(*)::int as total
        from earn_holders
        where coalesce(is_contract, false) = false
          and address <> ${validExcludeAddr || "0x0000000000000000000000000000000000000000"}
          and units >= ${Number.isInteger(minTokens) ? minTokens : 1000}
      `;
      eligibleHoldersText = String(countRows[0].total);
    } catch {
      eligibleHoldersText = "unavailable";
    }
  }

  return jsonResponse(
    {
      symbol,
      contractAddress: validTokenAddr || "unavailable",
      explorerUrl: validTokenAddr
        ? `https://robinhoodchain.blockscout.com/token/${validTokenAddr}`
        : null,
      totalSupply: totalSupplyText,
      poolBalance: poolBalanceText,
      eligibleHolders: eligibleHoldersText,
      launchVenue: env?.TOKEN_LAUNCH_VENUE?.trim() || stateMap.get("launch_venue") || "unavailable",
      allocation: env?.TOKEN_ALLOCATION?.trim() || stateMap.get("token_allocation") || "unavailable",
      liquidityLocked:
        env?.TOKEN_LP_LOCKED?.trim() || stateMap.get("liquidity_locked") || "unavailable",
      tradingFee: env?.TOKEN_TRADING_FEE?.trim() || stateMap.get("trading_fee") || "unavailable",
      rules: {
        minTokens: env?.EARN_MIN_TOKENS?.trim() || "unavailable",
        revenueShare: formatRatioPercent(env?.EARN_REVENUE_SHARE ?? "0.5"),
        feeShare: formatRatioPercent(env?.EARN_FEE_SHARE ?? "0.1"),
        expiryDays: env?.EARN_EXPIRY_DAYS?.trim() || "unavailable"
      }
    },
    200,
    request.method
  );
}

const ROOT_ROUTES = [
  { method: "POST", pattern: "/api/nonce", handler: handleNonce },
  { method: "POST", pattern: "/api/auth", handler: handleAuth },
  { method: "POST", pattern: "/api/logout", handler: handleLogout },
  { method: "GET", pattern: "/api/account", handler: handleAccount },
  { method: "GET", pattern: "/api/ledger", handler: handleLedger },
  { method: "GET", pattern: "/api/keys", handler: handleListKeys },
  { method: "POST", pattern: "/api/keys", handler: handleCreateKey },
  { method: "DELETE", pattern: "/api/keys/:id", handler: handleRevokeKey },
  { method: "GET", pattern: "/api/status", handler: handleStatus },
  { method: "GET", pattern: "/api/token", handler: handleTokenData },
  { method: "GET", pattern: "/api/models", handler: handleListModels },
  { method: "GET", pattern: "/api/models/:id", handler: handleGetModel },
  { method: "GET", pattern: "/api/models/:provider/:name", handler: handleGetModel },
  { method: "POST", pattern: "/api/chat", handler: handleChat },
  { method: "POST", pattern: "/api/topup/quote", handler: handleTopupQuote },
  { method: "POST", pattern: "/api/topup", handler: handleTopupSubmit },
  { method: "GET", pattern: "/api/topup/:id", handler: handleGetTopup },
  { method: "GET", pattern: "/api/earn", handler: handleGetEarn },
  { method: "GET", pattern: "/api/earn/leaderboard", handler: handleGetEarnLeaderboard },
  { method: "POST", pattern: "/api/earn/claim", handler: handleEarnClaim },
  { method: "GET", pattern: "/api/gpu/prices", handler: handleGpuPrices },
  { method: "GET", pattern: "/api/gpu/wallet-balance", handler: handleGpuWalletBalance },
  { method: "POST", pattern: "/api/gpu/buy", handler: handleGpuBuy },
  { method: "POST", pattern: "/api/gpu/buy/quote", handler: handleGpuBuyQuote },
  { method: "POST", pattern: "/api/gpu/buy/confirm", handler: handleGpuBuyConfirm },
  { method: "POST", pattern: "/api/gpu/buy/cancel", handler: handleGpuBuyCancel },
  { method: "GET", pattern: "/api/gpu/market", handler: handleGpuMarket },
  { method: "POST", pattern: "/api/gpu/market/list", handler: handleGpuMarketList },
  { method: "POST", pattern: "/api/gpu/market/buy", handler: handleGpuMarketBuy },
  { method: "POST", pattern: "/api/gpu/market/quote", handler: handleGpuMarketQuote },
  { method: "POST", pattern: "/api/gpu/market/confirm", handler: handleGpuMarketConfirm },
  { method: "POST", pattern: "/api/gpu/market/cancel", handler: handleGpuMarketCancel },
  { method: "POST", pattern: "/api/gpu/market/release", handler: handleGpuMarketRelease },
  { method: "GET", pattern: "/api/gpu/hours", handler: handleGpuHours },
  { method: "POST", pattern: "/api/gpu/swap-expired", handler: handleGpuSwapExpired },
  { method: "GET", pattern: "/api/check", handler: handleCheckOfficial },
  { method: "POST", pattern: "/api/check", handler: handleCheckOfficial },
  { method: "GET", pattern: "/pricing", handler: handlePricingPage }
];

const API_ROUTES = [
  { method: "GET", pattern: "/v1/models", handler: handleV1Models },
  { method: "POST", pattern: "/v1/chat/completions", handler: handleV1ChatCompletions }
];

function isPrivatePage(pathname) {
  return PRIVATE_PAGE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

function notFoundResponse(request, role) {
  if (role === "api" || new URL(request.url).pathname.startsWith("/api/")) {
    return jsonResponse({ error: "Not found" }, 404, request.method);
  }
  const page = renderShellPage({
    title: "404 - Stackio",
    code: "404",
    heading: "Not Found",
    detail: "The requested resource does not exist."
  });
  return htmlResponse(page, 404, request.method);
}

async function handleApiHost(request, env, ctx, url) {
  const method = request.method.toUpperCase();
  if (url.pathname !== "/v1" && !url.pathname.startsWith("/v1/")) {
    return notFoundResponse(request, "api");
  }

  if (method === "OPTIONS") {
    if (url.pathname === "/v1/models") {
      return withV1Cors(new Response(null, { status: 204 }), "GET, OPTIONS");
    }
    if (url.pathname === "/v1/chat/completions") {
      return withV1Cors(new Response(null, { status: 204 }), "POST, OPTIONS");
    }
    return notFoundResponse(request, "api");
  }

  const match = matchRoute(API_ROUTES, method, url.pathname);
  const ipHash = await hashIp(request, env);

  return withDb(env, async (sql) => {
    const limited = await enforceRateLimit(sql, {
      ipHash,
      session: null,
      guestId: null,
      pathname: url.pathname,
      method
    });
    if (limited) {
      if (url.pathname === "/v1/models") {
        return withV1Cors(limited, "GET, OPTIONS");
      }
      if (url.pathname === "/v1/chat/completions") {
        return withV1Cors(limited, "POST, OPTIONS");
      }
      return limited;
    }
    if (!match) {
      return notFoundResponse(request, "api");
    }
    // /v1/* never accepts cookie auth; session is always null here.
    return match.route.handler({
      request,
      env,
      ctx,
      params: match.params,
      sql,
      session: null
    });
  });
}

async function serveAssetPage(request, env, assetPath, session = null) {
  if (!env?.ASSETS) {
    return null;
  }
  const url = new URL(request.url);
  const assetUrl = new URL(assetPath, url.origin);
  const assetResponse = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
  if (assetResponse.status === 404) {
    return null;
  }
  const headers = new Headers(assetResponse.headers);
  const contentType = headers.get("content-type") || "";
  if (contentType.includes("text/html") && !getCookieValue(request, "stackio_csrf")) {
    const csrfToken = await issueCsrfToken(env, session?.id ?? "");
    setCsrfCookie(headers, csrfToken);
  }
  return new Response(request.method === "HEAD" ? null : assetResponse.body, {
    status: assetResponse.status,
    headers
  });
}

function formatMicroShort(micro) {
  const n = BigInt(micro);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `$${whole}.${frac}` : `$${whole}.00`;
}

function formatCatalogueStateLine(catalogue) {
  if (catalogue.status === "never") {
    return "Catalogue has never been refreshed.";
  }
  if (catalogue.status === "empty") {
    return catalogue.lastSuccessAt
      ? `Refreshed at ${catalogue.lastSuccessAt}; upstream provider returned nothing usable.`
      : "Catalogue was refreshed, but upstream provider returned nothing usable.";
  }
  return catalogue.lastSuccessAt
    ? `Last refreshed: ${catalogue.lastSuccessAt} (${catalogue.modelCount} active).`
    : `${catalogue.modelCount} active models.`;
}

async function serveHomePage(request, env, sql, session) {
  const assetResponse = await serveAssetPage(request, env, "/", session);
  if (!assetResponse) {
    return notFoundResponse(request, "root");
  }
  if (!sql || request.method === "HEAD") {
    return assetResponse;
  }

  const [models, catalogue] = await Promise.all([listModels(sql), getCatalogueState(sql)]);
  const freeCount = models.filter((m) => m.tier === "free").length;
  const paid = models.filter((m) => m.inMicro !== null && m.inMicro > 0);
  const lowestIn = paid.length > 0 ? Math.min(...paid.map((m) => m.inMicro)) : null;

  let labelText = "Models listed";
  let countText = String(models.length);
  let lowestText = lowestIn !== null ? formatMicroShort(lowestIn) : "unavailable";
  let freeText = freeCount > 0 ? String(freeCount) : "None";

  if (catalogue.status === "never") {
    labelText = "Models listed · Never refreshed";
    countText = "Never refreshed";
    lowestText = "Never refreshed";
    freeText = "Never refreshed";
  } else if (catalogue.status === "empty" || models.length === 0) {
    labelText = "Models listed · Refreshed, provider returned nothing usable";
    countText = "Provider returned nothing usable";
    lowestText = "Nothing usable returned";
    freeText = "Nothing usable returned";
  }

  const template = await assetResponse.text();
  const rendered = template
    .replace(
      '<span class="stat-label">Models listed</span>',
      html`<span class="stat-label">${labelText}</span>`
    )
    .replace(
      '<span id="stat-models-count" class="stat-value">No models synced yet</span>',
      html`<span id="stat-models-count" class="stat-value">${countText}</span>`
    )
    .replace(
      '<span id="stat-lowest-price" class="stat-value">unavailable</span>',
      html`<span id="stat-lowest-price" class="stat-value">${lowestText}</span>`
    )
    .replace(
      '<span id="stat-free-count" class="stat-value">unavailable</span>',
      html`<span id="stat-free-count" class="stat-value">${freeText}</span>`
    );

  return new Response(rendered, {
    status: 200,
    headers: assetResponse.headers
  });
}

async function serveModelsPage(request, env, sql, url, session) {
  const assetResponse = await serveAssetPage(request, env, "/models", session);
  if (!assetResponse) {
    return notFoundResponse(request, "root");
  }
  if (!sql || request.method === "HEAD") {
    return assetResponse;
  }

  const rawTier = url.searchParams.get("tier");
  const rawQuery = url.searchParams.get("q");
  const sort = url.searchParams.get("sort") || "in_micro";
  const tier = rawTier && VALID_TIERS.has(rawTier) ? rawTier : null;
  const q = rawQuery && rawQuery.trim() ? rawQuery.trim().slice(0, 80) : null;

  const [models, catalogue] = await Promise.all([
    listModels(sql, { tier, q }),
    getCatalogueState(sql)
  ]);
  if (sort === "out_micro") {
    models.sort((a, b) => a.outMicro - b.outMicro);
  } else if (sort === "context") {
    models.sort((a, b) => (b.contextTokens || 0) - (a.contextTokens || 0));
  }

  const statusLine = formatCatalogueStateLine(catalogue);
  const rowsHtml = models
    .map(
      (m) => html`<tr>
        <td data-label="Model"><a href="${`/model?id=${encodeURIComponent(m.id)}`}">${m.name}</a><br><span class="mono small muted">${m.id}</span></td>
        <td data-label="Provider">${m.provider}</td>
        <td data-label="Context" class="mono">${m.contextTokens ? m.contextTokens.toLocaleString("en-US") : "unavailable"}</td>
        <td data-label="In / 1M" class="mono">${m.inMicro === null ? "unavailable" : formatMicroShort(m.inMicro)}</td>
        <td data-label="Out / 1M" class="mono">${m.outMicro === null ? "unavailable" : formatMicroShort(m.outMicro)}</td>
        <td data-label="Tier"><span class="${m.tier === "free" ? "badge badge-free" : "badge"}">${m.tier}</span></td>
      </tr>`
    )
    .join("");

  const template = await assetResponse.text();
  let rendered = template
    .replace(
      '<p class="page-desc">General-purpose models priced per million tokens in USDG at upstream cost.</p>',
      html`<p class="page-desc">General-purpose models priced per million tokens in USDG at upstream cost. <span class="mono small muted">${statusLine}</span></p>`
    )
    .replace('<tbody id="models-tbody"></tbody>', `<tbody id="models-tbody">${rowsHtml}</tbody>`);

  if (models.length === 0) {
    rendered = rendered.replace(
      '<div id="models-state" hidden></div>',
      html`<div id="models-state"><div class="state-empty"><p class="muted small">${statusLine}</p><a class="btn btn-ghost" href="/">Back Home</a></div></div>`
    );
  }

  return new Response(rendered, {
    status: 200,
    headers: assetResponse.headers
  });
}

async function handleDocsHost(request, env, url) {
  const method = request.method.toUpperCase();
  if (isStaticAssetPath(url.pathname) && env?.ASSETS && (method === "GET" || method === "HEAD")) {
    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status !== 404) {
      return assetResponse;
    }
  }

  if ((url.pathname === "/" || url.pathname === "/docs" || url.pathname === "/docs.html") && (method === "GET" || method === "HEAD")) {
    const docsRes = await serveAssetPage(request, env, "/docs", null);
    if (docsRes) {
      return docsRes;
    }
  }
  return notFoundResponse(request, "docs");
}

function staticCacheControl(pathname) {
  if (pathname.startsWith("/fonts/")) {
    return "public, max-age=604800, immutable";
  }
  if (pathname.startsWith("/brand/") || pathname === "/favicon.ico" || pathname === "/apple-touch-icon.png") {
    return "public, max-age=86400";
  }
  if (pathname.startsWith("/css/") || pathname.startsWith("/js/")) {
    return "public, max-age=120, stale-while-revalidate=600";
  }
  return "public, max-age=300";
}

function getEdgeCacheTtl(pathname, hasSessionCookie) {
  if (pathname === "/api/models" || pathname === "/" || pathname === "/models") {
    return 20;
  }
  if (!hasSessionCookie && (pathname === "/api/gpu/prices" || pathname === "/api/gpu/market")) {
    return 20;
  }
  return 0;
}

async function attachHtmlCsrfIfMissing(request, env, response, fromCache = false) {
  const headers = new Headers(response.headers);
  const contentType = headers.get("content-type") || "";
  if (fromCache) {
    headers.set(
      "cache-control",
      contentType.includes("text/html")
        ? "public, max-age=0, must-revalidate"
        : "public, max-age=10, s-maxage=20"
    );
  }
  if (contentType.includes("text/html") && !getCookieValue(request, "stackio_csrf")) {
    const csrfToken = await issueCsrfToken(env, "");
    setCsrfCookie(headers, csrfToken);
  }
  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function withEdgeCache(request, env, ctx, ttlSeconds, computeFn) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheUrl = new URL(request.url);
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return attachHtmlCsrfIfMissing(request, env, cached, true);
    }
  }

  const fresh = await computeFn();
  if (cache && fresh && fresh.status === 200) {
    const cacheHeaders = new Headers(fresh.headers);
    cacheHeaders.delete("set-cookie");
    cacheHeaders.set("cache-control", `public, max-age=${Math.min(10, ttlSeconds)}, s-maxage=${ttlSeconds}`);
    const toStore = new Response(fresh.clone().body, {
      status: 200,
      headers: cacheHeaders
    });
    if (ctx?.waitUntil) {
      ctx.waitUntil(cache.put(cacheKey, toStore));
    } else {
      await cache.put(cacheKey, toStore);
    }
  }
  return fresh;
}

async function handleRootHost(request, env, ctx, url) {
  const method = request.method.toUpperCase();

  if (url.pathname === "/health" && (method === "GET" || method === "HEAD")) {
    const db = await checkDatabase(env);
    return jsonResponse({ ok: db, db, host: "root" }, db ? 200 : 503, method);
  }

  if (isStaticAssetPath(url.pathname) && env?.ASSETS && (method === "GET" || method === "HEAD")) {
    const assetResponse = await env.ASSETS.fetch(request);
    if (assetResponse.status !== 404) {
      const headers = new Headers(assetResponse.headers);
      headers.set("cache-control", staticCacheControl(url.pathname));
      return new Response(method === "HEAD" ? null : assetResponse.body, {
        status: assetResponse.status,
        headers
      });
    }
    return notFoundResponse(request, "root");
  }

  const pageAsset = PAGE_ASSET_MAP.get(url.pathname) || (url.pathname.endsWith(".html") ? url.pathname : null);
  const isPrivate = isPrivatePage(url.pathname);
  const isDynamicPublicHtml = url.pathname === "/" || url.pathname === "/models";

  if (pageAsset && !isPrivate && !isDynamicPublicHtml && (method === "GET" || method === "HEAD")) {
    const staticPage = await serveAssetPage(request, env, pageAsset, null);
    if (staticPage) {
      return staticPage;
    }
    return notFoundResponse(request, "root");
  }

  const match = matchRoute(ROOT_ROUTES, method, url.pathname);
  if (!match && !isPrivate && !isDynamicPublicHtml && !pageAsset) {
    return notFoundResponse(request, "root");
  }

  const hasSessionCookie = Boolean(getCookieValue(request, "stackio_session"));
  const edgeTtl = method === "GET" ? getEdgeCacheTtl(url.pathname, hasSessionCookie) : 0;

  const executeDbRequest = async () => {
    const ipHash = await hashIp(request, env);
    const guestId = readGuestId(request);

    try {
      return await withDb(env, async (sql) => {
        const session = await resolveSession(sql, request, ctx);

        const limited = await enforceRateLimit(sql, {
          ipHash,
          session,
          guestId,
          pathname: url.pathname,
          method
        });
        if (limited) {
          return limited;
        }

        if (
          url.pathname.startsWith("/api/") &&
          (method === "POST" || method === "PATCH" || method === "DELETE")
        ) {
          const csrfCheck = await verifyCsrf(request, env, { sessionId: session?.id ?? "" });
          if (!csrfCheck.valid) {
            return jsonResponse({ error: csrfCheck.reason }, 403, method);
          }
        }

        if (match) {
          return match.route.handler({
            request,
            env,
            ctx,
            params: match.params,
            sql,
            session
          });
        }

        if (isPrivate && !session) {
          return htmlResponse(
            renderShellPage({
              title: "Sign In Required - Stackio",
              code: "401",
              heading: "Sign In Required",
              detail: "Connect a wallet to access this page."
            }),
            401,
            method
          );
        }

        if (url.pathname === "/" && (method === "GET" || method === "HEAD")) {
          return serveHomePage(request, env, sql, session);
        }

        if (url.pathname === "/models" && (method === "GET" || method === "HEAD")) {
          return serveModelsPage(request, env, sql, url, session);
        }

        if (pageAsset && (method === "GET" || method === "HEAD")) {
          const pageRes = await serveAssetPage(request, env, pageAsset, session);
          if (pageRes) {
            return pageRes;
          }
        }

        return notFoundResponse(request, "root");
      });
    } catch (err) {
      if (url.pathname === "/api/status") return handleStatus({ request, env, sql: null });
      if (url.pathname === "/api/token") return handleTokenData({ request, env, sql: null });
      if (url.pathname === "/api/earn") return handleGetEarn({ request, env, sql: null, session: null });
      if (url.pathname === "/api/earn/leaderboard") return handleGetEarnLeaderboard({ sql: null });
      if (url.pathname === "/api/gpu/prices") return handleGpuPrices({ request, env, sql: null, session: null });
      if (url.pathname === "/api/gpu/market") return handleGpuMarket({ request, env, sql: null, session: null });
      if (pageAsset && !isPrivate && (method === "GET" || method === "HEAD")) {
        const fallbackPage = await serveAssetPage(request, env, pageAsset, null);
        if (fallbackPage) {
          return fallbackPage;
        }
      }
      throw err;
    }
  };

  if (edgeTtl > 0) {
    return withEdgeCache(request, env, ctx, edgeTtl, executeDbRequest);
  }
  return executeDbRequest();
}

export default {
  async fetch(request, env, ctx) {
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const host = resolveHost(request, env);

    let response;
    try {
      validateBounds(env);
      if (host.role === "unknown") {
        response = notFoundResponse(request, "unknown");
      } else if (host.role === "api") {
        response = await handleApiHost(request, env, ctx, url);
      } else if (host.role === "docs") {
        response = await handleDocsHost(request, env, url);
      } else {
        response = await handleRootHost(request, env, ctx, url);
      }
    } catch (err) {
      if (err instanceof ConfigBoundsError) {
        console.error(
          JSON.stringify({
            requestId,
            event: "config_bounds_error",
            variable: err.variable,
            error: err.message
          })
        );
        response = jsonResponse(
          { error: err.message, code: "ConfigBoundsError", requestId },
          500,
          method
        );
      } else if (err instanceof ValidationError) {
        response = jsonResponse({ error: err.message, field: err.field }, 400, method);
        if (host.role === "api") {
          if (url.pathname === "/v1/models") {
            response = withV1Cors(response, "GET, OPTIONS");
          } else if (url.pathname === "/v1/chat/completions") {
            response = withV1Cors(response, "POST, OPTIONS");
          }
        }
      } else if (err instanceof PriceGuardError) {
        if (host.role === "api" && url.pathname === "/v1/chat/completions") {
          response = withV1Cors(
            jsonResponse(
              {
                error: {
                  message: err.message,
                  type: "service_unavailable",
                  code: err.code
                }
              },
              err.status,
              method
            ),
            "POST, OPTIONS"
          );
        } else {
          response = jsonResponse(
            { error: err.message, code: err.code, modelId: err.modelId ?? null },
            err.status,
            method
          );
        }
      } else {
        console.error(
          JSON.stringify({
            requestId,
            method,
            path: url.pathname,
            error: redactSecrets(err?.stack || err?.message || String(err), env)
          })
        );
        if (host.role === "api" || url.pathname.startsWith("/api/") || url.pathname === "/health") {
          response = jsonResponse({ error: "Internal server error", requestId }, 500, method);
        } else {
          response = htmlResponse(
            renderShellPage({
              title: "500 - Stackio",
              code: "500",
              heading: "Internal Error",
              detail: `An unexpected error occurred. Reference: ${requestId}`
            }),
            500,
            method
          );
        }
      }
    }

    const secured = applySecurityHeaders(response, env);
    const headers = new Headers(secured.headers);
    headers.set("X-Request-Id", requestId);
    return new Response(secured.body, {
      status: secured.status,
      statusText: secured.statusText,
      headers
    });
  },

  async scheduled(controller, env, ctx) {
    validateBounds(env);
    console.log(
      JSON.stringify({
        event: "scheduled",
        cron: controller.cron,
        scheduledTime: controller.scheduledTime
      })
    );
    const run = async () => {
      const [sweepsOutcome, catalogueOutcome, gpuOutcome] = await Promise.allSettled([
        runAllSweeps(env),
        runCatalogueRefreshCron(env),
        runGpuPriceRefreshCron(env)
      ]);
      console.log(
        JSON.stringify({
          event: "scheduled_sweeps",
          status: sweepsOutcome.status,
          error:
            sweepsOutcome.status === "rejected"
              ? redactSecrets(sweepsOutcome.reason?.message || String(sweepsOutcome.reason), env)
              : null
        })
      );
      console.log(
        JSON.stringify({
          event: "scheduled_catalogue",
          status: catalogueOutcome.status,
          outcome: catalogueOutcome.status === "fulfilled" ? catalogueOutcome.value : null,
          error:
            catalogueOutcome.status === "rejected"
              ? redactSecrets(
                  catalogueOutcome.reason?.message || String(catalogueOutcome.reason),
                  env
                )
              : null
        })
      );
      console.log(
        JSON.stringify({
          event: "scheduled_gpu_prices",
          status: gpuOutcome.status,
          outcome: gpuOutcome.status === "fulfilled" ? gpuOutcome.value : null,
          error:
            gpuOutcome.status === "rejected"
              ? redactSecrets(gpuOutcome.reason?.message || String(gpuOutcome.reason), env)
              : null
        })
      );
    };
    const work = run();
    if (ctx?.waitUntil) {
      ctx.waitUntil(work);
    } else {
      await work;
    }
  }
};
