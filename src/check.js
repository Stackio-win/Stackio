import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import { readRpc } from "./chain.js";
import { readJsonObject, validateString, ValidationError } from "./validate.js";

const EXPLORER_BASE = "https://robinhoodchain.blockscout.com";
const ERC20_META_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)"
]);

const CONFUSABLE_MAP = new Map([
  ["\u0430", "a"], ["\u0410", "a"],
  ["\u0435", "e"], ["\u0415", "e"],
  ["\u043e", "o"], ["\u041e", "o"],
  ["\u0440", "p"], ["\u0420", "p"],
  ["\u0441", "c"], ["\u0421", "c"],
  ["\u0443", "y"], ["\u0423", "y"],
  ["\u0445", "x"], ["\u0425", "x"],
  ["\u0456", "i"], ["\u0406", "i"],
  ["\u043a", "k"], ["\u041a", "k"],
  ["\u043c", "m"], ["\u041c", "m"],
  ["\u0442", "t"], ["\u0422", "t"],
  ["\u043d", "h"], ["\u041d", "h"],
  ["\u0432", "b"], ["\u0412", "b"],
  ["\u03b1", "a"], ["\u03bf", "o"], ["\u03c1", "p"], ["\u03c4", "t"], ["\u03ba", "k"],
  ["\u0131", "i"]
]);

function hasNonAsciiOrPunycode(value) {
  return /[^\x20-\x7E]/.test(value) || value.toLowerCase().includes("xn--");
}

function toAsciiSkeleton(value) {
  let out = "";
  for (const ch of value.normalize("NFKC")) {
    out += CONFUSABLE_MAP.get(ch) ?? ch.toLowerCase();
  }
  return out;
}

export function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + cost);
      }
    }
  }
  return dp[m][n];
}

function getOfficialInventory(env) {
  const symbol = env?.TOKEN_SYMBOL?.trim() || "STACKIO";
  const addresses = [];
  const addressCandidates = [
    { raw: env?.TOKEN_ADDRESS, role: `${symbol} Token Contract`, kind: "token" },
    { raw: env?.USDG_ADDRESS, role: "USDG Payment Token Contract", kind: "usdg" },
    { raw: env?.TREASURY_ADDRESS, role: "Stackio Treasury Address", kind: "treasury" },
    { raw: env?.TOKEN_EXCLUDE, role: "Excluded Liquidity Pool (Non-Earning)", kind: "pool" }
  ];
  for (const item of addressCandidates) {
    if (typeof item.raw === "string" && /^0x[0-9a-fA-F]{40}$/.test(item.raw.trim())) {
      addresses.push({
        address: item.raw.trim().toLowerCase(),
        role: item.role,
        kind: item.kind
      });
    }
  }

  const domains = [];
  const domainCandidates = [env?.ROOT_HOST, env?.API_HOST, env?.DOCS_HOST];
  for (const raw of domainCandidates) {
    if (typeof raw === "string") {
      const cleaned = raw.trim().toLowerCase();
      if (cleaned && !cleaned.includes("<")) {
        domains.push(cleaned);
        if (cleaned === env?.ROOT_HOST?.trim().toLowerCase()) {
          domains.push(`www.${cleaned}`);
        }
      }
    }
  }

  const handles = [];
  const rawHandles = env?.OFFICIAL_HANDLES;
  if (typeof rawHandles === "string") {
    for (const part of rawHandles.split(",")) {
      const h = part.trim().toLowerCase();
      if (h) {
        handles.push(h.startsWith("@") ? h : `@${h}`);
      }
    }
  }

  return { symbol, addresses, domains: Array.from(new Set(domains)), handles };
}

async function readTokenMetadata(env, address) {
  const readString = async (fn) => {
    const data = encodeFunctionData({ abi: ERC20_META_ABI, functionName: fn });
    const hex = await readRpc(env, "eth_call", [{ to: address, data }, "latest"]);
    return decodeFunctionResult({ abi: ERC20_META_ABI, functionName: fn, data: hex });
  };

  try {
    const [name, symbol] = await Promise.all([readString("name"), readString("symbol")]);
    return {
      name: typeof name === "string" ? name : null,
      symbol: typeof symbol === "string" ? symbol : null
    };
  } catch {
    return null;
  }
}

