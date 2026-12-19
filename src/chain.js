import { createPublicClient, custom, defineChain } from "viem";
import { redactSecrets } from "./security.js";

// Robinhood Chain's public RPC refuses many contract reads coming from
// Cloudflare Workers, so fallback endpoints run before the official RPC.
const ALCHEMY_SUBDOMAINS = {
  4663: "robinhood-mainnet",
  46630: "robinhood-testnet"
};

function parseChainId(env) {
  const raw = env?.CHAIN_ID;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("Missing or invalid CHAIN_ID");
  }
  return id;
}

function validateHttpUrl(rawUrl, label) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error(`Missing ${label}`);
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL for ${label}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol for ${label}`);
  }
  return parsed.toString();
}

export function getRpcEndpoints(env) {
  const chainId = parseChainId(env);
  const primaryRpc = validateHttpUrl(env?.PRIMARY_RPC, "PRIMARY_RPC");
  const endpoints = [];

  const alchemyKey = typeof env?.ALCHEMY_KEY === "string" ? env.ALCHEMY_KEY.trim() : "";
  if (alchemyKey.length > 0 && !/^<.*>$/.test(alchemyKey)) {
    const subdomain = ALCHEMY_SUBDOMAINS[chainId];
    if (!subdomain) {
      throw new Error(`Unsupported CHAIN_ID ${chainId} for Alchemy RPC`);
    }
    endpoints.push(`https://${subdomain}.g.alchemy.com/v2/${alchemyKey}`);
  }

  if (typeof env?.BACKUP_RPC === "string") {
    for (const part of env.BACKUP_RPC.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || /^<.*>$/.test(trimmed)) {
        continue;
      }
      endpoints.push(validateHttpUrl(trimmed, "BACKUP_RPC"));
    }
  }

  endpoints.push(primaryRpc);
  return endpoints;
}

async function callJsonRpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: params ?? []
    })
  });

  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status}`);
  }

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error("Invalid JSON from RPC");
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    payload.jsonrpc !== "2.0" ||
    !("result" in payload) ||
    "error" in payload
  ) {
    throw new Error("Invalid JSON-RPC response");
  }

  return payload.result;
}

export async function readRpc(env, method, params = []) {
  const endpoints = getRpcEndpoints(env);
  let lastError = null;

  for (const url of endpoints) {
    try {
      return await callJsonRpc(url, method, params);
    } catch (err) {
      lastError = err;
    }
  }

  const reason = redactSecrets(lastError?.message || "All RPC endpoints failed", env);
  throw new Error(`Chain read failed for ${method}: ${reason}`);
}

export async function broadcastRawTransaction(env, signedTx) {
  const endpoints = getRpcEndpoints(env);
  let lastError = null;

  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_sendRawTransaction",
          params: [signedTx]
        })
      });
      if (!res.ok) {
        lastError = new Error(`RPC HTTP ${res.status}`);
        continue;
      }
      const payload = await res.json();
      if (payload?.result) {
        return payload.result;
      }
      if (payload?.error) {
        const msg = payload.error.message || "RPC error";
        // Deterministic EVM reverts or insufficient gas will fail identically on any RPC.
        if (
          /revert|insufficient funds|overshot|nonce too low|already known|underpriced/i.test(msg)
        ) {
          throw new Error(redactSecrets(msg, env));
        }
        lastError = new Error(msg);
      }
    } catch (err) {
      if (
        /revert|insufficient funds|overshot|nonce too low|already known|underpriced/i.test(
          err?.message || ""
        )
      ) {
        throw err;
      }
      lastError = err;
    }
  }

  const reason = redactSecrets(lastError?.message || "All RPC endpoints failed", env);
  throw new Error(`Transaction broadcast failed: ${reason}`);
}

export function getPublicChainInfo(env) {
  const chainId = parseChainId(env);
  const primaryRpc = validateHttpUrl(env?.PRIMARY_RPC, "PRIMARY_RPC");
  const rpcUrls = [];

  if (typeof env?.BACKUP_RPC === "string") {
    for (const part of env.BACKUP_RPC.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || /^<.*>$/.test(trimmed)) {
        continue;
      }
      rpcUrls.push(validateHttpUrl(trimmed, "BACKUP_RPC"));
    }
  }
  rpcUrls.push(primaryRpc);

  return {
    chainId,
    chainIdHex: `0x${chainId.toString(16)}`,
    chainName: "Robinhood Chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls,
    blockExplorerUrls: ["https://robinhoodchain.blockscout.com"]
  };
}

export function getChain(env) {
  const id = parseChainId(env);
  const primaryRpc = validateHttpUrl(env?.PRIMARY_RPC, "PRIMARY_RPC");
  return defineChain({
    id,
    name: "Robinhood Chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: {
      default: { http: [primaryRpc] }
    },
    blockExplorers: {
      default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" }
    }
  });
}

export function createChainClient(env) {
  const chain = getChain(env);
  return createPublicClient({
    chain,
    transport: custom({
      request: ({ method, params }) => readRpc(env, method, params)
    })
  });
}
