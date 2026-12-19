import { buildAuthMessage } from "./auth-message.js";
import { apiPostJson, showToast } from "./ui.js";

const SUPPORTED_WALLETS = [
  {
    id: "metamask",
    name: "MetaMask",
    rdns: ["io.metamask", "io.metamask.flask"],
    icon: "/brand/wallets/metamask.svg",
    installUrl: "https://metamask.io/download/"
  },
  {
    id: "phantom",
    name: "Phantom",
    rdns: ["app.phantom"],
    icon: "/brand/wallets/phantom.svg",
    installUrl: "https://phantom.com/download"
  },
  {
    id: "rabby",
    name: "Rabby",
    rdns: ["io.rabby"],
    icon: "/brand/wallets/rabby.svg",
    installUrl: "https://rabby.io/"
  },
  {
    id: "coinbase",
    name: "Coinbase Wallet",
    rdns: ["com.coinbase.wallet"],
    icon: "/brand/wallets/coinbase.svg",
    installUrl: "https://www.coinbase.com/wallet/downloads"
  },
  {
    id: "okx",
    name: "OKX Wallet",
    rdns: ["com.okex.wallet"],
    icon: "/brand/wallets/okx.svg",
    installUrl: "https://www.okx.com/web3"
  },
  {
    id: "trust",
    name: "Trust Wallet",
    rdns: ["com.trustwallet.app"],
    icon: "/brand/wallets/trust.svg",
    installUrl: "https://trustwallet.com/download"
  },
  {
    id: "rainbow",
    name: "Rainbow",
    rdns: ["me.rainbow"],
    icon: "/brand/wallets/rainbow.svg",
    installUrl: "https://rainbow.me/download"
  },
  {
    id: "brave",
    name: "Brave Wallet",
    rdns: ["com.brave.wallet"],
    icon: "/brand/wallets/brave.svg",
    installUrl: "https://brave.com/wallet/"
  }
];

function safeDataImageIcon(icon) {
  return typeof icon === "string" && /^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,/i.test(icon)
    ? icon
    : null;
}

function matchFallbackProvider(ethereum) {
  const candidates = [];
  if (Array.isArray(ethereum?.providers)) {
    candidates.push(...ethereum.providers);
  }
  if (ethereum) {
    candidates.push(ethereum);
  }
  if (window.phantom?.ethereum) {
    candidates.push(window.phantom.ethereum);
  }
  if (window.okxwallet) {
    candidates.push(window.okxwallet);
  }
  if (window.trustwallet) {
    candidates.push(window.trustwallet);
  }

  const matched = new Map();
  for (const provider of candidates) {
    if (!provider || typeof provider.request !== "function") {
      continue;
    }
    if (provider.isPhantom && !matched.has("phantom")) {
      matched.set("phantom", provider);
    } else if (provider.isRabby && !matched.has("rabby")) {
      matched.set("rabby", provider);
    } else if (provider.isOkxWallet && !matched.has("okx")) {
      matched.set("okx", provider);
    } else if ((provider.isTrust || provider.isTrustWallet) && !matched.has("trust")) {
      matched.set("trust", provider);
    } else if (provider.isRainbow && !matched.has("rainbow")) {
      matched.set("rainbow", provider);
    } else if (provider.isBraveWallet && !matched.has("brave")) {
      matched.set("brave", provider);
    } else if (provider.isCoinbaseWallet && !matched.has("coinbase")) {
      matched.set("coinbase", provider);
    } else if (
      provider.isMetaMask &&
      !provider.isPhantom &&
      !provider.isRabby &&
      !provider.isOkxWallet &&
      !provider.isTrust &&
      !provider.isRainbow &&
      !provider.isBraveWallet &&
      !provider.isCoinbaseWallet &&
      !matched.has("metamask")
    ) {
      matched.set("metamask", provider);
    }
  }
  return matched;
}

