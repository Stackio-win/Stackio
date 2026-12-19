import {
  apiPostJson,
  formatMoney,
  renderErrorState,
  renderLoadingState,
  showToast
} from "./ui.js";
import { getActiveWalletProvider } from "./wallet.js";

const MICRO_UNIT = 1_000_000n;
const EXPLORER_BASE = "https://robinhoodchain.blockscout.com";

let payload = null;
let selectedGpuKey = null;
let selectedTermDays = 90;
let pendingClientKey = null;
let walletUsdgMicro = undefined;

function newClientKey() {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }
  return `buy_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function formatHours(microHours) {
  if (microHours === null || microHours === undefined) return "unavailable";
  return `${formatMoney(microHours, 6, { prefix: "", minFractionDigits: 0, maxFractionDigits: 2 })} h`;
}

function formatBpsPercent(bps) {
  if (bps === null || bps === undefined) return "unavailable";
  const pct = Number(bps) / 100;
  return `+${pct.toFixed(2).replace(/\.?0+$/, "")}%`;
}

function findSelectedSeries() {
  if (!payload || !selectedGpuKey) return null;
  const list = (payload.series || []).filter((s) => s.gpuKey === selectedGpuKey);
  return (
    list.find((s) => s.termDays === selectedTermDays) ||
    list[0] ||
    null
  );
}

function drawPriceChart(gpu) {
  const panel = document.getElementById("buy-chart-panel");
  const canvas = document.getElementById("gpu-history-canvas");
  const titleEl = document.getElementById("chart-gpu-title");
  const metaEl = document.getElementById("chart-gpu-meta");
  const sourcesEl = document.getElementById("buy-sources-note");
  if (!panel || !canvas || !gpu) return;

  const points = payload?.history?.[gpu.key] || [];
  if (points.length < 2) {
    panel.hidden = true;
    return;
  }

  panel.hidden = false;
  if (titleEl) {
    titleEl.textContent = `${gpu.name} · ${points.length}-day trend`;
  }

  const values = points.map((p) => Number(BigInt(p.priceMicro)) / 1_000_000);
  const lo = Math.min(...values);
  const hi = Math.max(...values);

  if (metaEl) {
    const lowStr = gpu.low30dMicro ? formatMoney(gpu.low30dMicro, 6, { minFractionDigits: 2, maxFractionDigits: 4 }) : "unavailable";
    const highStr = gpu.high30dMicro ? formatMoney(gpu.high30dMicro, 6, { minFractionDigits: 2, maxFractionDigits: 4 }) : "unavailable";
    metaEl.textContent = `Low ${lowStr} · High ${highStr}`;
  }

  if (sourcesEl) {
    const activeSources = (payload.sources || [])
      .filter((s) => s.ok)
      .map((s) => `${s.name} (${s.license}, ${s.date || "latest"})`);
    sourcesEl.textContent = activeSources.length > 0
      ? `Open datasets: ${activeSources.join(" + ")}.`
      : "Price source status unavailable.";
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const cs = getComputedStyle(document.documentElement);
  const forest = cs.getPropertyValue("--forest").trim() || "#144838";
  const muted = cs.getPropertyValue("--muted").trim() || "#5C6B64";
  const lineColor = cs.getPropertyValue("--line").trim() || "#DCD4C2";

  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const padL = 62;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const span = hi - lo || 0.1;
  const y0 = Math.max(0, lo - span * 0.15);
  const y1 = hi + span * 0.15;

  const xOf = (i) => padL + (i / (values.length - 1)) * (w - padL - padR);
  const yOf = (v) => padT + (1 - (v - y0) / (y1 - y0)) * (h - padT - padB);

  ctx.font = "11px monospace";
  ctx.fillStyle = muted;
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1;

  for (const frac of [0.15, 0.5, 0.85]) {
    const val = y0 + (y1 - y0) * frac;
    const y = yOf(val);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillText(`$${val.toFixed(2)}`, 6, y + 4);
  }

  ctx.strokeStyle = forest;
  ctx.lineWidth = 2;
  ctx.beginPath();
  values.forEach((v, i) => {
    const x = xOf(i);
    const y = yOf(v);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  const lastX = xOf(values.length - 1);
  const lastY = yOf(values[values.length - 1]);
  ctx.fillStyle = forest;
  ctx.beginPath();
  ctx.arc(lastX, lastY, 4, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = muted;
  ctx.fillText(points[0].day, padL, h - 8);
  ctx.fillText(points[points.length - 1].day, w - padR - 74, h - 8);
}

function renderGpuButtons() {
  const container = document.getElementById("gpu-seg");
  if (!container || !payload) return;
  container.replaceChildren();

  const buyableGpus = (payload.gpus || []).filter((g) => g.buyable);
  if (buyableGpus.length === 0) {
    const p = document.createElement("p");
    p.className = "small muted";
    p.textContent = "No buyable GPU series configured.";
    container.appendChild(p);
    return;
  }

  if (!buyableGpus.some((g) => g.key === selectedGpuKey)) {
    const preferred = buyableGpus.find((g) => g.key === "h100") || buyableGpus[0];
    selectedGpuKey = preferred.key;
  }

  for (const gpu of buyableGpus) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "seg-btn";
    btn.setAttribute("aria-pressed", String(gpu.key === selectedGpuKey));

    const title = document.createElement("span");
    title.className = "seg-title";
    title.textContent = gpu.name;

    const sub = document.createElement("span");
    sub.className = "seg-sub";
    sub.textContent = gpu.marketMicro
      ? `${formatMoney(gpu.marketMicro, 6, { minFractionDigits: 2, maxFractionDigits: 4 })}/hr`
      : "price unavailable";

    btn.append(title, sub);
    btn.addEventListener("click", () => {
      selectedGpuKey = gpu.key;
      pendingClientKey = null;
      const msgEl = document.getElementById("buy-msg");
      if (msgEl) msgEl.textContent = "";
      renderGpuButtons();
      renderTermButtons();
      renderQuote();
    });
    container.appendChild(btn);
  }
}

function renderTermButtons() {
  const container = document.getElementById("term-seg");
  if (!container || !payload) return;
  container.replaceChildren();

  const matching = (payload.series || []).filter((s) => s.gpuKey === selectedGpuKey);
  if (matching.length === 0) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "seg-btn";
    btn.disabled = true;
    btn.textContent = "No active series";
    container.appendChild(btn);
    return;
  }

  if (!matching.some((s) => s.termDays === selectedTermDays)) {
    selectedTermDays = matching[0].termDays;
  }

  for (const s of matching) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "seg-btn";
    btn.setAttribute("aria-pressed", String(s.termDays === selectedTermDays));

    const title = document.createElement("span");
    title.className = "seg-title";
    title.textContent = `${s.termDays} days`;

    const sub = document.createElement("span");
    sub.className = "seg-sub";
    sub.textContent = `${formatBpsPercent(s.premiumBps)} · ${new Date(s.expiresAt).toLocaleDateString()}`;

    btn.append(title, sub);
    btn.addEventListener("click", () => {
      selectedTermDays = s.termDays;
      pendingClientKey = null;
      const msgEl = document.getElementById("buy-msg");
      if (msgEl) msgEl.textContent = "";
      renderTermButtons();
      renderQuote();
    });
    container.appendChild(btn);
  }
}

function parseInputHours() {
  const input = document.getElementById("buy-hours");
  const raw = (input?.value || "").trim();
  if (!/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= 100_000 ? n : 0;
}

function renderQuote() {
  if (!payload) return;
  const gpu = (payload.gpus || []).find((g) => g.key === selectedGpuKey) || null;
  const series = findSelectedSeries();
  const hours = parseInputHours();

  const hoursErr = document.getElementById("buy-hours-error");
  if (hoursErr) {
    if (hours === 0) {
      hoursErr.textContent = "Enter a whole number of hours between 1 and 100,000.";
      hoursErr.hidden = false;
    } else {
      hoursErr.hidden = true;
    }
  }

  for (const btn of document.querySelectorAll("[data-preset-hours]")) {
    btn.setAttribute("aria-pressed", String(Number(btn.dataset.presetHours) === hours));
  }

  const subtitle = document.getElementById("buy-subtitle");
  if (subtitle && payload.config) {
    subtitle.textContent =
      `Lock today's market median plus a ${Number(payload.config.markupBps) / 100}% markup and a forward premium for longer expiry. Settled in Stackio USDG credit.`;
  }

  const walletUsdgEl = document.getElementById("buy-wallet-usdg");
  if (walletUsdgEl) {
    walletUsdgEl.textContent = !payload.account
      ? "Connect wallet to check USDG"
      : walletUsdgMicro === undefined
        ? "Checking..."
        : walletUsdgMicro === "unavailable" || walletUsdgMicro === null
          ? "unavailable"
          : `${formatMoney(walletUsdgMicro, 6)} USDG`;
  }

  const balEl = document.getElementById("buy-balance");
  if (balEl) {
    balEl.textContent = payload.account
      ? `${formatMoney(payload.account.creditMicro, 6)} USDG`
      : "Connect wallet to see balance";
  }

  const treasuryEl = document.getElementById("q-treasury");
  const payMethod = document.getElementById("buy-pay-method")?.value || "onchain";
  if (treasuryEl) {
    if (payMethod === "credit") {
      treasuryEl.textContent = "Stackio USDG Credit";
      treasuryEl.removeAttribute("href");
    } else if (payload.treasuryAddress) {
      treasuryEl.textContent = `${payload.treasuryAddress.slice(0, 6)}...${payload.treasuryAddress.slice(-4)} (Mainnet)`;
      treasuryEl.href = `${EXPLORER_BASE}/address/${payload.treasuryAddress}`;
    } else {
      treasuryEl.textContent = "unavailable";
      treasuryEl.removeAttribute("href");
    }
  }

  const launchEl = document.getElementById("buy-launch-note");
  if (launchEl) {
    launchEl.hidden = Boolean(payload.chargingEnabled);
  }

  const setText = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };

  setText(
    "q-market",
    gpu?.marketMicro ? `${formatMoney(gpu.marketMicro, 6, { minFractionDigits: 2, maxFractionDigits: 4 })}/hr` : "unavailable"
  );
  setText("q-markup", payload.config ? formatBpsPercent(payload.config.markupBps) : "unavailable");
  setText("q-premium", series ? formatBpsPercent(series.premiumBps) : "unavailable");
  setText(
    "q-ph",
    series?.lockedPriceMicro
      ? `${formatMoney(series.lockedPriceMicro, 6, { minFractionDigits: 2, maxFractionDigits: 4 })}/hr`
      : "unavailable"
  );
  setText("q-token", series ? series.symbol : "unavailable");
  setText(
    "q-cap",
    series
      ? `${formatHours(series.remainingMicroHours)} of ${formatHours(series.capMicroHours)}`
      : "unavailable"
  );
  setText("q-expiry", series ? new Date(series.expiresAt).toLocaleDateString() : "unavailable");

  let canSubmit = false;
  if (series?.lockedPriceMicro && hours > 0) {
    const totalMicro = BigInt(hours) * BigInt(series.lockedPriceMicro);
    setText("q-total", `${formatMoney(totalMicro.toString(), 6)} USDG`);
    const remHours = BigInt(series.remainingMicroHours) / MICRO_UNIT;
    canSubmit =
      Boolean(series.priceFresh) &&
      BigInt(hours) <= remHours &&
      !payload.config?.paused;
  } else {
    setText("q-total", "unavailable");
  }

  const buyBtn = document.getElementById("buy-btn");
  if (buyBtn) {
    buyBtn.disabled = !canSubmit;
    buyBtn.textContent = payload.account ? "Buy hours" : "Connect wallet to buy";
  }

  drawPriceChart(gpu);
}

