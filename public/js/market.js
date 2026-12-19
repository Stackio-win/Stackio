import {
  apiPostJson,
  formatMoney,
  renderErrorState,
  renderLoadingState,
  showToast
} from "./ui.js";
import { getActiveWalletProvider } from "./wallet.js";

const EXPLORER_BASE = "https://robinhoodchain.blockscout.com";
let marketData = null;
let listClientKey = null;

function newClientKey(prefix) {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function formatHours(microHours) {
  if (microHours === null || microHours === undefined) return "unavailable";
  return formatMoney(microHours, 6, { prefix: "", minFractionDigits: 2, maxFractionDigits: 2 });
}

function formatUsd(micro) {
  if (micro === null || micro === undefined) return "unavailable";
  return formatMoney(micro, 6, { minFractionDigits: 2, maxFractionDigits: 4 });
}

function getSeriesBalanceMicro(seriesId) {
  const b = marketData?.balancesBySeries?.[String(seriesId)];
  return b ? b.availableMicroHours : "0";
}

function populateGpuFilter() {
  const select = document.getElementById("mk-gpu-filter");
  if (!select || !marketData) return;
  const keep = select.value;
  select.replaceChildren();

  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All GPUs";
  select.appendChild(allOpt);

  for (const gpu of marketData.gpus || []) {
    const opt = document.createElement("option");
    opt.value = gpu.key;
    opt.textContent = gpu.name;
    select.appendChild(opt);
  }
  if (keep) select.value = keep;
}

function renderListForm() {
  const select = document.getElementById("mk-series");
  const listBtn = document.getElementById("mk-list");
  if (!select || !marketData) return;

  const urlSeries = new URLSearchParams(window.location.search).get("series");
  const keep = select.value || urlSeries || "";
  select.replaceChildren();

  const activeSeries = marketData.series || [];
  if (activeSeries.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No open series";
    select.appendChild(opt);
    if (listBtn) listBtn.disabled = true;
    return;
  }

  for (const s of activeSeries) {
    const opt = document.createElement("option");
    opt.value = String(s.id);
    const heldStr = marketData.account ? ` · you hold ${formatHours(getSeriesBalanceMicro(s.id))} h` : "";
    opt.textContent = `${s.symbol} · ${s.gpuName}${heldStr}`;
    select.appendChild(opt);
  }

  if (keep && activeSeries.some((s) => String(s.id) === keep)) {
    select.value = keep;
  }
  if (listBtn) {
    listBtn.disabled = Boolean(marketData.config?.paused);
  }
  updateFormHint();
}

function updateFormHint() {
  const select = document.getElementById("mk-series");
  const hintEl = document.getElementById("mk-hint");
  const priceInput = document.getElementById("mk-price");
  if (!select || !hintEl || !marketData) return;

  const seriesId = Number(select.value);
  const series = (marketData.series || []).find((s) => s.id === seriesId);
  if (!series) {
    hintEl.textContent = "Pick an active series.";
    return;
  }

  const parts = [];
  if (series.lockedPriceMicro) {
    parts.push(`New hours of ${series.symbol} cost ${formatUsd(series.lockedPriceMicro)} / hr today.`);
    if (priceInput && !priceInput.value) {
      priceInput.placeholder = `e.g. ${formatMoney(series.lockedPriceMicro, 6, { prefix: "", minFractionDigits: 3, maxFractionDigits: 4 })}`;
    }
  } else {
    parts.push(`Mint quote for ${series.symbol} is unavailable right now.`);
  }

  if (marketData.account) {
    parts.push(`You hold ${formatHours(getSeriesBalanceMicro(series.id))} h available to list.`);
  } else {
    parts.push("Connect a wallet to list your hours.");
  }

  if (marketData.config?.paused) {
    parts.push("The market is paused: listing and buying are disabled; cancelling still works.");
  }

  hintEl.textContent = parts.join(" ");
}

function renderListings() {
  const tbody = document.getElementById("mk-rows");
  const onlyMine = Boolean(document.getElementById("mk-onlymine")?.checked);
  const gpuFilter = document.getElementById("mk-gpu-filter")?.value || "";
  const footEl = document.getElementById("mk-foot");
  if (!tbody || !marketData) return;

  if (footEl) {
    const feeBps = Number(marketData.config?.marketFeeBps || 0);
    footEl.textContent =
      `"vs mint" compares a listing with today's price for new hours of the same series. ` +
      (feeBps > 0 ? `Market fee: ${(feeBps / 100).toFixed(2).replace(/\.?0+$/, "")}% paid by the seller.` : "No market fee.");
  }

  const rows = (marketData.listings || []).filter((l) => {
    if (onlyMine && !l.isMine) return false;
    if (!onlyMine && l.expired) return false;
    if (gpuFilter && l.gpuKey !== gpuFilter) return false;
    return true;
  });

  tbody.replaceChildren();
  if (rows.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "muted small";
    td.textContent = onlyMine
      ? (marketData.account ? "You have no open listings." : "Connect a wallet to filter your listings.")
      : "No hours listed yet. Be the first to list.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const l of rows) {
    const tr = document.createElement("tr");

    const tdSeries = document.createElement("td");
    tdSeries.setAttribute("data-label", "Series");
    const sym = document.createElement("strong");
    sym.className = "mono";
    sym.textContent = l.symbol;
    const gpuSub = document.createElement("div");
    gpuSub.className = "small muted";
    gpuSub.textContent = `${l.gpuName} · ${l.isMine ? "Yours" : l.sellerLabel}`;
    tdSeries.append(sym, gpuSub);

    const tdHours = document.createElement("td");
    tdHours.setAttribute("data-label", "Hours");
    tdHours.className = "num mono";
    tdHours.textContent = `${formatHours(l.remainingMicroHours)} h`;

    const tdPrice = document.createElement("td");
    tdPrice.setAttribute("data-label", "Price / hr");
    tdPrice.className = "num mono";
    tdPrice.textContent = formatUsd(l.priceMicro);

    const tdVs = document.createElement("td");
    tdVs.setAttribute("data-label", "vs mint");
    tdVs.className = "num mono";
    if (l.vsMintBps === null || l.vsMintBps === undefined) {
      tdVs.textContent = "unavailable";
    } else {
      const pct = (l.vsMintBps / 100).toFixed(1);
      tdVs.textContent = `${l.vsMintBps > 0 ? "+" : ""}${pct}%`;
      tdVs.classList.add(l.vsMintBps <= 0 ? "mk-up" : "mk-down");
    }

    const tdExp = document.createElement("td");
    tdExp.setAttribute("data-label", "Expires");
    tdExp.className = "mono small";
    tdExp.textContent = l.expired ? "Expired" : new Date(l.expiresAt).toLocaleDateString();

    const tdAct = document.createElement("td");
    tdAct.setAttribute("data-label", "Buy");
    tdAct.className = "num";
    const wrap = document.createElement("div");
    wrap.className = "mk-buy-cell";

    if (l.isMine) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-ghost";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => handleCancelListing(l.id, cancelBtn));
      wrap.appendChild(cancelBtn);
    } else if (!l.expired) {
      const qtyInput = document.createElement("input");
      qtyInput.type = "number";
      qtyInput.min = "0.01";
      qtyInput.step = "0.01";
      qtyInput.className = "field mk-qty-input";
      qtyInput.value = formatMoney(l.remainingMicroHours, 6, { prefix: "", minFractionDigits: 2, maxFractionDigits: 2 });
      qtyInput.setAttribute("aria-label", `Hours to buy from listing ${l.id}`);

      const buyBtn = document.createElement("button");
      buyBtn.type = "button";
      buyBtn.className = "btn btn-primary";
      buyBtn.textContent = "Buy";
      buyBtn.disabled = Boolean(marketData.config?.paused);
      buyBtn.addEventListener("click", () => handleBuyListing(l, qtyInput.value, buyBtn));
      wrap.append(qtyInput, buyBtn);
    } else {
      const expSpan = document.createElement("span");
      expSpan.className = "badge badge-neutral";
      expSpan.textContent = "Expired";
      wrap.appendChild(expSpan);
    }

    tdAct.appendChild(wrap);
    tr.append(tdSeries, tdHours, tdPrice, tdVs, tdExp, tdAct);
    tbody.appendChild(tr);
  }
}

