import { formatMoney, getCsrfToken, renderErrorState } from "./ui.js";
import { discoverWallets, ensureChain, logout } from "./wallet.js";

const EXPLORER_BASE = "https://robinhoodchain.blockscout.com";
const POLL_INTERVAL_MS = 3000;

let activeAccount = null;
let activeChain = null;
let currentQuote = null;
let pollTimer = null;

function formatMicro(micro) {
  const formatted = formatMoney(micro, 6);
  return formatted === "unavailable" ? "unavailable" : `${formatted} USDG`;
}

function showError(message) {
  const box = document.getElementById("error-box");
  if (!box) return;
  if (!message) {
    box.hidden = true;
    box.textContent = "";
    return;
  }
  box.textContent = message;
  box.hidden = false;
}

function validateAmountField() {
  const input = document.getElementById("amount-usd");
  const errEl = document.getElementById("amount-error");
  if (!input) return true;

  const minVal = Number(input.min || 1);
  const maxVal = Number(input.max || 500);
  const raw = input.value.trim();
  const num = Number(raw);

  let msg = "";
  if (!raw || !Number.isFinite(num)) {
    msg = "Enter a USDG amount.";
  } else if (num < minVal || num > maxVal) {
    msg = `Amount must be between ${minVal} and ${maxVal} USDG.`;
  } else if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
    msg = "Use at most two decimal places.";
  }

  input.classList.toggle("field-invalid", Boolean(msg));
  if (errEl) {
    errEl.hidden = !msg;
    errEl.textContent = msg;
  }
  return !msg;
}

function updateLiveSummary() {
  const input = document.getElementById("amount-usd");
  const sumAmount = document.getElementById("summary-amount");
  const sumCredits = document.getElementById("summary-credits");
  if (!input || !sumAmount || !sumCredits) return;

  const num = Number(input.value);
  if (!input.value.trim() || !Number.isFinite(num) || num <= 0) {
    sumAmount.textContent = "—";
    sumCredits.textContent = "—";
    return;
  }
  const formatted = `$${num.toFixed(2)} USDG`;
  sumAmount.textContent = formatted;
  sumCredits.textContent = formatted;
}

