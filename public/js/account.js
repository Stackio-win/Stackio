import {
  apiPostJson,
  formatMoney,
  renderEmptyState,
  renderErrorState,
  renderLoadingState,
  showToast
} from "./ui.js";
import { discoverWallets, ensureChain } from "./wallet.js";

const EXPLORER_BASE = "https://robinhoodchain.blockscout.com";
const PAGE_SIZE = 20;

let activeAccount = null;
let activeChain = null;
let currentQuote = null;
let pollTimer = null;
let ledgerRows = [];
let currentPage = 0;

async function findProvider(expectedAddress) {
  const wallets = await discoverWallets();
  const installed = wallets.filter((w) => w.installed && w.provider);
  for (const w of installed) {
    try {
      const accounts = await w.provider.request({ method: "eth_accounts" });
      if (accounts.some((a) => a.toLowerCase() === expectedAddress.toLowerCase())) {
        return w.provider;
      }
    } catch {
      // Ignore and check remaining providers.
    }
  }
  if (installed.length > 0) {
    return installed[0].provider;
  }
  throw new Error("No EVM wallet provider found");
}

function renderLots(lots) {
  const list = document.getElementById("account-lots");
  if (!list) return;
  list.replaceChildren();
  if (lots === "unavailable") {
    const li = document.createElement("li");
    li.className = "data-row";
    const k = document.createElement("span");
    k.className = "data-k";
    k.textContent = "Earned Lots";
    const v = document.createElement("span");
    v.className = "data-v";
    v.textContent = "unavailable";
    li.append(k, v);
    list.appendChild(li);
    return;
  }
  if (!lots || lots.length === 0) {
    const li = document.createElement("li");
    li.className = "data-row";
    const k = document.createElement("span");
    k.className = "data-k";
    k.textContent = "Status";
    const v = document.createElement("span");
    v.className = "data-v";
    v.textContent = "No active earned credit lots";
    li.append(k, v);
    list.appendChild(li);
    return;
  }
  for (const lot of lots) {
    const li = document.createElement("li");
    li.className = "data-row";
    const k = document.createElement("span");
    k.className = "data-k";
    k.textContent = `${lot.day} (expires ${new Date(lot.expiresAt).toLocaleDateString()})`;
    const v = document.createElement("span");
    v.className = "data-v";
    v.textContent = `${formatMoney(lot.leftMicro, 6)} / ${formatMoney(lot.amountMicro, 6)}`;
    li.append(k, v);
    list.appendChild(li);
  }
}

function computeRunningBalances(entries, currentBalanceMicro) {
  if (entries.every((e) => e.runningBalanceMicro !== undefined && e.runningBalanceMicro !== null)) {
    return entries.map((e) => ({ ...e, runningMicro: e.runningBalanceMicro }));
  }
  if (
    currentBalanceMicro === "unavailable" ||
    currentBalanceMicro === null ||
    currentBalanceMicro === undefined
  ) {
    return entries.map((e) => ({ ...e, runningMicro: "unavailable" }));
  }
  let cursor = BigInt(currentBalanceMicro);
  return entries.map((entry) => {
    const runningMicro = cursor;
    cursor -= BigInt(entry.deltaMicro);
    return { ...entry, runningMicro };
  });
}

