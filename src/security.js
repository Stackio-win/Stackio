import cspHashes from "./csp-hashes.json" with { type: "json" };

const CSRF_COOKIE_NAME = "stackio_csrf";
const CSRF_HEADER_NAME = "x-csrf-token";
const SECRET_KEYS = [
  "DATABASE_URL",
  "SESSION_SECRET",
  "OPERATOR_KEY",
  "MODEL_API_KEY",
  "ALCHEMY_KEY"
];

const encoder = new TextEncoder();

export function redactSecrets(input, env = {}) {
  let text = input === null || input === undefined ? "" : String(input);
  text = text.replace(/(postgres(?:ql)?:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@");
  for (const key of SECRET_KEYS) {
    const secret = env?.[key];
    if (typeof secret === "string" && secret.length > 0) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  return text;
}

function isPlaceholder(value) {
  return /^<.*>$/.test(value);
}

function extractOrigin(rawUrl) {
  if (!rawUrl || isPlaceholder(rawUrl)) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function getConnectSrcList(env) {
  const sources = new Set(["'self'"]);
  const primary = extractOrigin(env?.PRIMARY_RPC?.trim());
  if (primary) {
    sources.add(primary);
  }
  if (typeof env?.BACKUP_RPC === "string") {
    for (const part of env.BACKUP_RPC.split(",")) {
      const origin = extractOrigin(part.trim());
      if (origin) {
        sources.add(origin);
      }
    }
  }
  return Array.from(sources);
}

export function buildCsp(env) {
  const scriptSources = ["'self'"];
  for (const hash of cspHashes) {
    if (typeof hash === "string" && hash.startsWith("sha256-")) {
      scriptSources.push(`'${hash}'`);
    }
  }
  const connectSources = getConnectSrcList(env);

  return [
    "default-src 'self'",
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connectSources.join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ");
}

export function applySecurityHeaders(response, env) {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", buildCsp(env));
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

async function signValue(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return toBase64Url(new Uint8Array(sig));
}

function getSecret(env) {
  const secret = env?.SESSION_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("SESSION_SECRET is required");
  }
  return secret;
}

function parseCookies(cookieHeader) {
  const cookies = new Map();
  if (!cookieHeader) {
    return cookies;
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies.set(name, decodeURIComponent(val));
    } catch {
      cookies.set(name, val);
    }
  }
  return cookies;
}

export function getClientIp(request) {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) {
    return cfIp;
  }
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) {
    return forwarded;
  }
  return "127.0.0.1";
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function hashIp(request, env) {
  const secret = getSecret(env);
  const ip = getClientIp(request);
  return sha256Hex(`${ip}:${secret}`);
}

export function getCookieValue(request, name) {
  const cookies = parseCookies(request.headers.get("cookie"));
  return cookies.get(name) ?? null;
}

export async function issueCsrfToken(env, sessionId = "") {
  const secret = getSecret(env);
  const nonceBytes = new Uint8Array(32);
  crypto.getRandomValues(nonceBytes);
  const nonce = toBase64Url(nonceBytes);
  const sig = await signValue(secret, `${sessionId}:${nonce}`);
  return `${nonce}.${sig}`;
}

export function setCsrfCookie(headers, token) {
  headers.append(
    "Set-Cookie",
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Secure; SameSite=Strict`
  );
}

export function clearCsrfCookie(headers) {
  headers.append(
    "Set-Cookie",
    `${CSRF_COOKIE_NAME}=; Path=/; Secure; SameSite=Strict; Max-Age=0`
  );
}

export async function verifyCsrf(request, env, { sessionId = "", token = null } = {}) {
  const secret = getSecret(env);
  const cookies = parseCookies(request.headers.get("cookie"));
  const cookieToken = cookies.get(CSRF_COOKIE_NAME);
  const submittedToken = token ?? request.headers.get(CSRF_HEADER_NAME);

  if (!cookieToken || !submittedToken) {
    return { valid: false, reason: "Missing CSRF token" };
  }
  if (!constantTimeEqual(cookieToken, submittedToken)) {
    return { valid: false, reason: "CSRF token mismatch" };
  }

  const dotIdx = submittedToken.indexOf(".");
  if (dotIdx <= 0 || dotIdx === submittedToken.length - 1) {
    return { valid: false, reason: "Malformed CSRF token" };
  }
  const nonce = submittedToken.slice(0, dotIdx);
  const providedSig = submittedToken.slice(dotIdx + 1);
  const expectedSig = await signValue(secret, `${sessionId}:${nonce}`);

  if (!constantTimeEqual(providedSig, expectedSig)) {
    return { valid: false, reason: "Invalid CSRF signature" };
  }
  return { valid: true };
}

export async function check(sql, key, limit, windowSeconds) {
  if (typeof key !== "string" || key.length === 0) {
    throw new Error("Rate limit key must be a non-empty string");
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("Rate limit must be a positive integer");
  }
  if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) {
    throw new Error("Rate limit windowSeconds must be a positive integer");
  }
  if (!sql) {
    return { allowed: true, retryAfter: 0 };
  }

  const rows = await sql`
    insert into rate_limits (key, window_start, count)
    values (
      ${key},
      to_timestamp(floor(extract(epoch from now()) / ${windowSeconds}) * ${windowSeconds}),
      1
    )
    on conflict (key, window_start) do update
      set count = rate_limits.count + 1
    returning
      count,
      greatest(
        1,
        ceil(
          extract(epoch from (window_start + make_interval(secs => ${windowSeconds}) - now()))
        )::int
      ) as retry_after
  `;
  const row = rows[0];
  const allowed = row.count <= limit;
  return {
    allowed,
    retryAfter: allowed ? 0 : row.retry_after
  };
}