export function discoverWallets(timeoutMs = 250) {
  return new Promise((resolve) => {
    const announced = new Map();

    function onAnnounce(event) {
      const detail = event?.detail;
      const rdns = detail?.info?.rdns;
      const provider = detail?.provider;
      if (!rdns || !provider) {
        return;
      }
      announced.set(rdns, {
        provider,
        name: typeof detail.info.name === "string" ? detail.info.name : rdns,
        icon: safeDataImageIcon(detail.info.icon)
      });
    }

    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));

    window.setTimeout(() => {
      window.removeEventListener("eip6963:announceProvider", onAnnounce);

      const fallback = matchFallbackProvider(window.ethereum);
      const matchedRdns = new Set();

      const results = SUPPORTED_WALLETS.map((wallet) => {
        let entry = null;
        for (const id of wallet.rdns) {
          if (announced.has(id)) {
            entry = announced.get(id);
            matchedRdns.add(id);
            break;
          }
        }
        const provider = entry?.provider || fallback.get(wallet.id) || null;
        return {
          id: wallet.id,
          name: wallet.name,
          icon: entry?.icon || wallet.icon,
          installed: Boolean(provider),
          provider,
          installUrl: wallet.installUrl
        };
      });

      for (const [rdns, entry] of announced.entries()) {
        if (matchedRdns.has(rdns)) continue;
        results.push({
          id: rdns,
          name: entry.name,
          icon: entry.icon || "/brand/mark.svg",
          installed: true,
          provider: entry.provider,
          installUrl: null
        });
      }

      results.sort((a, b) => Number(b.installed) - Number(a.installed));
      resolve(results);
    }, timeoutMs);
  });
}

function extractErrorCode(err) {
  return err?.code ?? err?.data?.originalError?.code ?? err?.cause?.code ?? null;
}

export async function ensureChain(provider, chainConfig) {
  if (!chainConfig?.chainIdHex) {
    throw new Error("Missing chain configuration from server");
  }

  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: chainConfig.chainIdHex }]
    });
  } catch (err) {
    if (extractErrorCode(err) !== 4902) {
      throw err;
    }
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: chainConfig.chainIdHex,
          chainName: chainConfig.chainName,
          nativeCurrency: chainConfig.nativeCurrency,
          rpcUrls: chainConfig.rpcUrls,
          blockExplorerUrls: chainConfig.blockExplorerUrls
        }
      ]
    });
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: chainConfig.chainIdHex }]
    });
  }
}

export async function getActiveWalletProvider(expectedAddress, chainConfig) {
  const wallets = await discoverWallets();
  const installed = wallets.filter((w) => w.installed && w.provider);
  let chosen = null;

  for (const w of installed) {
    try {
      const accts = await w.provider.request({ method: "eth_accounts" });
      if (
        Array.isArray(accts) &&
        accts.some((a) => a.toLowerCase() === expectedAddress.toLowerCase())
      ) {
        chosen = w.provider;
        break;
      }
    } catch {
      // Ignore provider read errors and try the next installed wallet.
    }
  }
  if (!chosen && installed.length > 0) {
    chosen = installed[0].provider;
  }
  if (!chosen) {
    throw new Error("No EVM wallet found. Install MetaMask, Phantom, Rabby, or Coinbase Wallet.");
  }

  const accounts = await chosen.request({ method: "eth_requestAccounts" });
  const active = accounts?.[0];
  if (!active || active.toLowerCase() !== expectedAddress.toLowerCase()) {
    throw new Error(
      `Switch your wallet account to ${expectedAddress.slice(0, 6)}...${expectedAddress.slice(-4)} to sign this transaction.`
    );
  }
  await ensureChain(chosen, chainConfig);
  return chosen;
}

function clearSessionViewCache() {
  try {
    window.sessionStorage.removeItem("stackio_acct_cache");
    window.sessionStorage.removeItem("stackio_gpu_prices");
    window.sessionStorage.removeItem("stackio_gpu_market");
  } catch {
    // Ignore storage errors.
  }
}

export async function signInWithProvider(provider) {
  if (!provider || typeof provider.request !== "function") {
    throw new Error("Wallet provider is not available");
  }

  const acctRes = await fetch("/api/account", { credentials: "same-origin" });
  const acctData = await acctRes.json().catch(() => null);
  if (!acctRes.ok || !acctData?.chain) {
    throw new Error("Failed to load chain configuration");
  }

  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const address = accounts?.[0];
  if (!address || typeof address !== "string") {
    throw new Error("No wallet account selected");
  }

  await ensureChain(provider, acctData.chain);

  const challenge = await apiPostJson("/api/nonce", { address });
  const message = buildAuthMessage({
    domain: challenge.domain,
    address,
    chainId: challenge.chainId,
    nonce: challenge.nonce,
    issuedAt: challenge.issuedAt,
    expiresAt: challenge.expiresAt
  });

  const signature = await provider.request({
    method: "personal_sign",
    params: [message, address]
  });

  await apiPostJson("/api/auth", { address, signature });
  clearSessionViewCache();
  window.location.reload();
}

