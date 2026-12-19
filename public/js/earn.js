import {
  apiPostJson,
  formatMoney,
  formatUnits,
  renderEmptyState,
  renderErrorState,
  renderLoadingState,
  showToast
} from "./ui.js";

const EXPLORER_BASE = "https://robinhoodchain.blockscout.com";

function formatRatioRule(rawRatio) {
  const num = Number(rawRatio);
  if (!Number.isFinite(num)) return "unavailable";
  return `${(num * 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

function renderRulesFromConfig(rules) {
  if (!rules) return;
  const thresholdEl = document.getElementById("earn-rule-threshold");
  const revEl = document.getElementById("earn-rule-rev");
  const feeEl = document.getElementById("earn-rule-fee");
  const expiryEl = document.getElementById("earn-rule-expiry");

  if (thresholdEl) {
    thresholdEl.textContent =
      rules.minTokens !== undefined ? `${Number(rules.minTokens).toLocaleString("en-US")} STACKIO` : "unavailable";
  }
  if (revEl) {
    revEl.textContent = formatRatioRule(rules.revenueShare);
  }
  if (feeEl) {
    feeEl.textContent = formatRatioRule(rules.feeShare);
  }
  if (expiryEl) {
    expiryEl.textContent = rules.expiryDays !== undefined ? `${rules.expiryDays} days` : "unavailable";
  }
}

function renderEarnState(data, tokenData) {
  renderRulesFromConfig(data.rules);

  const tokenLive = Boolean(
    tokenData?.contractAddress && tokenData.contractAddress !== "unavailable"
  );
  const prelaunchEl = document.getElementById("earn-prelaunch");
  const liveBody = document.getElementById("earn-live-sections");

  const statusEl = document.getElementById("snapshot-status");
  const summaryEl = document.getElementById("today-summary");
  const claimBtn = document.getElementById("claim-btn");
  const claimReasonEl = document.getElementById("claim-reason");

  if (!tokenLive && !data.hasTodaySnapshot && (!data.history || data.history.length === 0)) {
    if (prelaunchEl) prelaunchEl.hidden = false;
    if (liveBody) liveBody.hidden = true;
    if (claimBtn) {
      claimBtn.hidden = true;
      claimBtn.disabled = true;
    }
    if (statusEl) {
      statusEl.textContent =
        "No $STACKIO token is deployed yet. The daily pool is empty until launch.";
    }
    return;
  }

  if (prelaunchEl) prelaunchEl.hidden = true;
  if (liveBody) liveBody.hidden = false;

  if (data.hasTodaySnapshot && data.today) {
    statusEl.textContent = `Today's snapshot (${data.today.day}) ran at ${new Date(data.today.createdAt).toLocaleString()}.`;
    summaryEl.hidden = false;
    document.getElementById("today-day").textContent = data.today.day;
    const blockEl = document.getElementById("today-block");
    blockEl.textContent = String(data.today.block);
    blockEl.href = `${EXPLORER_BASE}/block/${data.today.block}`;
    document.getElementById("today-pool").textContent = formatMoney(data.today.poolMicro, 6);
    document.getElementById("today-revenue").textContent = formatMoney(data.today.revenueMicro, 6);
    document.getElementById("today-fees").textContent = formatMoney(data.today.feesMicro, 6);
    document.getElementById("today-wallets").textContent = String(data.today.wallets);
    document.getElementById("today-claimed").textContent = formatMoney(data.today.claimedMicro, 6);
  } else {
    summaryEl.hidden = true;
    const lastText = data.lastSnapshotAt
      ? `Last snapshot ran at ${new Date(data.lastSnapshotAt).toLocaleString()}.`
      : "No snapshot has run yet.";
    statusEl.textContent = `Snapshot has not run yet today (${data.todayDay}). ${lastText}`;
  }

  const authNote = document.getElementById("earn-auth-note");
  const detailsEl = document.getElementById("earn-account-details");

  if (!data.account) {
    authNote.hidden = false;
    detailsEl.hidden = true;
  } else {
    authNote.hidden = true;
    detailsEl.hidden = false;
    document.getElementById("earn-address").textContent = data.account.address;
    document.getElementById("earn-balance").textContent =
      data.account.currentUnits === "unavailable"
        ? "unavailable"
        : `${data.account.currentUnits} STACKIO`;

    const share = data.account.share;
    if (share) {
      document.getElementById("earn-eligible").textContent = `${formatUnits(share.eligible, 18)} STACKIO`;
      document.getElementById("earn-source-ref").textContent = `day ${share.day}, block ${share.block}`;
      document.getElementById("earn-rank").textContent = `#${share.rank}`;
      document.getElementById("earn-claimable").textContent = formatMoney(share.claimableMicro, 6);
      const canClaim = share.claimableMicro > 0 && share.claimedAt === null;
      claimBtn.hidden = false;
      claimBtn.disabled = !canClaim;
      if (claimReasonEl) {
        claimReasonEl.hidden = canClaim;
        claimReasonEl.textContent =
          share.claimedAt !== null
            ? `Claimed on ${new Date(share.claimedAt).toLocaleString()}.`
            : "Claimable balance for the latest snapshot is zero.";
      }
    } else {
      document.getElementById("earn-eligible").textContent = "Not eligible in latest snapshot";
      document.getElementById("earn-source-ref").textContent = "no snapshot share";
      document.getElementById("earn-rank").textContent = "—";
      document.getElementById("earn-claimable").textContent = "None";
      claimBtn.hidden = false;
      claimBtn.disabled = true;
      if (claimReasonEl) {
        claimReasonEl.hidden = false;
        claimReasonEl.textContent =
          "No claimable share exists for this address in the latest snapshot.";
      }
    }

    const lotsList = document.getElementById("lots-list");
    lotsList.replaceChildren();
    if (data.account.lots === "unavailable") {
      const li = document.createElement("li");
      li.className = "data-row";
      li.innerHTML = "";
      const k = document.createElement("span");
      k.className = "data-k";
      k.textContent = "Lots";
      const v = document.createElement("span");
      v.className = "data-v";
      v.textContent = "unavailable";
      li.append(k, v);
      lotsList.appendChild(li);
    } else if (data.account.lots.length === 0) {
      const li = document.createElement("li");
      li.className = "data-row";
      const k = document.createElement("span");
      k.className = "data-k";
      k.textContent = "Lots";
      const v = document.createElement("span");
      v.className = "data-v";
      v.textContent = "No active earned credit lots";
      li.append(k, v);
      lotsList.appendChild(li);
    } else {
      for (const lot of data.account.lots) {
        const li = document.createElement("li");
        li.className = "data-row";
        const k = document.createElement("span");
        k.className = "data-k";
        k.textContent = `${lot.day} (expires ${new Date(lot.expiresAt).toLocaleDateString()})`;
        const v = document.createElement("span");
        v.className = "data-v";
        v.textContent = `${formatMoney(lot.leftMicro, 6)} / ${formatMoney(lot.amountMicro, 6)}`;
        li.append(k, v);
        lotsList.appendChild(li);
      }
    }
  }

  const tbody = document.getElementById("history-tbody");
  if (tbody) {
    tbody.replaceChildren();
    if (!data.history || data.history.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.textContent = "No snapshot history yet.";
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const row of data.history) {
        const tr = document.createElement("tr");
        const cells = [
          ["Day", row.day, false],
          ["Block", String(row.block), true],
          ["Pool", formatMoney(row.poolMicro, 6), true],
          ["Claimed", formatMoney(row.claimedMicro, 6), true],
          ["Wallets", String(row.wallets), true]
        ];
        for (const [label, val, isNum] of cells) {
          const td = document.createElement("td");
          td.setAttribute("data-label", label);
          td.textContent = val;
          td.className = isNum ? "num" : "mono";
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
    }
  }
}

