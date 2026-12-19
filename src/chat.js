import { getUpstreamBaseUrl, requireModelApiKey } from "./catalogue.js";
import { withDb } from "./db.js";
import { consumeGuestMessage, getGuestLimits, readGuestId, setGuestCookie } from "./guests.js";
import {
  attachGenerationId,
  computeTokenCostMicro,
  estimateMaxCostMicro,
  openHold,
  recordDeliveredTokens,
  releaseHold,
  settleHold
} from "./meter.js";
import { guardModelPrice } from "./priceguard.js";
import { hashIp, redactSecrets } from "./security.js";
import {
  isChargingEnabled,
  readJsonObject,
  validatePositiveInt,
  validateString,
  ValidationError
} from "./validate.js";

const VALID_ROLES = new Set(["system", "user", "assistant"]);
const MAX_MESSAGES = 50;
const MAX_CONTENT_CHARS = 32000;
const MAX_TOTAL_CHARS = 100000;
const encoder = new TextEncoder();

export function validateChatBody(rawBody, modelContextTokens) {
  const model = validateString(rawBody.model, "model", { min: 1, max: 160 });

  if (!Array.isArray(rawBody.messages) || rawBody.messages.length === 0) {
    throw new ValidationError("messages", "messages must be a non-empty array");
  }
  if (rawBody.messages.length > MAX_MESSAGES) {
    throw new ValidationError("messages", `messages cannot exceed ${MAX_MESSAGES} items`);
  }

  let totalChars = 0;
  const messages = [];
  for (let i = 0; i < rawBody.messages.length; i += 1) {
    const item = rawBody.messages[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ValidationError("messages", `messages[${i}] must be an object`);
    }
    for (const key of Object.keys(item)) {
      if (key !== "role" && key !== "content") {
        throw new ValidationError("messages", `Unexpected field in messages[${i}]: ${key}`);
      }
    }
    if (typeof item.role !== "string" || !VALID_ROLES.has(item.role)) {
      throw new ValidationError(
        "messages",
        `messages[${i}].role must be system, user, or assistant`
      );
    }
    const content = validateString(item.content, "messages", {
      min: 1,
      max: MAX_CONTENT_CHARS
    });
    totalChars += content.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      throw new ValidationError("messages", `Total message length exceeds ${MAX_TOTAL_CHARS}`);
    }
    messages.push({ role: item.role, content });
  }

  const modelMax = modelContextTokens && modelContextTokens > 0 ? modelContextTokens : 16384;
  let maxTokens;
  if (rawBody.max_tokens === undefined || rawBody.max_tokens === null) {
    maxTokens = Math.min(4096, modelMax);
  } else {
    maxTokens = validatePositiveInt(rawBody.max_tokens, "max_tokens", {
      min: 1,
      max: modelMax
    });
  }

  return { model, messages, maxTokens };
}

export async function fetchGenerationUsage(env, genId) {
  if (!genId) {
    return null;
  }
  const baseUrl = getUpstreamBaseUrl(env);
  const apiKey = requireModelApiKey(env);
  try {
    const res = await fetch(`${baseUrl}/generation?id=${encodeURIComponent(genId)}`, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json"
      }
    });
    if (!res.ok) {
      return null;
    }
    const payload = await res.json();
    const data = payload?.data;
    if (!data || typeof data !== "object") {
      return null;
    }
    const rawIn = data.native_tokens_prompt ?? data.tokens_prompt;
    const rawOut = data.native_tokens_completion ?? data.tokens_completion;
    if (!Number.isInteger(rawIn) || rawIn < 0 || !Number.isInteger(rawOut) || rawOut < 0) {
      return null;
    }
    return { inputTokens: rawIn, outputTokens: rawOut };
  } catch {
    return null;
  }
}