export async function inspectTarget(env, rawQuery) {
  const query = rawQuery.trim();
  const official = getOfficialInventory(env);
  const nonAscii = hasNonAsciiOrPunycode(query);

  if (/^0x[0-9a-fA-F]{40}$/.test(query)) {
    const normalized = query.toLowerCase();
    const exact = official.addresses.find((item) => item.address === normalized);
    if (exact) {
      return {
        kind: "address",
        verdict: "official",
        query: normalized,
        label: exact.role,
        warnings: [],
        explorerUrl: `${EXPLORER_BASE}/address/${normalized}`,
        tokenMetadata: null
      };
    }

    const warnings = [];
    for (const item of official.addresses) {
      if (
        item.address.slice(2, 6) === normalized.slice(2, 6) &&
        item.address.slice(-4) === normalized.slice(-4)
      ) {
        warnings.push(
          `Look-alike warning: shares first 4 and last 4 hex characters with ${item.role} (${item.address}).`
        );
      }
    }

    const tokenMetadata = await readTokenMetadata(env, normalized);
    if (tokenMetadata?.symbol) {
      const symUpper = tokenMetadata.symbol.toUpperCase();
      if (symUpper === official.symbol.toUpperCase() || symUpper === "USDG") {
        warnings.push(
          `Copied ticker warning: contract reports symbol "${tokenMetadata.symbol}" (${tokenMetadata.name || "unknown name"}) on chain, but it is NOT an official Stackio address.`
        );
      }
    }

    return {
      kind: "address",
      verdict: warnings.length > 0 ? "lookalike" : "unknown",
      query: normalized,
      label: warnings.length > 0 ? "Potential look-alike address" : "Not an official Stackio address",
      warnings,
      explorerUrl: `${EXPLORER_BASE}/address/${normalized}`,
      tokenMetadata
    };
  }

  if (query.startsWith("@")) {
    const skeleton = toAsciiSkeleton(query);
    const warnings = [];
    if (nonAscii) {
      warnings.push("Contains non-ASCII characters from another alphabet (homoglyph risk).");
    }
    if (!nonAscii && official.handles.includes(query.toLowerCase())) {
      return {
        kind: "handle",
        verdict: "official",
        query: query.toLowerCase(),
        label: "Official Stackio account handle",
        warnings,
        explorerUrl: null,
        tokenMetadata: null
      };
    }
    for (const handle of official.handles) {
      if (skeleton === handle || editDistance(skeleton, handle) <= 2) {
        warnings.push(`Look-alike handle: closely resembles official handle ${handle}.`);
      }
    }
    return {
      kind: "handle",
      verdict: warnings.length > 0 ? "lookalike" : "unknown",
      query,
      label: warnings.length > 0 ? "Suspicious look-alike handle" : "Not a listed official handle",
      warnings,
      explorerUrl: null,
      tokenMetadata: null
    };
  }

  let hostname = query;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(query)) {
    try {
      hostname = new URL(query).hostname;
    } catch {
      throw new ValidationError("query", "Invalid URL");
    }
  } else {
    hostname = query.split("/")[0].split(":")[0];
  }
  hostname = hostname.replace(/\.+$/, "");
  if (!hostname) {
    throw new ValidationError("query", "Enter an address, domain, link, or handle");
  }

  const warnings = [];
  if (hasNonAsciiOrPunycode(hostname)) {
    warnings.push("Domain contains punycode or characters from another alphabet (homoglyph risk).");
  }

  const lowerHost = hostname.toLowerCase();
  const skeletonHost = toAsciiSkeleton(hostname);

  if (!hasNonAsciiOrPunycode(hostname) && official.domains.includes(lowerHost)) {
    return {
      kind: "domain",
      verdict: "official",
      query: lowerHost,
      label: "Official Stackio domain",
      warnings,
      explorerUrl: null,
      tokenMetadata: null
    };
  }

  for (const officialDomain of official.domains) {
    const dist = editDistance(skeletonHost, officialDomain);
    if (skeletonHost === officialDomain || dist <= 2) {
      warnings.push(
        `Look-alike domain: "${hostname}" is within ${dist} character edit(s) of official domain "${officialDomain}".`
      );
    }
  }

  return {
    kind: "domain",
    verdict: warnings.length > 0 ? "lookalike" : "unknown",
    query: lowerHost,
    label: warnings.length > 0 ? "Suspicious look-alike domain" : "Not an official Stackio domain",
    warnings,
    explorerUrl: null,
    tokenMetadata: null
  };
}

export async function handleCheckOfficial({ request, env }) {
  let rawQuery;
  if (request.method === "GET" || request.method === "HEAD") {
    rawQuery = new URL(request.url).searchParams.get("q") || "";
  } else {
    const body = await readJsonObject(request, { allowedKeys: ["query"] });
    rawQuery = body.query;
  }

  const query = validateString(rawQuery?.trim?.(), "query", { min: 1, max: 256 });
  const result = await inspectTarget(env, query);
  return new Response(request.method === "HEAD" ? null : JSON.stringify(result), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}
