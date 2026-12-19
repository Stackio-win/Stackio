import {
  formatMoney,
  getCsrfToken,
  renderEmptyState,
  renderErrorState,
  renderLoadingState,
  showToast
} from "./ui.js";

const thread = [];
let availableModels = [];
let initialBalanceMicro = null;
let isAuthenticated = false;
let activeAbortController = null;

function buildCodeBlock(lang, codeText) {
  const wrap = document.createElement("div");
  wrap.className = "code-wrap";

  const bar = document.createElement("div");
  bar.className = "code-copy-bar";

  const langLabel = document.createElement("span");
  langLabel.className = "mono small muted";
  langLabel.textContent = lang || "code";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn btn-ghost";
  copyBtn.textContent = "Copy";
  copyBtn.setAttribute("data-copy-text", codeText);

  bar.append(langLabel, copyBtn);

  const pre = document.createElement("pre");
  pre.className = "code-block";
  const code = document.createElement("code");
  code.textContent = codeText;
  pre.appendChild(code);

  wrap.append(bar, pre);
  return wrap;
}

function renderAssistantContent(bodyEl, text, isStreaming) {
  bodyEl.replaceChildren();
  const segments = String(text || "").split("```");
  for (let i = 0; i < segments.length; i += 1) {
    const part = segments[i];
    if (i % 2 === 1) {
      const nl = part.indexOf("\n");
      const lang = nl !== -1 ? part.slice(0, nl).trim() : "";
      const code = nl !== -1 ? part.slice(nl + 1).replace(/\n$/, "") : part;
      bodyEl.appendChild(buildCodeBlock(lang, code));
    } else if (part) {
      bodyEl.appendChild(document.createTextNode(part));
    }
  }
  if (isStreaming) {
    const caret = document.createElement("span");
    caret.className = "prompt-caret";
    caret.setAttribute("aria-hidden", "true");
    bodyEl.appendChild(caret);
  }
}

function scrollStreamToBottom() {
  const scrollBox = document.getElementById("chat-stream-scroll");
  if (scrollBox) {
    scrollBox.scrollTop = scrollBox.scrollHeight;
  }
}

function appendMessageElement(role, initialText) {
  const container = document.getElementById("chat-thread");
  const article = document.createElement("article");
  article.className = role === "user" ? "msg msg-user" : "msg";

  const label = document.createElement("span");
  label.className = "msg-role";
  label.textContent = role === "user" ? "YOU" : "MODEL";

  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = initialText;

  article.append(label, body);
  container.appendChild(article);
  scrollStreamToBottom();
  return { article, body };
}

function updateMeterDisplay({ costMicro = 0, inputTokens = 0, outputTokens = 0 } = {}) {
  const costEl = document.getElementById("meter-cost");
  const tokensEl = document.getElementById("meter-tokens");
  const balanceEl = document.getElementById("meter-balance");

  if (costEl) {
    costEl.textContent = formatMoney(costMicro, 6, { minFractionDigits: 4, maxFractionDigits: 6 });
  }
  if (tokensEl) {
    tokensEl.textContent = `${inputTokens} in / ${outputTokens} out`;
  }
  if (balanceEl && isAuthenticated) {
    if (initialBalanceMicro === "unavailable" || initialBalanceMicro === null) {
      balanceEl.textContent = "unavailable";
    } else {
      const remaining = BigInt(initialBalanceMicro) - BigInt(costMicro);
      balanceEl.textContent = formatMoney(remaining > 0n ? remaining : 0n, 6);
    }
  }
}

function showGuestExhausted(message) {
  const form = document.getElementById("chat-form");
  const guestPanel = document.getElementById("guest-limit-panel");
  const guestPanelText = document.getElementById("guest-limit-copy");
  if (guestPanel && form) {
    form.hidden = true;
    guestPanel.hidden = false;
    if (guestPanelText && message) {
      guestPanelText.textContent = message;
    }
    return true;
  }
  return false;
}

