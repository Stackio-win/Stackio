export class ValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "ValidationError";
    this.field = field;
    this.status = 400;
  }
}

export async function readJsonObject(request, { maxBytes = 16384, allowedKeys = null } = {}) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ValidationError("content-type", "Content-Type must be application/json");
  }

  const text = await request.text();
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength === 0) {
    throw new ValidationError("body", "Request body is required");
  }
  if (byteLength > maxBytes) {
    throw new ValidationError("body", "Request body exceeds maximum size");
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("body", "Request body must be valid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("body", "Request body must be a JSON object");
  }

  if (allowedKeys) {
    const allowed = new Set(allowedKeys);
    for (const key of Object.keys(parsed)) {
      if (!allowed.has(key)) {
        throw new ValidationError(key, `Unexpected field: ${key}`);
      }
    }
  }

  return parsed;
}

export function validateAddress(value, field = "address") {
  if (typeof value !== "string") {
    throw new ValidationError(field, `${field} must be a string`);
  }
  if (value.length !== 42 || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new ValidationError(field, `${field} must be a 0x-prefixed 40-hex address`);
  }
  return value.toLowerCase();
}

export function validateSignature(value, field = "signature") {
  if (typeof value !== "string") {
    throw new ValidationError(field, `${field} must be a string`);
  }
  if (
    value.length < 132 ||
    value.length > 4096 ||
    value.length % 2 !== 0 ||
    !/^0x[0-9a-fA-F]+$/.test(value)
  ) {
    throw new ValidationError(field, `${field} must be a valid hex signature`);
  }
  return value;
}

export function validatePositiveInt(value, field, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(field, `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function validateString(value, field, { min = 1, max = 512, pattern = null } = {}) {
  if (typeof value !== "string") {
    throw new ValidationError(field, `${field} must be a string`);
  }
  if (value.length < min || value.length > max) {
    throw new ValidationError(field, `${field} length must be between ${min} and ${max}`);
  }
  if (pattern && !pattern.test(value)) {
    throw new ValidationError(field, `${field} has an invalid format`);
  }
  return value;
}

export function requireConfigInt(raw, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    throw new Error(`Missing required config ${name}`);
  }
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw new Error(`Invalid integer config ${name}`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`Out-of-range integer config ${name}`);
  }
  return num;
}

export function isChargingEnabled(env) {
  return String(env?.LAUNCH_MODE ?? "").trim().toLowerCase() === "live";
}