export async function handleChat({ request, env, ctx, sql, session }) {
  // Never log a prompt or a reply. Log only model id, token counts, and cost.
  const rawBody = await readJsonObject(request, {
    maxBytes: 131072,
    allowedKeys: ["model", "messages", "max_tokens"]
  });

  const modelId = validateString(rawBody.model, "model", { min: 1, max: 160 });
  const guarded = await guardModelPrice(sql, env, modelId);
  const { messages, maxTokens } = validateChatBody(rawBody, guarded.contextTokens);

  const inMicro = guarded.inMicroPerMillion;
  const outMicro = guarded.outMicroPerMillion;
  const { promptTokens, maxCostMicro } = estimateMaxCostMicro({
    messages,
    maxTokens,
    inMicro,
    outMicro
  });

  let hold = null;
  let guestCookieInfo = null;

  if (session) {
    if (!isChargingEnabled(env) && maxCostMicro > 0n) {
      return new Response(
        JSON.stringify({ error: "Charging is paused until launch mode is enabled" }),
        {
          status: 503,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store"
          }
        }
      );
    }
    hold = await openHold(sql, {
      address: session.address,
      modelId,
      promptTokens,
      maxCostMicro,
      inMicroPerMillion: inMicro,
      outMicroPerMillion: outMicro,
      markupBps: guarded.markupBps,
      pricedAt: guarded.pricedAt,
      refreshedAt: guarded.refreshedAt
    });
    if (!hold.ok) {
      return new Response(
        JSON.stringify({
          error: hold.error,
          availableMicro: hold.availableMicro,
          requiredMicro: hold.requiredMicro
        }),
        {
          status: hold.status,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store"
          }
        }
      );
    }
  } else {
    const limits = getGuestLimits(env);
    const guestId = readGuestId(request);
    const ipHash = await hashIp(request, env);
    const guestRes = await consumeGuestMessage(sql, {
      guestId,
      ipHash,
      modelTier: guarded.tier,
      limits
    });
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    });
    if (guestRes.isNewCookie && guestRes.guestId) {
      setGuestCookie(headers, guestRes.guestId, request);
      guestCookieInfo = { guestId: guestRes.guestId };
    }
    if (!guestRes.allowed) {
      return new Response(JSON.stringify(guestRes.body), {
        status: guestRes.status,
        headers
      });
    }
  }

  const baseUrl = getUpstreamBaseUrl(env);
  const apiKey = requireModelApiKey(env);
  let upstreamRes;
  try {
    upstreamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: modelId,
        messages,
        max_tokens: maxTokens,
        stream: true,
        stream_options: { include_usage: true }
      })
    });
  } catch (err) {
    if (hold) {
      await releaseHold(sql, { holdId: hold.holdId, reason: "upstream_network_error" });
    }
    console.error(redactSecrets(`Upstream chat error: ${err.message}`, env));
    return new Response(JSON.stringify({ error: "Upstream model provider unavailable" }), {
      status: 502,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  }

  if (!upstreamRes.ok || !upstreamRes.body) {
    if (hold) {
      await releaseHold(sql, {
        holdId: hold.holdId,
        reason: `upstream_http_${upstreamRes.status}`
      });
    }
    return new Response(JSON.stringify({ error: "Upstream model request failed" }), {
      status: 502,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    });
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
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx;
        while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
          buffer = buffer.slice(newlineIdx + 1);

          if (!line.startsWith("data:")) {
            continue;
          }
          const dataStr = line.slice(5).trim();
          if (!dataStr) {
            continue;
          }
          if (dataStr === "[DONE]") {
            if (!clientClosed) {
              try {
                await writer.write(encoder.encode("data: [DONE]\n\n"));
              } catch {
                clientClosed = true;
              }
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
            if (hold && !genIdSaved) {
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

          const currentIn = usage ? usage.inputTokens : promptTokens;
          const currentOut = usage ? usage.outputTokens : deliveredTokens;
          const runningCostMicro =
            computeTokenCostMicro(currentIn, inMicro) +
            computeTokenCostMicro(currentOut, outMicro);

          if (!clientClosed) {
            const outPayload = {
              ...parsed,
              stackio: {
                cost_micro: Number(runningCostMicro),
                hold_micro: hold ? Number(hold.amountMicro) : 0,
                input_tokens: currentIn,
                output_tokens: currentOut
              }
            };
            try {
              await writer.write(encoder.encode(`data: ${JSON.stringify(outPayload)}\n\n`));
            } catch {
              clientClosed = true;
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
      }
    } catch (err) {
      console.error(redactSecrets(`Chat stream error: ${err.message}`, env));
    } finally {
      try {
        if (!clientClosed) {
          await writer.close();
        }
      } catch {
        // Ignore already-closed writer errors.
      }

      if (hold) {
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
                event: "chat_settled",
                model: modelId,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                costMicro: settled.actualMicro ? settled.actualMicro.toString() : "0"
              })
            );
            return;
          }

          await recordDeliveredTokens(bgSql, {
            holdId: hold.holdId,
            deliveredTokens
          });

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
                  event: "chat_settled_lookup",
                  model: modelId,
                  inputTokens: fetchedUsage.inputTokens,
                  outputTokens: fetchedUsage.outputTokens,
                  costMicro: settled.actualMicro ? settled.actualMicro.toString() : "0"
                })
              );
              return;
            }
          } else if (deliveredTokens === 0) {
            await releaseHold(bgSql, {
              holdId: hold.holdId,
              reason: "empty_stream_abort"
            });
          }

          console.log(
            JSON.stringify({
              event: "chat_interrupted",
              model: modelId,
              inputTokens: promptTokens,
              outputTokens: deliveredTokens,
              costMicro: "pending_sweep"
            })
          );
        });
      } else {
        console.log(
          JSON.stringify({
            event: "chat_guest",
            model: modelId,
            inputTokens: usage ? usage.inputTokens : promptTokens,
            outputTokens: usage ? usage.outputTokens : deliveredTokens,
            costMicro: "0"
          })
        );
      }
    }
  })();

  if (ctx?.waitUntil) {
    ctx.waitUntil(streamTask);
  }

  const responseHeaders = new Headers({
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive"
  });
  if (guestCookieInfo) {
    setGuestCookie(responseHeaders, guestCookieInfo.guestId, request);
  }

  return new Response(readable, {
    status: 200,
    headers: responseHeaders
  });
}