async function refreshWalletUsdgBalance() {
  if (!payload?.account) {
    walletUsdgMicro = null;
    return;
  }
  const res = await fetch("/api/gpu/wallet-balance", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    walletUsdgMicro = "unavailable";
  } else {
    const data = await res.json().catch(() => null);
    walletUsdgMicro = data?.walletUsdgMicro ?? "unavailable";
  }
  renderQuote();
}

function applyPayload(data) {
  payload = data;
  const stateEl = document.getElementById("buy-state");
  const gridEl = document.getElementById("buy-grid");
  if (stateEl) stateEl.hidden = true;
  if (gridEl) gridEl.hidden = false;

  const urlGpu = new URLSearchParams(window.location.search).get("gpu");
  if (urlGpu && (payload.gpus || []).some((g) => g.key === urlGpu && g.buyable)) {
    selectedGpuKey = urlGpu;
  }

  renderGpuButtons();
  renderTermButtons();
  renderQuote();
}

async function loadOverview() {
  const stateEl = document.getElementById("buy-state");
  const gridEl = document.getElementById("buy-grid");

  try {
    const cached = JSON.parse(window.sessionStorage.getItem("stackio_gpu_prices") || "null");
    if (!payload && cached && Date.now() - cached.t < 45_000 && cached.data) {
      applyPayload(cached.data);
    }
  } catch {
    // Ignore storage errors.
  }

  if (!payload && stateEl) {
    renderLoadingState(stateEl, 3);
    stateEl.hidden = false;
  }

  const res = await fetch("/api/gpu/prices", { credentials: "same-origin" }).catch(() => null);
  if (!res || (!res.ok && res.status !== 503)) {
    if (!payload) {
      if (gridEl) gridEl.hidden = true;
      if (stateEl) {
        renderErrorState(
          stateEl,
          res ? `GPU pricing returned HTTP ${res.status}.` : "Network error loading GPU prices.",
          loadOverview
        );
        stateEl.hidden = false;
      }
    }
    return;
  }

  const fresh = await res.json();
  try {
    window.sessionStorage.setItem("stackio_gpu_prices", JSON.stringify({ t: Date.now(), data: fresh }));
  } catch {
    // Ignore storage errors.
  }
  applyPayload(fresh);
  if (fresh.account) {
    refreshWalletUsdgBalance();
  }
}

