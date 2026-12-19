import {
  formatMoney,
  renderEmptyState,
  renderErrorState,
  renderLoadingState
} from "./ui.js";

const OPEN_WEIGHT_PREFIXES = [
  "meta-llama/",
  "mistralai/",
  "qwen/",
  "deepseek/",
  "google/gemma",
  "microsoft/phi",
  "allenai/",
  "nvidia/",
  "nousresearch/"
];

function isOpenWeightModel(m) {
  const id = String(m.id || "").toLowerCase();
  return OPEN_WEIGHT_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function drawPriceChart(canvas, history) {
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(280, Math.floor(rect.width * dpr));
  canvas.height = Math.floor(220 * dpr);
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = 220;
  ctx.clearRect(0, 0, w, h);

  const styles = getComputedStyle(document.documentElement);
  const mutedColor = styles.getPropertyValue("--muted").trim();
  const lineColor = styles.getPropertyValue("--line").trim();
  const forestColor = styles.getPropertyValue("--forest").trim();

  if (!history || history.length === 0) {
    ctx.fillStyle = mutedColor;
    ctx.font = "13px sans-serif";
    ctx.fillText("No price history recorded yet.", 16, 40);
    return;
  }

  const ordered = [...history].reverse();
  const values = ordered.map((p) => p.outMicro);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;

  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(16, h - 28);
  ctx.lineTo(w - 16, h - 28);
  ctx.stroke();

  ctx.strokeStyle = forestColor;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ordered.forEach((pt, idx) => {
    const x = 16 + (idx / Math.max(1, ordered.length - 1)) * (w - 32);
    const y = h - 32 - ((pt.outMicro - min) / span) * (h - 60);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = forestColor;
  ordered.forEach((pt, idx) => {
    const x = 16 + (idx / Math.max(1, ordered.length - 1)) * (w - 32);
    const y = h - 32 - ((pt.outMicro - min) / span) * (h - 60);
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.fillStyle = mutedColor;
  ctx.font = "12px monospace";
  ctx.fillText(`Output / 1M: ${formatMoney(min, 6)} - ${formatMoney(max, 6)}`, 16, 20);
}

async function hydrateModelDetail() {
  const stateBox = document.getElementById("model-state");
  const detailPanel = document.getElementById("model-detail-panel");
  const params = new URLSearchParams(window.location.search);
  const id = params.get("id");

  if (!id) {
    if (stateBox) {
      renderEmptyState(stateBox, "Select a model from the catalogue to view its figures.", "Browse Models", "/models");
      stateBox.hidden = false;
    }
    return;
  }

  if (stateBox) {
    renderLoadingState(stateBox, 3);
    stateBox.hidden = false;
  }

  const res = await fetch(`/api/models/${encodeURIComponent(id)}`, { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    if (detailPanel) detailPanel.hidden = true;
    document.getElementById("model-name").textContent = "Model unavailable";
    if (stateBox) {
      if (res && res.status === 404) {
        renderEmptyState(stateBox, "That model was not found in the catalogue.", "Browse Models", "/models");
      } else {
        renderErrorState(
          stateBox,
          res ? `Failed to load model (HTTP ${res.status}).` : "Network error loading model.",
          hydrateModelDetail
        );
      }
      stateBox.hidden = false;
    }
    return;
  }

  if (stateBox) stateBox.hidden = true;
  if (detailPanel) detailPanel.hidden = false;

  const { model, priceHistory } = await res.json();
  document.getElementById("model-name").textContent = model.name;
  document.getElementById("model-id").textContent = model.id;
  document.getElementById("model-blurb").textContent = model.blurb || "";
  document.getElementById("model-context").textContent = model.contextTokens
    ? `${model.contextTokens.toLocaleString("en-US")} tokens`
    : "unavailable";
  document.getElementById("model-in-price").textContent = `${formatMoney(model.inMicro, 6)} / 1M`;
  document.getElementById("model-out-price").textContent = `${formatMoney(model.outMicro, 6)} / 1M`;

  const tierEl = document.getElementById("model-tier");
  if (tierEl) {
    tierEl.textContent = model.tier;
    tierEl.className = model.tier === "free" ? "badge badge-good" : "badge badge-neutral";
  }

  const provEl = document.getElementById("model-provider");
  if (provEl) provEl.textContent = model.provider || "unavailable";

  const availEl = document.getElementById("model-available");
  if (availEl) availEl.textContent = model.available ? "Available" : "Unavailable";

  const updatedEl = document.getElementById("model-updated");
  if (updatedEl) {
    updatedEl.textContent = model.updatedAt ? new Date(model.updatedAt).toLocaleString() : "unavailable";
  }

  const chatBtn = document.getElementById("open-chat-btn");
  if (chatBtn) {
    chatBtn.href = `/chat?model=${encodeURIComponent(model.id)}`;
  }

  const canvas = document.getElementById("price-chart");
  if (canvas) {
    drawPriceChart(canvas, priceHistory);
  }
}

function parseSsrRows(tbody) {
  const parsed = [];
  for (const tr of tbody.querySelectorAll("tr")) {
    const link = tr.querySelector("a[href*='id=']");
    if (!link) continue;
    const tds = tr.querySelectorAll("td");
    if (tds.length < 6) continue;
    const idSpan = tds[0].querySelector("span.mono");
    const id = idSpan ? idSpan.textContent.trim() : "";
    const ctxRaw = tds[2].textContent.replace(/,/g, "").trim();
    const inVal = Number(tds[3].textContent.replace(/[^0-9.]/g, ""));
    const outVal = Number(tds[4].textContent.replace(/[^0-9.]/g, ""));
    parsed.push({
      id,
      name: link.textContent.trim(),
      provider: tds[1].textContent.trim(),
      contextTokens: /^\d+$/.test(ctxRaw) ? Number(ctxRaw) : null,
      inMicro: Number.isFinite(inVal) ? Math.round(inVal * 1_000_000) : 0,
      outMicro: Number.isFinite(outVal) ? Math.round(outVal * 1_000_000) : 0,
      tier: tds[5].textContent.trim().toLowerCase()
    });
  }
  return parsed;
}

async function initModelsCatalogue() {
  const tbody = document.getElementById("models-tbody");
  const stateBox = document.getElementById("models-state");
  const tablePanel = document.getElementById("models-table-panel");
  const searchInput = document.getElementById("q-search");
  const freeToggle = document.getElementById("filter-free");
  const familyButtons = Array.from(document.querySelectorAll("[data-family-filter]"));
  const sortButtons = Array.from(document.querySelectorAll("[data-sort-col]"));
  const sortStatusEl = document.getElementById("models-sort-status");

  if (!tbody) return;

  const params = new URLSearchParams(window.location.search);
  const state = {
    q: (params.get("q") || "").trim(),
    freeOnly: params.get("tier") === "free",
    family: "all",
    sortCol: params.get("sort") || "in_micro",
    sortDir: "asc"
  };

  if (searchInput && state.q) searchInput.value = state.q;
  if (freeToggle) freeToggle.setAttribute("aria-pressed", state.freeOnly ? "true" : "false");

  let allModels = parseSsrRows(tbody);

  async function ensureLoaded() {
    if (allModels.length > 0) {
      if (stateBox) stateBox.hidden = true;
      if (tablePanel) tablePanel.hidden = false;
      render();
      return;
    }

    if (stateBox) {
      renderLoadingState(stateBox, 4);
      stateBox.hidden = false;
    }

    const res = await fetch("/api/models", { credentials: "same-origin" }).catch(() => null);
    if (!res || !res.ok) {
      if (tablePanel) tablePanel.hidden = true;
      if (stateBox) {
        renderErrorState(
          stateBox,
          res ? `Catalogue returned HTTP ${res.status}.` : "Network error loading catalogue.",
          ensureLoaded
        );
        stateBox.hidden = false;
      }
      return;
    }

    const data = await res.json();
    allModels = data.models || [];
    if (allModels.length === 0) {
      if (tablePanel) tablePanel.hidden = true;
      if (stateBox) {
        renderEmptyState(stateBox, "The model catalogue is not loaded yet.", "Back Home", "/");
        stateBox.hidden = false;
      }
      return;
    }
    if (stateBox) stateBox.hidden = true;
    if (tablePanel) tablePanel.hidden = false;
    render();
  }

  function render() {
    const qLower = state.q.toLowerCase();
    const filtered = allModels.filter((m) => {
      if (state.freeOnly && m.tier !== "free") return false;
      if (state.family === "open" && !isOpenWeightModel(m)) return false;
      if (state.family === "frontier" && isOpenWeightModel(m)) return false;
      if (qLower) {
        const hay = `${m.id} ${m.name} ${m.provider} ${m.blurb || ""}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    const dirMul = state.sortDir === "asc" ? 1 : -1;
    filtered.sort((a, b) => {
      if (state.sortCol === "name") return a.name.localeCompare(b.name) * dirMul;
      if (state.sortCol === "context") {
        return ((a.contextTokens || 0) - (b.contextTokens || 0)) * dirMul;
      }
      if (state.sortCol === "out_micro") return (a.outMicro - b.outMicro) * dirMul;
      return (a.inMicro - b.inMicro) * dirMul;
    });

    for (const btn of sortButtons) {
      const col = btn.getAttribute("data-sort-col");
      const th = btn.closest("th");
      const arrow = btn.querySelector(".sort-arrow");
      if (col === state.sortCol) {
        if (th) th.setAttribute("aria-sort", state.sortDir === "asc" ? "ascending" : "descending");
        if (arrow) arrow.textContent = state.sortDir === "asc" ? "↑" : "↓";
      } else {
        if (th) th.setAttribute("aria-sort", "none");
        if (arrow) arrow.textContent = "";
      }
    }

    if (sortStatusEl) {
      sortStatusEl.textContent = `SORT: ${state.sortCol.toUpperCase()} (${state.sortDir.toUpperCase()}) · ${filtered.length} SHOWN`;
    }

    if (filtered.length === 0) {
      if (tablePanel) tablePanel.hidden = true;
      if (stateBox) {
        renderEmptyState(stateBox, "No models match the current filters.", "Clear Filters", () => {
          state.q = "";
          state.freeOnly = false;
          state.family = "all";
          if (searchInput) searchInput.value = "";
          if (freeToggle) freeToggle.setAttribute("aria-pressed", "false");
          for (const b of familyButtons) {
            b.setAttribute("aria-pressed", b.getAttribute("data-family-filter") === "all" ? "true" : "false");
          }
          render();
        });
        stateBox.hidden = false;
      }
      return;
    }

    if (stateBox) stateBox.hidden = true;
    if (tablePanel) tablePanel.hidden = false;

    tbody.replaceChildren();
    for (const m of filtered) {
      const tr = document.createElement("tr");

      const tdModel = document.createElement("td");
      tdModel.setAttribute("data-label", "Model");
      const link = document.createElement("a");
      link.href = `/model?id=${encodeURIComponent(m.id)}`;
      link.textContent = m.name;
      const sub = document.createElement("div");
      sub.className = "mono small muted";
      sub.textContent = `${m.id} · ${m.provider}`;
      tdModel.append(link, sub);

      const tdCtx = document.createElement("td");
      tdCtx.setAttribute("data-label", "Context");
      tdCtx.className = "num";
      tdCtx.textContent = m.contextTokens ? m.contextTokens.toLocaleString("en-US") : "unavailable";

      const tdIn = document.createElement("td");
      tdIn.setAttribute("data-label", "In / 1M");
      tdIn.className = "num";
      tdIn.textContent = formatMoney(m.inMicro, 6);

      const tdOut = document.createElement("td");
      tdOut.setAttribute("data-label", "Out / 1M");
      tdOut.className = "num";
      tdOut.textContent = formatMoney(m.outMicro, 6);

      const tdBadges = document.createElement("td");
      tdBadges.setAttribute("data-label", "Badges");
      const rowBadges = document.createElement("div");
      rowBadges.className = "row";

      const tierBadge = document.createElement("span");
      tierBadge.className = m.tier === "free" ? "badge badge-good" : "badge badge-neutral";
      tierBadge.textContent = m.tier;
      rowBadges.appendChild(tierBadge);

      const familyBadge = document.createElement("span");
      familyBadge.className = "badge badge-neutral";
      familyBadge.textContent = isOpenWeightModel(m) ? "open" : "frontier";
      rowBadges.appendChild(familyBadge);

      tdBadges.appendChild(rowBadges);

      tr.append(tdModel, tdCtx, tdIn, tdOut, tdBadges);
      tbody.appendChild(tr);
    }
  }

  searchInput?.addEventListener("input", () => {
    state.q = searchInput.value.trim();
    render();
  });

  document.getElementById("models-filter-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    state.q = searchInput ? searchInput.value.trim() : "";
    render();
  });

  freeToggle?.addEventListener("click", () => {
    state.freeOnly = !state.freeOnly;
    freeToggle.setAttribute("aria-pressed", state.freeOnly ? "true" : "false");
    render();
  });

  for (const btn of familyButtons) {
    btn.addEventListener("click", () => {
      state.family = btn.getAttribute("data-family-filter") || "all";
      for (const b of familyButtons) {
        b.setAttribute("aria-pressed", b === btn ? "true" : "false");
      }
      render();
    });
  }

  for (const btn of sortButtons) {
    btn.addEventListener("click", () => {
      const col = btn.getAttribute("data-sort-col");
      if (!col) return;
      if (state.sortCol === col) {
        state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
      } else {
        state.sortCol = col;
        state.sortDir = col === "context" ? "desc" : "asc";
      }
      render();
    });
  }

  ensureLoaded();
}

document.addEventListener("DOMContentLoaded", () => {
  const page = document.body?.getAttribute("data-page");
  if (page === "model") {
    hydrateModelDetail();
  } else if (page === "models") {
    initModelsCatalogue();
  }
});