function renderLeaderboard(board) {
  const metaEl = document.getElementById("leaderboard-meta");
  const tbody = document.getElementById("leaderboard-tbody");
  if (!tbody) return;
  tbody.replaceChildren();

  if (!board.day || !board.leaders || board.leaders.length === 0) {
    metaEl.textContent = "No snapshot leaderboard available yet.";
    return;
  }
  metaEl.textContent = `Snapshot day ${board.day}, block ${board.block}.`;
  for (const leader of board.leaders) {
    const tr = document.createElement("tr");
    const cells = [
      ["Rank", `#${leader.rank}`, false],
      ["Wallet", leader.address, false],
      ["Eligible", `${formatUnits(leader.eligible, 18)} STACKIO`, true],
      ["Share", formatMoney(leader.shareMicro, 6), true]
    ];
    for (const [label, val, isNum] of cells) {
      const td = document.createElement("td");
      td.setAttribute("data-label", label);
      td.textContent = val;
      td.className = isNum ? "num" : "mono";
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

async function loadAll() {
  const stateBox = document.getElementById("earn-state");
  if (stateBox) {
    renderLoadingState(stateBox, 3);
    stateBox.hidden = false;
  }

  const [earnRes, boardRes, tokenRes] = await Promise.all([
    fetch("/api/earn", { credentials: "same-origin" }).catch(() => null),
    fetch("/api/earn/leaderboard", { credentials: "same-origin" }).catch(() => null),
    fetch("/api/token", { credentials: "same-origin" }).catch(() => null)
  ]);

  if (!earnRes || !earnRes.ok) {
    if (stateBox) {
      renderErrorState(
        stateBox,
        earnRes ? `Earn endpoint returned HTTP ${earnRes.status}.` : "Network error loading Earn state.",
        loadAll
      );
      stateBox.hidden = false;
    }
    return;
  }

  if (stateBox) stateBox.hidden = true;
  const earnData = await earnRes.json();
  const tokenData = tokenRes && tokenRes.ok ? await tokenRes.json() : null;
  renderEarnState(earnData, tokenData);

  if (boardRes && boardRes.ok) {
    renderLeaderboard(await boardRes.json());
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const claimBtn = document.getElementById("claim-btn");
  const notice = document.getElementById("claim-notice");

  claimBtn?.addEventListener("click", async () => {
    claimBtn.disabled = true;
    notice.hidden = true;
    try {
      const data = await apiPostJson("/api/earn/claim", {});
      notice.hidden = false;
      if (data.claimed) {
        notice.className = "notice notice-ok";
        notice.textContent = `Claimed ${formatMoney(data.claimedMicro, 6)} credit for ${data.day}.`;
      } else {
        notice.className = "notice";
        notice.textContent = data.alreadyClaimed
          ? `Already claimed for ${data.day}.`
          : "No claimable credit available.";
      }
      await loadAll();
    } catch (err) {
      notice.hidden = false;
      notice.className = "notice notice-err";
      notice.textContent = err.message;
      showToast(err.message, true);
      claimBtn.disabled = false;
    }
  });

  await loadAll();
});