function renderTrades() {
  const panel = document.getElementById("mk-trades-panel");
  const tbody = document.getElementById("mk-trades-rows");
  if (!panel || !tbody || !marketData) return;

  const trades = marketData.trades || [];
  if (!marketData.account || trades.length === 0) {
    panel.hidden = true;
    return;
  }

  panel.hidden = false;
  tbody.replaceChildren();
  for (const t of trades) {
    const tr = document.createElement("tr");

    const tdTime = document.createElement("td");
    tdTime.setAttribute("data-label", "Time");
    tdTime.className = "mono small";
    tdTime.textContent = new Date(t.createdAt).toLocaleString();

    const tdSide = document.createElement("td");
    tdSide.setAttribute("data-label", "Side");
    const badge = document.createElement("span");
    badge.className = t.side === "buy" ? "badge badge-good" : "badge badge-neutral";
    badge.textContent = t.side.toUpperCase();
    tdSide.appendChild(badge);

    const tdSeries = document.createElement("td");
    tdSeries.setAttribute("data-label", "Series");
    tdSeries.className = "mono";
    tdSeries.textContent = t.symbol;

    const tdHours = document.createElement("td");
    tdHours.setAttribute("data-label", "Hours");
    tdHours.className = "num mono";
    tdHours.textContent = `${formatHours(t.hoursMicro)} h`;

    const tdPrice = document.createElement("td");
    tdPrice.setAttribute("data-label", "Price / hr");
    tdPrice.className = "num mono";
    tdPrice.textContent = formatUsd(t.priceMicro);

    const tdTotal = document.createElement("td");
    tdTotal.setAttribute("data-label", "Total");
    tdTotal.className = "num mono";
    tdTotal.textContent = formatMoney(t.side === "buy" ? t.costMicro : t.proceedsMicro, 6);

    const tdSettle = document.createElement("td");
    tdSettle.setAttribute("data-label", "Settlement");
    tdSettle.className = "mono small";
    if (t.paymentMethod === "onchain_usdg" && t.txHash) {
      const link = document.createElement("a");
      link.href = `${EXPLORER_BASE}/tx/${t.txHash}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = `${t.txHash.slice(0, 8)}...`;
      tdSettle.appendChild(link);
    } else {
      tdSettle.textContent = "Credit";
    }

    tr.append(tdTime, tdSide, tdSeries, tdHours, tdPrice, tdTotal, tdSettle);
    tbody.appendChild(tr);
  }
}

function renderBoard() {
  const tbody = document.getElementById("market-table");
  const updatedEl = document.getElementById("mk-board-updated");
  const noteEl = document.getElementById("mk-board-note");
  if (!tbody || !marketData) return;

  if (updatedEl) {
    updatedEl.textContent = marketData.lastSuccessAt
      ? `Prices updated ${new Date(marketData.lastSuccessAt).toLocaleString()}`
      : "Price feed not yet synced";
  }

  if (noteEl && marketData.config) {
    const expPct = (Number(marketData.config.expiryFeeBps) / 100).toFixed(1).replace(/\.0$/, "");
    noteEl.textContent =
      `Expiry floor is the most an hour can swap back for at expiry at today's price: market minus ${expPct}%, capped at what was paid before markup.`;
  }

  tbody.replaceChildren();
  const seriesList = marketData.series || [];
  const trackedOnlyGpus = (marketData.gpus || []).filter((g) => !g.buyable);

  for (const s of seriesList) {
    const tr = document.createElement("tr");

    const tdSym = document.createElement("td");
    tdSym.setAttribute("data-label", "Series / GPU");
    const strong = document.createElement("strong");
    strong.className = "mono";
    strong.textContent = s.symbol;
    const sub = document.createElement("div");
    sub.className = "small muted";
    sub.textContent = s.gpuName;
    tdSym.append(strong, sub);

    const tdExp = document.createElement("td");
    tdExp.setAttribute("data-label", "Expiry");
    tdExp.className = "mono small";
    tdExp.textContent = `${new Date(s.expiresAt).toLocaleDateString()} (${s.termDays}d)`;

    const tdMkt = document.createElement("td");
    tdMkt.setAttribute("data-label", "Market today");
    tdMkt.className = "num mono";
    tdMkt.textContent = formatUsd(s.marketMicro);

    const tdMint = document.createElement("td");
    tdMint.setAttribute("data-label", "Mint price");
    tdMint.className = "num mono";
    tdMint.textContent = formatUsd(s.lockedPriceMicro);

    const tdFloor = document.createElement("td");
    tdFloor.setAttribute("data-label", "Expiry floor");
    tdFloor.className = "num mono";
    tdFloor.textContent = formatUsd(s.expiryFloorMicro);

    const gpuInfo = (marketData.gpus || []).find((g) => g.key === s.gpuKey);
    const tdProv = document.createElement("td");
    tdProv.setAttribute("data-label", "Providers");
    tdProv.className = "num mono";
    tdProv.textContent = gpuInfo?.providers != null ? String(gpuInfo.providers) : "unavailable";

    const tdAct = document.createElement("td");
    tdAct.setAttribute("data-label", "Action");
    tdAct.className = "num";
    const link = document.createElement("a");
    link.className = "btn btn-ghost";
    link.href = `/buy?gpu=${encodeURIComponent(s.gpuKey)}`;
    link.textContent = "Lock";
    tdAct.appendChild(link);

    tr.append(tdSym, tdExp, tdMkt, tdMint, tdFloor, tdProv, tdAct);
    tbody.appendChild(tr);
  }

  for (const g of trackedOnlyGpus) {
    const tr = document.createElement("tr");

    const tdSym = document.createElement("td");
    tdSym.setAttribute("data-label", "Series / GPU");
    const strong = document.createElement("strong");
    strong.textContent = g.name;
    const sub = document.createElement("div");
    sub.className = "small muted";
    sub.textContent = g.blurb;
    tdSym.append(strong, sub);

    const tdExp = document.createElement("td");
    tdExp.setAttribute("data-label", "Expiry");
    tdExp.className = "small muted";
    tdExp.textContent = "Not open yet";

    const tdMkt = document.createElement("td");
    tdMkt.setAttribute("data-label", "Market today");
    tdMkt.className = "num mono";
    tdMkt.textContent = formatUsd(g.marketMicro);

    const tdMint = document.createElement("td");
    tdMint.setAttribute("data-label", "Mint price");
    tdMint.className = "num mono muted";
    tdMint.textContent = "—";

    const tdFloor = document.createElement("td");
    tdFloor.setAttribute("data-label", "Expiry floor");
    tdFloor.className = "num mono";
    tdFloor.textContent = formatUsd(g.expiryFloorMicro);

    const tdProv = document.createElement("td");
    tdProv.setAttribute("data-label", "Providers");
    tdProv.className = "num mono";
    tdProv.textContent = g.providers != null ? String(g.providers) : "unavailable";

    const tdAct = document.createElement("td");
    tdAct.setAttribute("data-label", "Action");
    tdAct.className = "num";
    const badge = document.createElement("span");
    badge.className = "badge badge-neutral";
    badge.textContent = "Tracked";
    tdAct.appendChild(badge);

    tr.append(tdSym, tdExp, tdMkt, tdMint, tdFloor, tdProv, tdAct);
    tbody.appendChild(tr);
  }
}

async function handleCreateListing(event) {
  event.preventDefault();
  if (!marketData) return;
  if (!marketData.account) {
    document.querySelector("[data-connect-open]")?.click();
    return;
  }

  const seriesId = Number(document.getElementById("mk-series")?.value);
  const hours = (document.getElementById("mk-hours")?.value || "").trim();
  const priceUsd = (document.getElementById("mk-price")?.value || "").trim();
  const msgEl = document.getElementById("mk-list-msg");
  const btn = document.getElementById("mk-list");

  if (!seriesId || !hours || !priceUsd) {
    if (msgEl) msgEl.textContent = "Select a series, hours to sell, and price per hour.";
    return;
  }

  if (!listClientKey) {
    listClientKey = newClientKey("list");
  }
  if (btn) btn.disabled = true;
  if (msgEl) msgEl.textContent = "Submitting listing...";

  try {
    const out = await apiPostJson("/api/gpu/market/list", {
      seriesId,
      hours,
      priceUsd,
      clientKey: listClientKey
    });
    listClientKey = null;
    document.getElementById("mk-hours").value = "";
    if (msgEl) {
      msgEl.textContent = `Listed ${formatHours(out.listing.totalMicroHours)} h of ${out.listing.symbol} at ${formatUsd(out.listing.priceMicro)}/hr.`;
    }
    showToast(`Listed ${out.listing.symbol} on market`);
    await loadMarket();
  } catch (err) {
    if (err.status !== 500) listClientKey = null;
    if (msgEl) msgEl.textContent = err.message;
    showToast(err.message, true);
  } finally {
    if (btn) btn.disabled = Boolean(marketData.config?.paused);
  }
}

async function waitForMarketConfirm(orderId, txHash, msgEl) {
  for (let i = 0; i < 60; i += 1) {
    const out = await apiPostJson("/api/gpu/market/confirm", { orderId, txHash });
    if (out.confirmed) {
      return out;
    }
    if (msgEl) {
      msgEl.textContent = `Waiting for Robinhood Chain confirmation (${txHash.slice(0, 10)}...)...`;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 2000));
  }
  throw new Error(`Transaction sent (${txHash}) but confirmation timed out; reload shortly.`);
}

