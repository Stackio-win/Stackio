import {
  apiDelete,
  apiPostJson,
  formatMoney,
  renderEmptyState,
  renderErrorState,
  renderLoadingState,
  showToast
} from "./ui.js";

let pendingRevoke = null;

function openRevokeConfirm(keyInfo) {
  const modal = document.getElementById("revoke-modal");
  const targetName = document.getElementById("revoke-key-name");
  const confirmBtn = document.getElementById("revoke-confirm-btn");

  if (!modal || !targetName || !confirmBtn) {
    return false;
  }
  pendingRevoke = keyInfo;
  targetName.textContent = `${keyInfo.name} (${keyInfo.id}...${keyInfo.lastFour})`;
  confirmBtn.disabled = false;
  modal.showModal();
  return true;
}

async function loadKeys() {
  const tbody = document.getElementById("keys-tbody");
  const stateBox = document.getElementById("keys-state");
  const tablePanel = document.getElementById("keys-table-panel");

  if (stateBox) {
    renderLoadingState(stateBox, 3);
    stateBox.hidden = false;
  }

  const res = await fetch("/api/keys", { credentials: "same-origin" }).catch(() => null);
  if (!res) {
    if (tablePanel) tablePanel.hidden = true;
    if (stateBox) {
      renderErrorState(stateBox, "Network error loading API keys.", loadKeys);
      stateBox.hidden = false;
    }
    return;
  }
  if (res.status === 401) {
    window.location.assign("/");
    return;
  }
  if (!res.ok) {
    if (tablePanel) tablePanel.hidden = true;
    if (stateBox) {
      renderErrorState(stateBox, `API keys returned HTTP ${res.status}.`, loadKeys);
      stateBox.hidden = false;
    }
    return;
  }

  const { keys } = await res.json();
  tbody.replaceChildren();

  if (!keys || keys.length === 0) {
    if (tablePanel) tablePanel.hidden = true;
    if (stateBox) {
      renderEmptyState(stateBox, "No API keys created yet.");
      stateBox.hidden = false;
    }
    return;
  }

  if (stateBox) stateBox.hidden = true;
  if (tablePanel) tablePanel.hidden = false;

  for (const k of keys) {
    const tr = document.createElement("tr");
    const capText =
      k.spendCapMicro === null
        ? "Account balance"
        : `${formatMoney(k.spendCapMicro, 6)} cap (${formatMoney(k.spentMicro, 6)} used)`;

    const tdLabel = document.createElement("td");
    tdLabel.setAttribute("data-label", "Label");
    tdLabel.textContent = k.name;

    const tdPrefix = document.createElement("td");
    tdPrefix.setAttribute("data-label", "Prefix");
    tdPrefix.className = "mono";
    tdPrefix.textContent = `${k.id}...${k.lastFour}`;

    const tdCreated = document.createElement("td");
    tdCreated.setAttribute("data-label", "Created");
    tdCreated.className = "mono";
    tdCreated.textContent = k.createdAt ? new Date(k.createdAt).toLocaleDateString() : "unavailable";

    const tdUsed = document.createElement("td");
    tdUsed.setAttribute("data-label", "Last Used");
    tdUsed.className = "mono";
    tdUsed.textContent = k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "Never";

    const tdCap = document.createElement("td");
    tdCap.setAttribute("data-label", "Hold Cap");
    tdCap.className = "num";
    tdCap.textContent = capText;

    const tdStatus = document.createElement("td");
    tdStatus.setAttribute("data-label", "Status");
    const badge = document.createElement("span");
    badge.className = k.revokedAt ? "badge badge-bad" : "badge badge-good";
    badge.textContent = k.revokedAt ? "Revoked" : "Active";
    tdStatus.appendChild(badge);

    const tdAction = document.createElement("td");
    tdAction.setAttribute("data-label", "Action");
    if (!k.revokedAt) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-danger";
      btn.textContent = "Revoke";
      btn.addEventListener("click", async () => {
        if (openRevokeConfirm(k)) {
          return;
        }
        btn.disabled = true;
        try {
          await apiDelete(`/api/keys/${encodeURIComponent(k.id)}`);
          showToast("API key revoked.");
          await loadKeys();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
      tdAction.appendChild(btn);
    } else {
      tdAction.textContent = "-";
    }

    tr.append(tdLabel, tdPrefix, tdCreated, tdUsed, tdCap, tdStatus, tdAction);
    tbody.appendChild(tr);
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  await loadKeys();

  const secretDialog = document.getElementById("new-key-modal");
  const secretValueEl = document.getElementById("new-key-secret");
  const ackCheck = document.getElementById("new-key-ack");
  const doneBtn = document.getElementById("new-key-done");

  const revokeModal = document.getElementById("revoke-modal");
  const revokeCancel = document.getElementById("revoke-cancel-btn");
  const revokeConfirm = document.getElementById("revoke-confirm-btn");

  function clearKeySecret() {
    if (secretValueEl) secretValueEl.textContent = "";
    if (ackCheck) ackCheck.checked = false;
    if (doneBtn) doneBtn.disabled = true;
  }

  ackCheck?.addEventListener("change", () => {
    doneBtn.disabled = !ackCheck.checked;
  });

  doneBtn?.addEventListener("click", () => {
    if (!ackCheck.checked) return;
    clearKeySecret();
    secretDialog.close();
  });

  secretDialog?.addEventListener("close", clearKeySecret);

  revokeCancel?.addEventListener("click", () => {
    pendingRevoke = null;
    revokeModal?.close();
  });

  revokeConfirm?.addEventListener("click", async () => {
    if (!pendingRevoke) return;
    revokeConfirm.disabled = true;
    try {
      await apiDelete(`/api/keys/${encodeURIComponent(pendingRevoke.id)}`);
      pendingRevoke = null;
      revokeModal?.close();
      showToast("API key revoked.");
      await loadKeys();
    } catch (err) {
      showToast(err.message, true);
      revokeConfirm.disabled = false;
    }
  });

  document.getElementById("create-key-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const nameInput = document.getElementById("key-name");
    const capInput = document.getElementById("key-cap");
    const name = nameInput.value.trim();
    const capRaw = capInput.value.trim();
    const payload = { name };
    if (capRaw) {
      payload.spend_cap_usd = Number(capRaw);
    }

    try {
      const created = await apiPostJson("/api/keys", payload);
      document.getElementById("create-key-form").reset();
      secretValueEl.textContent = created.key;
      ackCheck.checked = false;
      doneBtn.disabled = true;
      secretDialog.showModal();
      await loadKeys();
    } catch (err) {
      showToast(err.message, true);
    }
  });
});