async function refreshAccountState() {
  const res = await fetch("/api/account", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    return;
  }
  const data = await res.json();
  isAuthenticated = Boolean(data.authenticated);
  initialBalanceMicro = data.availableMicro ?? data.balanceMicro ?? null;

  const balanceEl = document.getElementById("meter-balance");
  const guestNote = document.getElementById("guest-status");
  const form = document.getElementById("chat-form");
  const guestPanel = document.getElementById("guest-limit-panel");

  if (isAuthenticated) {
    if (balanceEl) {
      balanceEl.textContent = formatMoney(initialBalanceMicro, 6);
    }
    if (guestNote) {
      guestNote.hidden = true;
    }
    if (guestPanel) {
      guestPanel.hidden = true;
    }
    if (form) {
      form.hidden = false;
    }
  } else {
    if (balanceEl) {
      balanceEl.textContent = "Guest mode";
    }
    if (guestNote && data.guest) {
      guestNote.hidden = false;
      const rem = data.guest.remaining;
      if (rem === "unavailable") {
        guestNote.className = "badge badge-warn";
        guestNote.textContent = "Guest quota unavailable";
      } else {
        const num = Number(rem);
        guestNote.className =
          num === 0 ? "badge badge-bad" : num <= 2 ? "badge badge-warn" : "badge badge-neutral";
        guestNote.textContent = `Guest: ${num} free left`;
        if (num <= 0) {
          showGuestExhausted("Your free guest messages are used up. Connect a wallet to continue.");
        }
      }
    }
  }
}

