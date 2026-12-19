import { getUpstreamBaseUrl, listModels, requireModelApiKey } from "./catalogue.js";
import { fetchGenerationUsage, validateChatBody } from "./chat.js";
import { withDb } from "./db.js";
import {
  attachGenerationId,
  estimateMaxCostMicro,
  openHold,
  recordDeliveredTokens,
  releaseHold,
  settleHold
} from "./meter.js";
import { guardModelPrice } from "./priceguard.js";
import { constantTimeEqual, redactSecrets, sha256Hex } from "./security.js";
import { isChargingEnabled, readJsonObject, validateString, ValidationError } from "./validate.js";

const encoder = new TextEncoder();
const INVALID_KEY_ERROR = {
  error: {
    message: "Invalid API key",
    type: "authentication_error",
    code: "invalid_api_key"
  }
};

export function withV1Cors(response, allowMethods) {
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", allowMethods);
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function openAiJson(payload, status, method, allowMethods) {
  const res = new Response(method === "HEAD" ? null : JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
  return withV1Cors(res, allowMethods);
}

export async function authenticateApiKey(sql, request) {
  const authHeader = request.headers.get("authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!/^sk_stackio_[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(token)) {
    return null;
  }

  const providedHash = await sha256Hex(token);
  const rows = await sql`
    select
      k.id,
      k.address,
      k.hash,
      k.revoked_at,
      a.blocked
    from api_keys k
    join accounts a on a.address = k.address
    where k.hash = ${providedHash}
  `;

  const row = rows[0];
  const hashMatch = constantTimeEqual(row?.hash ?? "", providedHash);
  if (!row || !hashMatch || row.revoked_at !== null || row.blocked) {
    return null;
  }

  await sql`
    update api_keys
    set last_used_at = now()
    where id = ${row.id}
      and (last_used_at is null or last_used_at <= now() - interval '1 minute')
  `;

  return {
    id: row.id,
    address: row.address
  };
}

export async function handleV1Models({ request, sql }) {
  const apiKey = await authenticateApiKey(sql, request);
  if (!apiKey) {
    return openAiJson(INVALID_KEY_ERROR, 401, request.method, "GET, OPTIONS");
  }

  const models = await listModels(sql);
  return openAiJson(
    {
      object: "list",
      data: models.map((m) => ({
        id: m.id,
        object: "model",
        created: Math.floor(Date.parse(m.updatedAt) / 1000),
        owned_by: m.provider,
        context_length: m.contextTokens,
        tier: m.tier,
        pricing: {
          input_micro_per_1m: m.inMicro,
          output_micro_per_1m: m.outMicro
        }
      }))
    },
    200,
    request.method,
    "GET, OPTIONS"
  );
}

function validateOptionalFloat(val, field, min, max) {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
    throw new ValidationError(field, `${field} must be a number between ${min} and ${max}`);
  }
  return val;
}

export async function handleV1ChatCompletions({ request, env, ctx, sql }) {
  // Never log keys, guessable prefixes, prompts, or replies.
  const apiKey = await authenticateApiKey(sql, request);
  if (!apiKey) {
    return openAiJson(INVALID_KEY_ERROR, 401, request.method, "POST, OPTIONS");
  }

  const rawBody = await readJsonObject(request, {
    maxBytes: 131072,
    allowedKeys: ["model", "messages", "max_tokens", "stream", "temperature", "top_p"]
  });

  const modelId = validateString(rawBody.model, "model", { min: 1, max: 160 });
  const guarded = await guardModelPrice(sql, env, modelId);
  const { messages, maxTokens } = validateChatBody(rawBody, guarded.contextTokens);

  let stream = false;
  if (rawBody.stream !== undefined) {
    if (typeof rawBody.stream !== "boolean") {
      throw new ValidationError("stream", "stream must be a boolean");
    }
    stream = rawBody.stream;
  }
  const temperature = validateOptionalFloat(rawBody.temperature, "temperature", 0, 2);
  const topP = validateOptionalFloat(rawBody.top_p, "top_p", 0, 1);

  const inMicro = guarded.inMicroPerMillion;
  const outMicro = guarded.outMicroPerMillion;
  const { promptTokens, maxCostMicro } = estimateMaxCostMicro({
    messages,
    maxTokens,
    inMicro,
    outMicro
  });

  if (!isChargingEnabled(env) && maxCostMicro > 0n) {
    return openAiJson(
      {
        error: {
          message: "Charging is paused until launch mode is enabled",
          type: "service_unavailable",
          code: "launch_locked"
        }
      },
      503,
      request.method,
      "POST, OPTIONS"
    );
  }

  const hold = await openHold(sql, {
    address: apiKey.address,
    modelId,
    promptTokens,
    maxCostMicro,
    inMicroPerMillion: inMicro,
    outMicroPerMillion: outMicro,
    markupBps: guarded.markupBps,
    pricedAt: guarded.pricedAt,
    refreshedAt: guarded.refreshedAt,
    apiKeyId: apiKey.id
  });
  if (!hold.ok) {
    return openAiJson(
      {
        error: {
          message: hold.error,
          type: hold.status === 401 ? "authentication_error" : "insufficient_quota",
          code: hold.status === 401 ? "invalid_api_key" : "insufficient_credit"
        }
      },
      hold.status,
      request.method,
      "POST, OPTIONS"
    );
  }

  const upstreamPayload = {
    model: modelId,
    messages,
    max_tokens: maxTokens,
    stream
  };
  if (stream) {
    upstreamPayload.stream_options = { include_usage: true };
  }
  if (temperature !== undefined) {
    upstreamPayload.temperature = temperature;
  }
  if (topP !== undefined) {
    upstreamPayload.top_p = topP;
  }

  const baseUrl = getUpstreamBaseUrl(env);
  const upstreamKey = requireModelApiKey(env);

  let upstreamRes;
  try {
    upstreamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${upstreamKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(upstreamPayload)
    });
  } catch (err) {
    await releaseHold(sql, { holdId: hold.holdId, reason: "upstream_network_error" });
    console.error(redactSecrets(`v1 upstream error: ${err.message}`, env));
    return openAiJson(
      {
        error: {
          message: "Upstream model provider unavailable",
          type: "server_error",
          code: "upstream_unavailable"
        }
      },
      502,
      request.method,
      "POST, OPTIONS"
    );
  }

  if (!upstreamRes.ok) {
    await releaseHold(sql, {
      holdId: hold.holdId,
      reason: `upstream_http_${upstreamRes.status}`
    });
    return openAiJson(
      {
        error: {
          message: "Upstream model request failed",
          type: "server_error",
          code: "upstream_error"
        }
      },
      502,
      request.method,
      "POST, OPTIONS"
    );
  }

  if (!stream) {
    const completion = await upstreamRes.json();
    const inputTokens = Number.isInteger(completion?.usage?.prompt_tokens)
      ? completion.usage.prompt_tokens
      : promptTokens;
    const outputTokens = Number.isInteger(completion?.usage?.completion_tokens)
      ? completion.usage.completion_tokens
      : 0;

    if (typeof completion?.id === "string" && completion.id.length > 0) {
      await attachGenerationId(sql, { holdId: hold.holdId, genId: completion.id });
    }
    const settled = await settleHold(sql, {
      holdId: hold.holdId,
      inputTokens,
      outputTokens
    });

    console.log(
      JSON.stringify({
        event: "v1_chat",
        keyId: apiKey.id,
        model: modelId,
        inputTokens,
        outputTokens,
        costMicro: settled.actualMicro ? settled.actualMicro.toString() : "0"
      })
    );

    return openAiJson(completion, 200, request.method, "POST, OPTIONS");
  }

  if (!upstreamRes.body) {
    await releaseHold(sql, { holdId: hold.holdId, reason: "empty_upstream_body" });
    return openAiJson(
      {
        error: {
          message: "Upstream stream unavailable",
          type: "server_error",
          code: "upstream_error"
        }
      },
      502,
      request.method,
      "POST, OPTIONS"
    );
  }

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();

  const streamTask = (async () => {
    let buffer = "";
    let genId = null;
    let genIdSaved = false;
    let deliveredTokens = 0;
    let usage = null;
    let clientClosed = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr) continue;
          if (dataStr === "[DONE]") {
            if (!clientClosed) {
              await writer.write(encoder.encode("data: [DONE]\n\n")).catch(() => {
                clientClosed = true;
              });
            }
            continue;
          }

          let parsed;
          try {
            parsed = JSON.parse(dataStr);
          } catch {
            continue;
          }

          if (!genId && typeof parsed.id === "string" && parsed.id.length > 0) {
            genId = parsed.id;
            if (!genIdSaved) {
              genIdSaved = true;
              await withDb(env, (bgSql) =>
                attachGenerationId(bgSql, { holdId: hold.holdId, genId })
              );
            }
          }

          const deltaText = parsed.choices?.[0]?.delta?.content;
          if (typeof deltaText === "string" && deltaText.length > 0) {
            deliveredTokens += Math.max(1, Math.ceil(encoder.encode(deltaText).length / 4));
          }

          if (
            parsed.usage &&
            Number.isInteger(parsed.usage.prompt_tokens) &&
            Number.isInteger(parsed.usage.completion_tokens)
          ) {
            usage = {
              inputTokens: parsed.usage.prompt_tokens,
              outputTokens: parsed.usage.completion_tokens
            };
          }

          if (!clientClosed) {
            try {
              await writer.write(encoder.encode(`data: ${dataStr}\n\n`));
            } catch {
              clientClosed = true;
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
      }
    } catch (err) {
      console.error(redactSecrets(`v1 stream error: ${err.message}`, env));
    } finally {
      if (!clientClosed) {
        await writer.close().catch(() => {});
      }

      await withDb(env, async (bgSql) => {
        if (genId && !genIdSaved) {
          await attachGenerationId(bgSql, { holdId: hold.holdId, genId });
        }
        if (usage) {
          const settled = await settleHold(bgSql, {
            holdId: hold.holdId,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens
          });
          console.log(
            JSON.stringify({
              event: "v1_chat",
              keyId: apiKey.id,
              model: modelId,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              costMicro: settled.actualMicro ? settled.actualMicro.toString() : "0"
            })
          );
          return;
        }

        await recordDeliveredTokens(bgSql, { holdId: hold.holdId, deliveredTokens });
        if (genId) {
          const fetchedUsage = await fetchGenerationUsage(env, genId);
          if (fetchedUsage) {
            const settled = await settleHold(bgSql, {
              holdId: hold.holdId,
              inputTokens: fetchedUsage.inputTokens,
              outputTokens: fetchedUsage.outputTokens
            });
            console.log(
              JSON.stringify({
                event: "v1_chat",
                keyId: apiKey.id,
                model: modelId,
                inputTokens: fetchedUsage.inputTokens,
                outputTokens: fetchedUsage.outputTokens,
                costMicro: settled.actualMicro ? settled.actualMicro.toString() : "0"
              })
            );
            return;
          }
        } else if (deliveredTokens === 0) {
          await releaseHold(bgSql, { holdId: hold.holdId, reason: "empty_stream_abort" });
        }

        console.log(
          JSON.stringify({
            event: "v1_chat_interrupted",
            keyId: apiKey.id,
            model: modelId,
            inputTokens: promptTokens,
            outputTokens: deliveredTokens,
            costMicro: "pending_sweep"
          })
        );
      });
    }
  })();

  if (ctx?.waitUntil) {
    ctx.waitUntil(streamTask);
  }

  return withV1Cors(
    new Response(readable, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store"
      }
    }),
    "POST, OPTIONS"
  );
}