export async function logout() {
  await apiPostJson("/api/logout", {});
  clearSessionViewCache();
  window.location.reload();
}

export async function renderWalletPicker(container, { onError } = {}) {
  const wallets = await discoverWallets();
  container.replaceChildren();

  for (const wallet of wallets) {
    const row = document.createElement("div");
    row.className = wallet.installed ? "wallet-row" : "wallet-row is-missing";

    const meta = document.createElement("div");
    meta.className = "wallet-meta";

    const icon = document.createElement("img");
    icon.className = "wallet-icon";
    icon.src = wallet.icon || "/brand/mark.svg";
    icon.alt = "";
    icon.width = 28;
    icon.height = 28;

    const labelWrap = document.createElement("div");
    labelWrap.className = "wallet-label-wrap";

    const nameEl = document.createElement("span");
    nameEl.className = "wallet-name";
    nameEl.textContent = wallet.name;

    const statusEl = document.createElement("span");
    statusEl.className = "wallet-status";
    statusEl.textContent = wallet.installed ? "Detected" : "Not installed";

    labelWrap.append(nameEl, statusEl);
    meta.append(icon, labelWrap);
    row.appendChild(meta);

    if (wallet.installed) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-primary";
      button.textContent = "Connect";
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          await signInWithProvider(wallet.provider);
        } catch (err) {
          button.disabled = false;
          if (onError) {
            onError(err);
          } else {
            showToast(err.message, true);
          }
        }
      });
      row.appendChild(button);
    } else if (wallet.installUrl) {
      const link = document.createElement("a");
      link.href = wallet.installUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "btn btn-secondary";
      link.textContent = "Install";
      row.appendChild(link);
    }

    container.appendChild(row);
  }
}

async function initHeaderWalletState() {
  const connectBtn = document.querySelector("[data-connect-open]");
  const logoutBtn = document.querySelector("[data-logout]");
  const accountChip = document.querySelector("[data-session-address]");
  const modal = document.getElementById("wallet-modal");
  const picker = document.querySelector("[data-wallet-picker]");
  const closeBtn = document.querySelector("[data-modal-close]");

  if (logoutBtn) {
    logoutBtn.addEventListener("click", () => {
      logout();
    });
  }

  if (connectBtn && modal) {
    connectBtn.addEventListener("click", () => {
      if (picker) {
        renderWalletPicker(picker);
      }
      modal.showModal();
    });
  }

  if (closeBtn && modal) {
    closeBtn.addEventListener("click", () => {
      modal.close();
    });
  }

  if (modal) {
    modal.addEventListener("click", (event) => {
      if (event.target !== modal) return;
      const rect = modal.getBoundingClientRect();
      const clickedOutside =
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom;
      if (clickedOutside) {
        modal.close();
      }
    });
  }

  if (picker && !modal) {
    renderWalletPicker(picker);
  }

  function applyAuthUi(authenticated, address) {
    if (accountChip) {
      accountChip.textContent = "";
      accountChip.hidden = true;
    }
    if (authenticated && address) {
      if (connectBtn) connectBtn.hidden = true;
      if (logoutBtn) {
        logoutBtn.classList.remove("btn-secondary");
        logoutBtn.classList.add("btn-primary");
        logoutBtn.hidden = false;
      }
    } else {
      if (connectBtn) connectBtn.hidden = false;
      if (logoutBtn) logoutBtn.hidden = true;
    }
  }

  try {
    const cached = JSON.parse(window.sessionStorage.getItem("stackio_acct_cache") || "null");
    if (cached && Date.now() - cached.t < 60_000) {
      applyAuthUi(Boolean(cached.authenticated), cached.address || null);
    }
  } catch {
    // Ignore storage errors.
  }

  const res = await fetch("/api/account", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    return;
  }
  const acct = await res.json();
  try {
    window.sessionStorage.setItem(
      "stackio_acct_cache",
      JSON.stringify({ t: Date.now(), authenticated: Boolean(acct.authenticated), address: acct.address || null })
    );
  } catch {
    // Ignore storage errors.
  }
  applyAuthUi(Boolean(acct.authenticated), acct.address || null);
}

document.addEventListener("DOMContentLoaded", () => {
  initHeaderWalletState();
});
