import { renderErrorState, renderLoadingState } from "./ui.js";

async function loadTokenInfo() {
  const stateBox = document.getElementById("token-state");
  const mainPanel = document.getElementById("token-main-panel");
  if (stateBox) {
    renderLoadingState(stateBox, 3);
    stateBox.hidden = false;
  }

  const res = await fetch("/api/token", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    if (mainPanel) mainPanel.hidden = true;
    if (stateBox) {
      renderErrorState(
        stateBox,
        res ? `Token endpoint returned HTTP ${res.status}.` : "Network error loading token metadata.",
        loadTokenInfo
      );
      stateBox.hidden = false;
    }
    return;
  }

  if (stateBox) stateBox.hidden = true;
  if (mainPanel) mainPanel.hidden = false;

  const data = await res.json();

  const addrEl = document.getElementById("token-address");
  const copyBtn = document.getElementById("copy-token-btn");
  const expEl = document.getElementById("token-explorer");
  const hasContract = Boolean(data.contractAddress && data.contractAddress !== "unavailable");

  if (addrEl) {
    addrEl.textContent = hasContract ? data.contractAddress : "Not deployed yet";
  }
  if (copyBtn) {
    if (hasContract) {
      copyBtn.setAttribute("data-copy-text", data.contractAddress);
      copyBtn.disabled = false;
      copyBtn.hidden = false;
    } else {
      copyBtn.disabled = true;
      copyBtn.hidden = true;
    }
  }
  if (expEl && data.explorerUrl) {
    expEl.href = data.explorerUrl;
    expEl.hidden = false;
  }

  const verEl = document.getElementById("token-verification");
  const verLink = document.getElementById("token-verify-link");
  if (verEl) {
    verEl.textContent = hasContract
      ? "Not audited — source verification link:"
      : "Not deployed or verified yet";
  }
  if (verLink) {
    if (hasContract && data.explorerUrl) {
      verLink.href = `${data.explorerUrl}?tab=contract`;
      verLink.hidden = false;
    } else {
      verLink.hidden = true;
    }
  }

  const metricRows = {
    "token-supply": data.totalSupply,
    "token-pool": data.poolBalance,
    "token-holders": data.eligibleHolders,
    "token-venue": data.launchVenue,
    "token-allocation": data.allocation,
    "token-locked": data.liquidityLocked,
    "token-fee": data.tradingFee
  };
  for (const [id, val] of Object.entries(metricRows)) {
    const el = document.getElementById(id);
    if (!el) continue;
    const row = el.closest("li, tr");
    if (!val || val === "unavailable") {
      if (row) row.hidden = true;
    } else {
      if (row) row.hidden = false;
      el.textContent = String(val);
    }
  }

  const ruleMap = {
    "rule-rev": data.rules?.revenueShare,
    "rule-fee": data.rules?.feeShare,
    "rule-min": data.rules?.minTokens,
    "rule-exp": data.rules?.expiryDays
  };
  for (const [id, val] of Object.entries(ruleMap)) {
    const el = document.getElementById(id);
    if (el && val !== undefined) {
      el.textContent = String(val);
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  loadTokenInfo();
});