function renderLedgerPage() {
  const tbody = document.getElementById("ledger-tbody");
  const stateBox = document.getElementById("ledger-state");
  const tablePanel = document.getElementById("ledger-table-panel");
  const prevBtn = document.getElementById("ledger-prev");
  const nextBtn = document.getElementById("ledger-next");
  const infoEl = document.getElementById("ledger-page-info");
  if (!tbody) return;

  tbody.replaceChildren();
  if (!ledgerRows || ledgerRows.length === 0) {
    if (tablePanel) tablePanel.hidden = true;
    if (stateBox) {
      renderEmptyState(stateBox, "No ledger entries recorded yet.", "Top up USDG", "/topup");
      stateBox.hidden = false;
    }
    return;
  }

  if (stateBox) stateBox.hidden = true;
  if (tablePanel) tablePanel.hidden = false;

  const totalPages = Math.max(1, Math.ceil(ledgerRows.length / PAGE_SIZE));
  currentPage = Math.min(Math.max(0, currentPage), totalPages - 1);
  const start = currentPage * PAGE_SIZE;
  const pageEntries = ledgerRows.slice(start, start + PAGE_SIZE);

  for (const row of pageEntries) {
    const tr = document.createElement("tr");
    const delta = BigInt(row.deltaMicro);
    const isCredit = delta > 0n;
    const signPrefix = isCredit ? "+" : "";

    const tdTime = document.createElement("td");
    tdTime.setAttribute("data-label", "Time");
    tdTime.className = "mono";
    tdTime.textContent = new Date(row.createdAt).toLocaleString();

    const tdKind = document.createElement("td");
    tdKind.setAttribute("data-label", "Kind");
    const badge = document.createElement("span");
    badge.className = isCredit ? "badge badge-good" : "badge badge-neutral";
    badge.textContent = `${isCredit ? "Credit" : "Debit"} · ${row.kind}`;
    tdKind.appendChild(badge);

    const tdAmount = document.createElement("td");
    tdAmount.setAttribute("data-label", "Amount");
    tdAmount.className = "num";
    tdAmount.textContent = `${signPrefix}${formatMoney(row.deltaMicro, 6, { minFractionDigits: 2, maxFractionDigits: 6 })}`;

    const tdRun = document.createElement("td");
    tdRun.setAttribute("data-label", "Running balance");
    tdRun.className = "num";
    tdRun.textContent =
      row.runningMicro === "unavailable"
        ? "unavailable"
        : formatMoney(row.runningMicro, 6, { minFractionDigits: 2, maxFractionDigits: 6 });

    tr.append(tdTime, tdKind, tdAmount, tdRun);
    tbody.appendChild(tr);
  }

  if (infoEl) {
    infoEl.textContent = `Page ${currentPage + 1} of ${totalPages} (${ledgerRows.length} entries)`;
  }
  if (prevBtn) prevBtn.disabled = currentPage === 0;
  if (nextBtn) nextBtn.disabled = currentPage >= totalPages - 1;
}

async function loadAccountData() {
  const acctState = document.getElementById("account-state");
  const ledgerState = document.getElementById("ledger-state");
  if (acctState) {
    renderLoadingState(acctState, 2);
    acctState.hidden = false;
  }
  if (ledgerState) {
    renderLoadingState(ledgerState, 3);
    ledgerState.hidden = false;
  }

  const [acctRes, ledgerRes, earnRes] = await Promise.all([
    fetch("/api/account", { credentials: "same-origin" }).catch(() => null),
    fetch("/api/ledger", { credentials: "same-origin" }).catch(() => null),
    fetch("/api/earn", { credentials: "same-origin" }).catch(() => null)
  ]);

  if (!acctRes || !acctRes.ok) {
    if (acctState) {
      renderErrorState(
        acctState,
        acctRes ? `Account returned HTTP ${acctRes.status}.` : "Network error loading account.",
        loadAccountData
      );
      acctState.hidden = false;
    }
    return;
  }

  const acct = await acctRes.json();
  if (!acct.authenticated) {
    window.location.assign("/");
    return;
  }

  if (acctState) acctState.hidden = true;

  activeAccount = acct.address;
  activeChain = acct.chain;
  document.getElementById("acct-address").textContent = acct.address;
  document.getElementById("acct-balance").textContent = formatMoney(acct.balanceMicro, 6);
  document.getElementById("acct-available").textContent = formatMoney(acct.availableMicro, 6);
  document.getElementById("acct-spent").textContent = formatMoney(acct.spentMicro, 6);

  const memberSinceEl = document.getElementById("acct-member-since");
  if (memberSinceEl) {
    memberSinceEl.textContent = acct.createdAt
      ? new Date(acct.createdAt).toLocaleDateString()
      : "unavailable";
  }

  if (ledgerRes && ledgerRes.ok) {
    const ledgerData = await ledgerRes.json();
    ledgerRows = computeRunningBalances(ledgerData.entries || [], acct.balanceMicro);
    renderLedgerPage();
  } else if (ledgerState) {
    renderErrorState(
      ledgerState,
      ledgerRes ? `Ledger returned HTTP ${ledgerRes.status}.` : "Failed to load ledger.",
      loadAccountData
    );
    ledgerState.hidden = false;
  }

  if (earnRes && earnRes.ok) {
    const earnData = await earnRes.json();
    renderLots(earnData.account?.lots);
  }
}

