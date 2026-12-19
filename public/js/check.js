import { apiPostJson, showToast } from "./ui.js";

function renderResult(data) {
  const panel = document.getElementById("check-result");
  const badge = document.getElementById("check-verdict");
  const label = document.getElementById("check-label");
  const echo = document.getElementById("check-query-echo");
  const tokenMeta = document.getElementById("check-token-meta");
  const expRow = document.getElementById("check-explorer-row");
  const expLink = document.getElementById("check-explorer");
  const warningsList = document.getElementById("check-warnings");
  const metaRow = document.getElementById("check-meta-row");

  panel.hidden = false;
  badge.textContent = data.verdict;
  if (data.verdict === "official") {
    badge.className = "badge badge-good badge-lg";
  } else if (data.verdict === "lookalike") {
    badge.className = "badge badge-bad badge-lg";
  } else {
    badge.className = "badge badge-warn badge-lg";
  }

  label.textContent = data.label;
  echo.textContent = data.query;

  if (data.tokenMetadata && (data.tokenMetadata.name || data.tokenMetadata.symbol)) {
    if (metaRow) metaRow.hidden = false;
    tokenMeta.hidden = false;
    tokenMeta.textContent = `${data.tokenMetadata.name || "unknown"} (${data.tokenMetadata.symbol || "unknown"})`;
  } else {
    if (metaRow) metaRow.hidden = true;
    tokenMeta.hidden = true;
    tokenMeta.textContent = "";
  }

  if (data.explorerUrl) {
    expLink.href = data.explorerUrl;
    expRow.hidden = false;
  } else {
    expRow.hidden = true;
  }

  warningsList.replaceChildren();
  const notes = data.warnings || [];
  if (notes.length === 0) {
    const li = document.createElement("li");
    li.className = "data-row";
    const k = document.createElement("span");
    k.className = "data-k";
    k.textContent = "Assessment";
    const v = document.createElement("span");
    v.className = "data-v";
    v.textContent = data.label || "No look-alike indicators detected.";
    li.append(k, v);
    warningsList.appendChild(li);
  } else {
    for (const warning of notes) {
      const li = document.createElement("li");
      li.className = "data-row";
      const k = document.createElement("span");
      k.className = "data-k";
      k.textContent = "Finding";
      const v = document.createElement("span");
      v.className = "data-v";
      v.textContent = warning;
      li.append(k, v);
      warningsList.appendChild(li);
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("check-form");
  const input = document.getElementById("check-query");
  const btn = document.getElementById("check-btn");

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query) return;
    btn.disabled = true;
    try {
      const result = await apiPostJson("/api/check", { query });
      renderResult(result);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
});