async function handleBuyListing(listing, hoursInputValue, btn) {
  if (!marketData?.account) {
    document.querySelector("[data-connect-open]")?.click();
    return;
  }
  const msgEl = document.getElementById("mk-buy-msg");
  const payMethod = document.getElementById("mk-pay-method")?.value || "onchain";
  const hoursStr = String(hoursInputValue || "").trim();
  if (!hoursStr || Number(hoursStr) <= 0) {
    if (msgEl) msgEl.textContent = "Enter how many hours to buy (min 0.01).";
    return;
  }

  btn.disabled = true;

  if (payMethod === "credit") {
    if (msgEl) msgEl.textContent = "Settling trade...";
    try {
      const out = await apiPostJson("/api/gpu/market/buy", {
        listingId: listing.id,
        hours: hoursStr,
        clientKey: newClientKey("trade")
      });
      if (msgEl) {
        msgEl.textContent = `Bought ${formatHours(out.trade.hoursMicro)} h of ${listing.symbol} for ${formatMoney(out.trade.costMicro, 6)} USDG credit.`;
      }
      showToast(`Bought ${formatHours(out.trade.hoursMicro)} h of ${listing.symbol}`);
      await loadMarket();
    } catch (err) {
      if (msgEl) {
        msgEl.replaceChildren();
        if (err.status === 402 && err.data?.requiredMicro !== undefined) {
          const text = document.createElement("span");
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
      btn.disabled = false;
    }
    return;
  }

  let quotedOrderId = null;
  let txSent = false;
  try {
    if (msgEl) msgEl.textContent = "Checking wallet and network (Robinhood Chain Mainnet)...";
    const provider = await getActiveWalletProvider(marketData.account.address, marketData.chain);

    if (msgEl) msgEl.textContent = "Preparing mainnet USDG trade quote...";
    const quote = await apiPostJson("/api/gpu/market/quote", {
      listingId: listing.id,
      hours: hoursStr,
      clientKey: newClientKey("mkquote")
    });
    quotedOrderId = quote.orderId;

    if (msgEl) {
      msgEl.textContent = `Confirm ${formatMoney(quote.costMicro, 6)} USDG transfer to seller in your wallet...`;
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
      msgEl.textContent = `Transaction sent (${txHash.slice(0, 10)}...). Confirming on chain...`;
    }
    const out = await waitForMarketConfirm(quote.orderId, txHash, msgEl);
    if (msgEl) {
      msgEl.replaceChildren();
      const span = document.createElement("span");
      span.textContent = `Confirmed on mainnet: bought ${formatHours(out.hoursMicro)} h of ${listing.symbol} for ${formatMoney(out.costMicro, 6)} USDG. `;
      const link = document.createElement("a");
      link.href = `${EXPLORER_BASE}/tx/${txHash}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "View tx on Blockscout";
      msgEl.append(span, link);
    }
    showToast(`Bought ${formatHours(out.hoursMicro)} h of ${listing.symbol} on mainnet`);
    await loadMarket();
  } catch (err) {
    if (quotedOrderId && !txSent) {
      await apiPostJson("/api/gpu/market/release", { orderId: quotedOrderId }).catch(() => {});
    }
    const text =
      err?.code === 4001 || /rejected|denied/i.test(err?.message || "")
        ? "Transaction cancelled in your wallet."
        : err?.message || "Trade failed";
    if (msgEl) msgEl.textContent = text;
    showToast(text, true);
    btn.disabled = false;
  }
}

async function handleCancelListing(listingId, btn) {
  const msgEl = document.getElementById("mk-buy-msg");
  btn.disabled = true;
  if (msgEl) msgEl.textContent = "Cancelling listing...";

  try {
    const out = await apiPostJson("/api/gpu/market/cancel", { listingId });
    if (msgEl) {
      msgEl.textContent = `Listing cancelled. Returned ${formatHours(out.returnedMicroHours)} h to your holdings.`;
    }
    showToast("Listing cancelled");
    await loadMarket();
  } catch (err) {
    if (msgEl) {
      msgEl.replaceChildren();
      if (err.status === 402 && err.data?.requiredMicro !== undefined) {
        const text = document.createElement("span");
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
    btn.disabled = false;
  }
}

function applyMarketData(data) {
  marketData = data;
  const stateEl = document.getElementById("mk-state");
  const liveEl = document.getElementById("mk-live");
  if (stateEl) stateEl.hidden = true;
  if (liveEl) liveEl.hidden = false;

  populateGpuFilter();
  renderListForm();
  renderListings();
  renderTrades();
  renderBoard();
}

async function loadMarket() {
  const stateEl = document.getElementById("mk-state");
  const liveEl = document.getElementById("mk-live");
  const onlyMine = Boolean(document.getElementById("mk-onlymine")?.checked);

  if (!onlyMine && !marketData) {
    try {
      const cached = JSON.parse(window.sessionStorage.getItem("stackio_gpu_market") || "null");
      if (cached && Date.now() - cached.t < 45_000 && cached.data) {
        applyMarketData(cached.data);
      }
    } catch {
      // Ignore storage errors.
    }
  }

  if (!marketData && stateEl) {
    renderLoadingState(stateEl, 4);
    stateEl.hidden = false;
  }

  const query = onlyMine ? "?onlyMine=1" : "";
  const res = await fetch(`/api/gpu/market${query}`, { credentials: "same-origin" }).catch(() => null);
  if (!res || (!res.ok && res.status !== 503)) {
    if (!marketData) {
      if (liveEl) liveEl.hidden = true;
      if (stateEl) {
        renderErrorState(
          stateEl,
          res ? `Market endpoint returned HTTP ${res.status}.` : "Network error loading market.",
          loadMarket
        );
        stateEl.hidden = false;
      }
    }
    return;
  }

  const fresh = await res.json();
  if (!onlyMine) {
    try {
      window.sessionStorage.setItem("stackio_gpu_market", JSON.stringify({ t: Date.now(), data: fresh }));
    } catch {
      // Ignore storage errors.
    }
  }
  applyMarketData(fresh);
}

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("mk-series")?.addEventListener("change", () => {
    listClientKey = null;
    updateFormHint();
  });
  document.getElementById("mk-hours")?.addEventListener("input", () => {
    listClientKey = null;
  });
  document.getElementById("mk-price")?.addEventListener("input", () => {
    listClientKey = null;
  });
  document.getElementById("mk-list-form")?.addEventListener("submit", handleCreateListing);
  document.getElementById("mk-onlymine")?.addEventListener("change", loadMarket);
  document.getElementById("mk-gpu-filter")?.addEventListener("change", renderListings);

  loadMarket();
});