async function loadModels() {
  const select = document.getElementById("chat-model");
  const stateBox = document.getElementById("chat-model-state");
  const sendBtn = document.getElementById("chat-send");

  if (stateBox) {
    renderLoadingState(stateBox, 2);
    stateBox.hidden = false;
  }

  const res = await fetch("/api/models", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    if (stateBox) {
      renderErrorState(
        stateBox,
        res ? `Failed to load models (HTTP ${res.status}).` : "Network error loading models.",
        loadModels
      );
      stateBox.hidden = false;
    }
    if (sendBtn) sendBtn.disabled = true;
    return;
  }

  const data = await res.json();
  availableModels = data.models || [];
  select.replaceChildren();

  if (availableModels.length === 0) {
    if (stateBox) {
      renderEmptyState(stateBox, "No models are synced in the catalogue yet.", "View Models", "/models");
      stateBox.hidden = false;
    }
    if (sendBtn) sendBtn.disabled = true;
    return;
  }

  if (stateBox) {
    stateBox.hidden = true;
  }
  if (sendBtn) sendBtn.disabled = false;

  const requestedModel = new URLSearchParams(window.location.search).get("model");
  for (const m of availableModels) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.name} (${m.tier} — in ${formatMoney(m.inMicro, 6)}/1M)`;
    if (!isAuthenticated && m.tier !== "free") {
      opt.textContent += " [wallet required]";
    }
    select.appendChild(opt);
  }

  if (requestedModel && availableModels.some((m) => m.id === requestedModel)) {
    select.value = requestedModel;
  }
}

function autoResizeInput(textarea) {
  if (!textarea) return;
  textarea.style.height = "auto";
  const maxPx = 156;
  textarea.style.height = `${Math.min(textarea.scrollHeight, maxPx)}px`;
}

async function sendMessage(event) {
  event.preventDefault();
  const input = document.getElementById("chat-input");
  const sendBtn = document.getElementById("chat-send");
  const stopBtn = document.getElementById("chat-stop");
  const select = document.getElementById("chat-model");
  const promptBox = document.getElementById("chat-prompt-notice");
  const insufBox = document.getElementById("chat-insufficient-panel");
  const insufCopy = document.getElementById("chat-insufficient-copy");

  const content = input.value.trim();
  const model = select.value;
  if (!content || !model || activeAbortController) {
    return;
  }

  if (promptBox) promptBox.hidden = true;
  if (insufBox) insufBox.hidden = true;
  sendBtn.disabled = true;
  input.disabled = true;
  input.value = "";
  autoResizeInput(input);

  thread.push({ role: "user", content });
  appendMessageElement("user", content);
  const { article: assistantArticle, body: assistantBody } = appendMessageElement("assistant", "");
  renderAssistantContent(assistantBody, "", true);

  activeAbortController = new AbortController();
  if (stopBtn) {
    stopBtn.hidden = false;
    stopBtn.disabled = false;
  }

  let replyText = "";
  let lastStackio = null;
  let wasAborted = false;

  try {
    const csrf = await getCsrfToken();
    const res = await fetch("/api/chat", {
      method: "POST",
      credentials: "same-origin",
      signal: activeAbortController.signal,
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrf
      },
      body: JSON.stringify({ model, messages: thread })
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      thread.pop();
      assistantArticle.remove();

      if (errData.next === "connect_wallet") {
        const msg = errData.message || "Guest limit reached. Connect a wallet to continue.";
        if (!showGuestExhausted(msg) && promptBox) {
          promptBox.textContent = msg;
          promptBox.hidden = false;
        }
      } else if (
        res.status === 402 &&
        errData.requiredMicro !== undefined &&
        errData.availableMicro !== undefined &&
        insufBox &&
        insufCopy
      ) {
        const req = BigInt(errData.requiredMicro);
        const avail = BigInt(errData.availableMicro);
        const shortfall = req > avail ? req - avail : 0n;
        insufCopy.textContent = `Available balance (${formatMoney(avail, 6)}) does not cover the estimated hold (${formatMoney(req, 6)}). Shortfall: ${formatMoney(shortfall, 6)}.`;
        insufBox.hidden = false;
      } else if (res.status === 402 && promptBox) {
        promptBox.textContent = errData.error || errData.message || "Insufficient credit.";
        promptBox.hidden = false;
      } else {
        showToast(errData.error || `Chat failed (${res.status})`, true);
      }
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) {
          continue;
        }
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") {
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        const delta = parsed.choices?.[0]?.delta?.content;
        if (typeof delta === "string") {
          replyText += delta;
          renderAssistantContent(assistantBody, replyText, true);
          scrollStreamToBottom();
        }
        if (parsed.stackio) {
          lastStackio = parsed.stackio;
          updateMeterDisplay({
            costMicro: parsed.stackio.cost_micro,
            inputTokens: parsed.stackio.input_tokens,
            outputTokens: parsed.stackio.output_tokens
          });
        }
      }
    }
  } catch (err) {
    if (err?.name === "AbortError") {
      wasAborted = true;
    } else {
      showToast(err.message, true);
    }
  } finally {
    activeAbortController = null;
    if (stopBtn) {
      stopBtn.hidden = true;
    }
    renderAssistantContent(assistantBody, replyText, false);
    if (replyText) {
      thread.push({ role: "assistant", content: replyText });
    }
    if (wasAborted) {
      const meta = document.createElement("div");
      meta.className = "msg-meta";
      if (lastStackio && lastStackio.cost_micro !== undefined) {
        meta.textContent = `Stream stopped. Partial charge: ${formatMoney(lastStackio.cost_micro, 6, { minFractionDigits: 4, maxFractionDigits: 6 })} (${lastStackio.input_tokens} in / ${lastStackio.output_tokens} out; remaining hold settles automatically).`;
      } else {
        meta.textContent =
          "Stream stopped before usage telemetry arrived. The hold settles automatically on delivered tokens.";
      }
      assistantArticle.appendChild(meta);
    }
    sendBtn.disabled = false;
    input.disabled = false;
    await refreshAccountState();
    input.focus();
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  await refreshAccountState();
  await loadModels();

  const form = document.getElementById("chat-form");
  const input = document.getElementById("chat-input");
  const stopBtn = document.getElementById("chat-stop");

  form?.addEventListener("submit", sendMessage);

  input?.addEventListener("input", () => autoResizeInput(input));
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form?.requestSubmit();
    }
  });

  stopBtn?.addEventListener("click", () => {
    if (activeAbortController) {
      stopBtn.disabled = true;
      activeAbortController.abort();
    }
  });
});
