import {
  apiPostJson,
  formatMoney,
  renderEmptyState,
  renderErrorState,
  renderLoadingState,
  showToast
} from "./ui.js";

function formatHours(microHours) {
  if (microHours === null || microHours === undefined) return "unavailable";
  return `${formatMoney(microHours, 6, { prefix: "", minFractionDigits: 2, maxFractionDigits: 2 })} h`;
}

function formatUsd(micro) {
  if (micro === null || micro === undefined || micro === "unavailable") return "unavailable";
  return formatMoney(micro, 6, { minFractionDigits: 2, maxFractionDigits: 4 });
}

function daysRemaining(expiresAt) {
  return Math.ceil((Date.parse(expiresAt) - Date.now()) / 86_400_000);
}

async function handleSwapBack(lotId, btn) {
  const msgEl = document.getElementById("hours-msg");
  btn.disabled = true;
  if (msgEl) msgEl.textContent = "Settling swap-back to USDG credit...";

  try {
    const out = await apiPostJson("/api/gpu/swap-expired", { lotId });
    if (msgEl) {
      msgEl.textContent = `Swapped back expired lot for ${formatMoney(out.refundMicro, 6)} USDG credit.`;
    }
    showToast(`Credited ${formatMoney(out.refundMicro, 6)} USDG`);
    await loadHoldings();
  } catch (err) {
    if (msgEl) msgEl.textContent = err.message;
    showToast(err.message, true);
    btn.disabled = false;
  }
}

function renderHoldings(data) {
  const stateEl = document.getElementById("hours-state");
  const bodyEl = document.getElementById("hours-body");
  const box = document.getElementById("hours-holdings");

  if (!data.authenticated) {
    if (bodyEl) bodyEl.hidden = true;
    if (stateEl) {
      renderEmptyState(
        stateEl,
        "Connect your wallet to see your GPU hour lots.",
        "Connect Wallet",
        () => document.querySelector("[data-connect-open]")?.click()
      );
      stateEl.hidden = false;
    }
    return;
  }

  if (stateEl) stateEl.hidden = true;
  if (bodyEl) bodyEl.hidden = false;

  const summary = data.summary || {};
  document.getElementById("sum-hours").textContent = formatHours(summary.totalAvailableMicroHours);
  document.getElementById("sum-listed").textContent = `Listed on market: ${formatHours(summary.totalListedMicroHours)}`;
  document.getElementById("sum-value").textContent =
    summary.valueAtTodayMicro === "unavailable"
      ? "unavailable"
      : formatMoney(summary.valueAtTodayMicro, 6);
  document.getElementById("sum-lots").textContent = String(summary.lotsCount ?? 0);

  if (!box) return;
  const lots = data.lots || [];
  if (lots.length === 0) {
    renderEmptyState(box, "No GPU hours held yet.", "Buy Hours", "/buy");
    return;
  }

  box.replaceChildren();
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  thead.innerHTML =
    '<tr><th>Series</th><th>GPU</th><th class="num">Available</th><th class="num">Listed</th><th class="num">Locked / hr</th><th class="num">Today / hr</th><th>Expires</th><th class="num">Action</th></tr>';

  const tbody = document.createElement("tbody");
  for (const lot of lots) {
    const tr = document.createElement("tr");

    const tdSym = document.createElement("td");
    tdSym.setAttribute("data-label", "Series");
    const symStrong = document.createElement("strong");
    symStrong.className = "mono";
    symStrong.textContent = lot.symbol;
    tdSym.appendChild(symStrong);
    if (lot.paymentMethod === "onchain_usdg" && lot.txHash) {
      const txDiv = document.createElement("div");
      txDiv.className = "small mono";
      const txLink = document.createElement("a");
      txLink.href = `https://robinhoodchain.blockscout.com/tx/${lot.txHash}`;
      txLink.target = "_blank";
      txLink.rel = "noopener noreferrer";
      txLink.textContent = `Mainnet tx ${lot.txHash.slice(0, 8)}...`;
      txDiv.appendChild(txLink);
      tdSym.appendChild(txDiv);
    }

    const tdGpu = document.createElement("td");
    tdGpu.setAttribute("data-label", "GPU");
    tdGpu.textContent = lot.gpuName;

    const tdAvail = document.createElement("td");
    tdAvail.setAttribute("data-label", "Available");
    tdAvail.className = "num mono";
    tdAvail.textContent = formatHours(lot.hoursMicro);

    const tdListed = document.createElement("td");
    tdListed.setAttribute("data-label", "Listed");
    tdListed.className = "num mono muted";
    tdListed.textContent = formatHours(lot.listedMicro);

    const tdLocked = document.createElement("td");
    tdLocked.setAttribute("data-label", "Locked / hr");
    tdLocked.className = "num mono";
    tdLocked.textContent = formatUsd(lot.lockedPriceMicro);

    const tdToday = document.createElement("td");
    tdToday.setAttribute("data-label", "Today / hr");
    tdToday.className = "num mono";
    tdToday.textContent = formatUsd(lot.todayMarketMicro);

    const tdExp = document.createElement("td");
    tdExp.setAttribute("data-label", "Expires");
    tdExp.className = "mono small";
    if (lot.expired) {
      const badge = document.createElement("span");
      badge.className = "badge badge-warn";
      badge.textContent = "Expired";
      tdExp.appendChild(badge);
    } else {
      const d = daysRemaining(lot.expiresAt);
      tdExp.textContent = `${new Date(lot.expiresAt).toLocaleDateString()} (${d}d)`;
    }

    const tdAct = document.createElement("td");
    tdAct.setAttribute("data-label", "Action");
    tdAct.className = "num";
    if (lot.expired) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary";
      const hasListed = BigInt(lot.listedMicro || "0") > 0n;
      const hasAvail = BigInt(lot.hoursMicro || "0") > 0n;
      if (hasListed) {
        const cancelLink = document.createElement("a");
        cancelLink.className = "btn btn-ghost";
        cancelLink.href = "/market";
        cancelLink.textContent = "Cancel listing first";
        tdAct.appendChild(cancelLink);
      } else {
        btn.textContent = "Swap back";
        btn.disabled = !hasAvail || Boolean(lot.swappedBackAt);
        btn.addEventListener("click", () => handleSwapBack(lot.id, btn));
        tdAct.appendChild(btn);
      }
    } else {
      const link = document.createElement("a");
      link.className = "btn btn-ghost";
      link.href = `/market?series=${encodeURIComponent(String(lot.seriesId))}`;
      link.textContent = "Sell on Market";
      tdAct.appendChild(link);
    }

    tr.append(tdSym, tdGpu, tdAvail, tdListed, tdLocked, tdToday, tdExp, tdAct);
    tbody.appendChild(tr);
  }

  table.append(thead, tbody);
  wrap.appendChild(table);
  box.appendChild(wrap);
}

async function loadHoldings() {
  const stateEl = document.getElementById("hours-state");
  const bodyEl = document.getElementById("hours-body");

  if (stateEl && bodyEl?.hidden) {
    renderLoadingState(stateEl, 3);
    stateEl.hidden = false;
  }

  const res = await fetch("/api/gpu/hours", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    if (bodyEl) bodyEl.hidden = true;
    if (stateEl) {
      renderErrorState(
        stateEl,
        res ? `Hours endpoint returned HTTP ${res.status}.` : "Network error loading holdings.",
        loadHoldings
      );
      stateEl.hidden = false;
    }
    return;
  }

  const data = await res.json();
  renderHoldings(data);
}

document.addEventListener("DOMContentLoaded", loadHoldings);