function renderTopupStatus(topup) {
  document.getElementById("status-panel").hidden = false;
  document.getElementById("topup-id").textContent = topup.id;

  const s1 = document.getElementById("step-signed");
  const s2 = document.getElementById("step-sent");
  const s3 = document.getElementById("step-credited");
  for (const el of [s1, s2, s3]) el.className = "";

  if (topup.state === "signed") s1.className = "active";
  else if (topup.state === "sent") {
    s1.className = "done";
    s2.className = "active";
  } else if (topup.state === "credited") {
    s1.className = "done";
    s2.className = "done";
    s3.className = "done";
  } else {
    s1.className = "done";
    if (topup.txHash) s2.className = "done";
  }

  const txRow = document.getElementById("tx-row");
  const txLink = document.getElementById("tx-link");
  if (topup.txHash) {
    txLink.textContent = topup.txHash;
    txLink.href = `${EXPLORER_BASE}/tx/${topup.txHash}`;
    txRow.hidden = false;
  } else {
    txRow.hidden = true;
  }

  const notice = document.getElementById("status-notice");
  notice.hidden = false;
  if (topup.state === "credited") {
    notice.className = "notice notice-ok";
    notice.textContent = `Server confirmed credited ${formatMoney(topup.amountMicro, 6)}.`;
  } else if (topup.state === "review") {
    notice.className = "notice notice-warn";
    notice.textContent = `Moved to manual review. Quote ID: ${topup.id}`;
  } else if (topup.state === "failed") {
    notice.className = "notice notice-err";
    notice.textContent = `Top-up failed${topup.error ? `: ${topup.error}` : "."}`;
  } else {
    notice.className = "notice";
    notice.textContent =
      topup.state === "signed"
        ? "Authorization signed. Waiting for relayer submission."
        : "Submitted on chain. Waiting for USDG Transfer confirmation.";
  }
}

function startPolling(id) {
  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(async () => {
    const res = await fetch(`/api/topup/${encodeURIComponent(id)}`, { credentials: "same-origin" });
    if (!res.ok) return;
    const data = await res.json();
    renderTopupStatus(data);
    if (data.state === "credited" || data.state === "review" || data.state === "failed") {
      window.clearInterval(pollTimer);
      pollTimer = null;
      if (data.state === "credited") {
        await loadAccountData();
      }
    }
  }, 3000);
}

document.addEventListener("DOMContentLoaded", async () => {
  await loadAccountData();

  document.getElementById("ledger-prev")?.addEventListener("click", () => {
    if (currentPage > 0) {
      currentPage -= 1;
      renderLedgerPage();
    }
  });

  document.getElementById("ledger-next")?.addEventListener("click", () => {
    currentPage += 1;
    renderLedgerPage();
  });

  for (const btn of document.querySelectorAll("[data-preset]")) {
    btn.addEventListener("click", () => {
      document.getElementById("amount-usd").value = btn.getAttribute("data-preset");
    });
  }

  document.getElementById("quote-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const amount = Number(document.getElementById("amount-usd").value);
      const quote = await apiPostJson("/api/topup/quote", { amount_usd: amount });
      currentQuote = quote;
      document.getElementById("plain-summary").textContent =
        `Authorize transfer of $${quote.amountUsd} USDG from ${quote.message.from} to treasury ${quote.treasuryAddress} on Robinhood Chain. Valid until ${new Date(quote.validBefore * 1000).toLocaleString()}.`;
      document.getElementById("quote-panel").hidden = false;
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById("sign-btn")?.addEventListener("click", async () => {
    if (!currentQuote || !activeAccount || !activeChain) return;
    const btn = document.getElementById("sign-btn");
    btn.disabled = true;
    try {
      const provider = await findProvider(activeAccount);
      await ensureChain(provider, activeChain);
      const accounts = await provider.request({ method: "eth_requestAccounts" });
      const signer = accounts?.[0];
      const signature = await provider.request({
        method: "eth_signTypedData_v4",
        params: [
          signer,
          JSON.stringify({
            domain: currentQuote.domain,
            types: currentQuote.types,
            primaryType: currentQuote.primaryType,
            message: currentQuote.message
          })
        ]
      });
      const submitted = await apiPostJson("/api/topup", {
        authorization: {
          from: currentQuote.message.from,
          to: currentQuote.message.to,
          value: currentQuote.message.value,
          validAfter: currentQuote.message.validAfter,
          validBefore: currentQuote.message.validBefore,
          nonce: currentQuote.message.nonce,
          chainId: currentQuote.domain.chainId,
          verifyingContract: currentQuote.domain.verifyingContract,
          signature
        }
      });
      renderTopupStatus(submitted);
      if (submitted.state === "signed" || submitted.state === "sent") {
        startPolling(submitted.id);
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
});