async function postJson(path, payload) {
  const csrf = await getCsrfToken();
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrf
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function loadAccount() {
  const stateBox = document.getElementById("topup-load-state");
  const res = await fetch("/api/account", { credentials: "same-origin" }).catch(() => null);
  if (!res) {
    if (stateBox) {
      renderErrorState(stateBox, "Network error loading account.", loadAccount);
      stateBox.hidden = false;
    }
    return;
  }
  const data = await res.json();
  if (!res.ok || !data.authenticated) {
    window.location.assign("/");
    return;
  }
  if (stateBox) stateBox.hidden = true;
  activeAccount = data.address;
  activeChain = data.chain;
  document.getElementById("account-address").textContent = data.address;
  document.getElementById("account-balance").textContent = formatMicro(data.balanceMicro);
}

async function findConnectedProvider(expectedAddress) {
  const wallets = await discoverWallets();
  const installed = wallets.filter((w) => w.installed && w.provider);
  for (const wallet of installed) {
    try {
      const accounts = await wallet.provider.request({ method: "eth_accounts" });
      if (
        Array.isArray(accounts) &&
        accounts.some((a) => a.toLowerCase() === expectedAddress.toLowerCase())
      ) {
        return wallet.provider;
      }
    } catch {
      // Ignore provider query errors and try next installed provider.
    }
  }
  if (installed.length > 0) {
    return installed[0].provider;
  }
  throw new Error("No EVM wallet provider found in browser");
}

function renderQuote(quote) {
  currentQuote = quote;
  const expiryDate = new Date(quote.validBefore * 1000).toLocaleString();
  document.getElementById("plain-summary").textContent =
    `You are authorizing a transfer of $${quote.amountUsd} USDG from your wallet (${quote.message.from}) to the Stackio treasury (${quote.treasuryAddress}) on Robinhood Chain. You pay zero gas; Stackio submits the transaction.`;

  const usdgLink = document.getElementById("usdg-link");
  usdgLink.textContent = quote.usdgAddress;
  usdgLink.href = `${EXPLORER_BASE}/address/${quote.usdgAddress}`;

  const treasuryLink = document.getElementById("treasury-link");
  treasuryLink.textContent = quote.treasuryAddress;
  treasuryLink.href = `${EXPLORER_BASE}/address/${quote.treasuryAddress}`;

  document.getElementById("quote-nonce").textContent = quote.nonce;
  document.getElementById("quote-expiry").textContent = expiryDate;
  document.getElementById("quote-panel").hidden = false;
}

function renderTopupStatus(topup) {
  document.getElementById("status-panel").hidden = false;
  document.getElementById("topup-id").textContent = topup.id;

  const stepSigned = document.getElementById("step-signed");
  const stepSent = document.getElementById("step-sent");
  const stepCredited = document.getElementById("step-credited");
  for (const el of [stepSigned, stepSent, stepCredited]) {
    el.className = "";
  }

  if (topup.state === "signed") {
    stepSigned.className = "active";
  } else if (topup.state === "sent") {
    stepSigned.className = "done";
    stepSent.className = "active";
  } else if (topup.state === "credited") {
    stepSigned.className = "done";
    stepSent.className = "done";
    stepCredited.className = "done";
  } else if (topup.state === "review" || topup.state === "failed") {
    stepSigned.className = "done";
    if (topup.txHash) {
      stepSent.className = "done";
    }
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
  if (topup.state === "signed") {
    notice.className = "notice";
    notice.textContent = "Signed authorization recorded. Waiting for the relayer sweep to submit on chain.";
  } else if (topup.state === "sent") {
    notice.className = "notice";
    notice.textContent = "Transaction submitted to Robinhood Chain. Waiting for USDG Transfer confirmation.";
  } else if (topup.state === "credited") {
    notice.className = "notice notice-ok";
    notice.textContent = `Server confirmed top-up credited (${formatMicro(topup.amountMicro)}).`;
  } else if (topup.state === "review") {
    notice.className = "notice notice-warn";
    notice.textContent = `Moved to manual review because confirmation was not observed within one hour. Quote ID: ${topup.id}`;
  } else if (topup.state === "failed") {
    notice.className = "notice notice-err";
    notice.textContent = `Top-up failed${topup.error ? `: ${topup.error}` : "."}`;
  }
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling(topupId) {
  stopPolling();
  const pollOnce = async () => {
    try {
      const res = await fetch(`/api/topup/${encodeURIComponent(topupId)}`, {
        credentials: "same-origin"
      });
      if (!res.ok) {
        return;
      }
      const data = await res.json();
      renderTopupStatus(data);
      if (data.state === "credited" || data.state === "review" || data.state === "failed") {
        stopPolling();
        if (data.state === "credited") {
          await loadAccount();
        }
      }
    } catch {
      // Keep polling on transient network errors until terminal state.
    }
  };
  pollTimer = window.setInterval(pollOnce, POLL_INTERVAL_MS);
}

async function handleSignAndSubmit() {
  if (!currentQuote || !activeAccount || !activeChain) {
    return;
  }
  const signBtn = document.getElementById("sign-btn");
  signBtn.disabled = true;
  showError("");

  try {
    const provider = await findConnectedProvider(activeAccount);
    await ensureChain(provider, activeChain);

    const accounts = await provider.request({ method: "eth_requestAccounts" });
    const signer = accounts?.[0];
    if (!signer || signer.toLowerCase() !== activeAccount.toLowerCase()) {
      throw new Error("Wallet account does not match signed-in session");
    }

    const typedData = {
      domain: currentQuote.domain,
      types: currentQuote.types,
      primaryType: currentQuote.primaryType,
      message: currentQuote.message
    };

    const signature = await provider.request({
      method: "eth_signTypedData_v4",
      params: [signer, JSON.stringify(typedData)]
    });

    const submitted = await postJson("/api/topup", {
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
    if (
      submitted.state !== "credited" &&
      submitted.state !== "review" &&
      submitted.state !== "failed"
    ) {
      startPolling(submitted.id);
    }
  } catch (err) {
    showError(err.message);
  } finally {
    signBtn.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const logoutBtn = document.querySelector("[data-logout]");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", () => {
      logout();
    });
  }

  const amountInput = document.getElementById("amount-usd");
  const hintEl = document.getElementById("amount-hint");
  if (amountInput && hintEl) {
    hintEl.textContent = `Allowed range: $${amountInput.min || "1"} to $${amountInput.max || "500"} USDG (up to 2 decimals).`;
  }

  amountInput?.addEventListener("input", () => {
    validateAmountField();
    updateLiveSummary();
  });
  updateLiveSummary();

  for (const btn of document.querySelectorAll("[data-preset]")) {
    btn.addEventListener("click", () => {
      if (amountInput) {
        amountInput.value = btn.getAttribute("data-preset");
        validateAmountField();
        updateLiveSummary();
      }
    });
  }

  document.getElementById("quote-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    showError("");
    if (!validateAmountField()) return;
    const quoteBtn = document.getElementById("quote-btn");
    quoteBtn.disabled = true;
    try {
      const amount = Number(amountInput.value);
      const quote = await postJson("/api/topup/quote", { amount_usd: amount });
      renderQuote(quote);
    } catch (err) {
      showError(err.message);
    } finally {
      quoteBtn.disabled = false;
    }
  });

  document.getElementById("sign-btn")?.addEventListener("click", handleSignAndSubmit);

  await loadAccount();
});