async function waitForOrderConfirm(orderId, txHash, msgEl) {
  for (let i = 0; i < 60; i += 1) {
    const out = await apiPostJson("/api/gpu/buy/confirm", { orderId, txHash });
    if (out.confirmed) {
      return out;
    }
    if (msgEl) {
      msgEl.textContent = `Waiting for Robinhood Chain confirmation (${txHash.slice(0, 10)}...)...`;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 2000));
  }
  throw new Error(`Transaction submitted (${txHash}) but confirmation timed out; reload shortly.`);
}

function renderConfirmedMessage(msgEl, hours, symbol, costMicro, txHash) {
  if (!msgEl) return;
  msgEl.replaceChildren();
  const span = document.createElement("span");
  span.textContent = `Confirmed on mainnet: bought ${hours} h of ${symbol} for ${formatMoney(costMicro, 6)} USDG. `;
  msgEl.appendChild(span);
  if (txHash) {
    const link = document.createElement("a");
    link.href = `${EXPLORER_BASE}/tx/${txHash}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "View tx on Blockscout";
    msgEl.appendChild(link);
  }
}

async function submitBuy() {
  if (!payload) return;
  if (!payload.account) {
    document.querySelector("[data-connect-open]")?.click();
    return;
  }

  const series = findSelectedSeries();
  const hours = parseInputHours();
  const payMethod = document.getElementById("buy-pay-method")?.value || "onchain";
  const msgEl = document.getElementById("buy-msg");
  const btn = document.getElementById("buy-btn");
  if (!series || hours <= 0 || !btn) return;

  if (!pendingClientKey) {
    pendingClientKey = newClientKey();
  }

  btn.disabled = true;

  if (payMethod === "credit") {
    if (msgEl) msgEl.textContent = "Submitting order...";
    try {
      const out = await apiPostJson("/api/gpu/buy", {
        seriesId: series.id,
        hours,
        clientKey: pendingClientKey
      });
      pendingClientKey = null;
      if (msgEl) {
        msgEl.textContent = `Purchased ${hours} h of ${out.lot.symbol} for ${formatMoney(out.costMicro, 6)} USDG credit. Available in My Hours.`;
      }
      showToast(`Locked ${hours} h of ${out.lot.symbol}`);
      await loadOverview();
    } catch (err) {
      if (err.status !== 500) {
        pendingClientKey = null;
      }
      if (msgEl) {
        msgEl.replaceChildren();
        const text = document.createElement("span");
        if (err.status === 402 && err.data?.requiredMicro !== undefined) {
          text.textContent =
            `${err.message} (have ${formatMoney(err.data.availableMicro, 6)}, need ${formatMoney(err.data.requiredMicro, 6)}). `;
          const link = document.createElement("a");
          link.href = "/topup";
          link.textContent = "Top up USDG";
          msgEl.append(text, link);
        } else {
          msgEl.textContent = err.message;
        }
      }
      showToast(err.message, true);
    } finally {
      renderQuote();
    }
    return;
  }

  let quotedOrderId = null;
  let txSent = false;
  try {
    if (msgEl) msgEl.textContent = "Checking wallet and network (Robinhood Chain Mainnet)...";
    const provider = await getActiveWalletProvider(payload.account.address, payload.chain);

    if (msgEl) msgEl.textContent = "Preparing USDG transfer quote...";
    const quote = await apiPostJson("/api/gpu/buy/quote", {
      seriesId: series.id,
      hours,
      clientKey: pendingClientKey
    });
    quotedOrderId = quote.orderId;

    if (msgEl) {
      msgEl.textContent = `Confirm ${formatMoney(quote.costMicro, 6)} USDG mainnet transfer in your wallet...`;
    }
    const txHash = await provider.request({
      method: "eth_sendTransaction",
      params: [
        {
          from: quote.tx.from,
          to: quote.tx.to,
          data: quote.tx.data
        }
      ]
    });
    txSent = true;

    if (msgEl) {
      msgEl.textContent = `Transaction sent (${txHash.slice(0, 10)}...). Waiting for confirmation...`;
    }
    const confirmed = await waitForOrderConfirm(quote.orderId, txHash, msgEl);
    pendingClientKey = null;
    renderConfirmedMessage(msgEl, hours, confirmed.lot.symbol, confirmed.costMicro, txHash);
    showToast(`Confirmed ${hours} h of ${confirmed.lot.symbol} on mainnet`);
    await loadOverview();
  } catch (err) {
    if (quotedOrderId && !txSent) {
      await apiPostJson("/api/gpu/buy/cancel", { orderId: quotedOrderId }).catch(() => {});
    }
    pendingClientKey = null;
    const text =
      err?.code === 4001 || /rejected|denied/i.test(err?.message || "")
        ? "Transaction cancelled in your wallet."
        : err?.message || "Transaction failed";
    if (msgEl) msgEl.textContent = text;
    showToast(text, true);
  } finally {
    renderQuote();
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const hoursInput = document.getElementById("buy-hours");
  hoursInput?.addEventListener("input", () => {
    pendingClientKey = null;
    renderQuote();
  });

  for (const preset of document.querySelectorAll("[data-preset-hours]")) {
    preset.addEventListener("click", () => {
      if (hoursInput) {
        hoursInput.value = preset.dataset.presetHours || "10";
        pendingClientKey = null;
        renderQuote();
      }
    });
  }

  document.getElementById("buy-pay-method")?.addEventListener("change", () => {
    pendingClientKey = null;
    const msgEl = document.getElementById("buy-msg");
    if (msgEl) msgEl.textContent = "";
    renderQuote();
  });

  document.getElementById("buy-btn")?.addEventListener("click", submitBuy);
  loadOverview();
});
