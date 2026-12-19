const ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

export function escapeHtml(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch]);
}

export function formatMoney(
  smallestUnit,
  decimals = 6,
  { prefix = "$", minFractionDigits = 2, maxFractionDigits = decimals } = {}
) {
  if (smallestUnit === "unavailable" || smallestUnit === null || smallestUnit === undefined) {
    return "unavailable";
  }
  let raw;
  try {
    raw = BigInt(smallestUnit);
  } catch {
    return "unavailable";
  }

  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fracFull = (abs % scale).toString().padStart(decimals, "0");

  let frac = fracFull.slice(0, maxFractionDigits).replace(/0+$/, "");
  if (frac.length < minFractionDigits) {
    frac = frac.padEnd(minFractionDigits, "0");
  }
  const formatted = frac.length > 0 ? `${whole}.${frac}` : whole.toString();
  return `${negative ? "-" : ""}${prefix}${formatted}`;
}

export function formatUnits(smallestUnit, decimals = 18) {
  if (smallestUnit === "unavailable" || smallestUnit === null || smallestUnit === undefined) {
    return "unavailable";
  }
  try {
    const scale = 10n ** BigInt(decimals);
    const whole = BigInt(smallestUnit) / scale;
    return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  } catch {
    return "unavailable";
  }
}

export function readCookie(name) {
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const val = trimmed.slice(prefix.length);
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

export async function getCsrfToken() {
  let token = readCookie("stackio_csrf");
  if (!token) {
    await fetch("/api/account", { credentials: "same-origin" });
    token = readCookie("stackio_csrf");
  }
  if (!token) {
    throw new Error("Unable to read CSRF token");
  }
  return token;
}

export async function apiPostJson(path, body) {
  const csrf = await getCsrfToken();
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrf
    },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export async function apiDelete(path) {
  const csrf = await getCsrfToken();
  const res = await fetch(path, {
    method: "DELETE",
    credentials: "same-origin",
    headers: {
      "x-csrf-token": csrf
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function showToast(message, isError = false) {
  let region = document.getElementById("toast-region");
  if (!region) {
    region = document.createElement("div");
    region.id = "toast-region";
    region.className = "toast-region";
    region.setAttribute("aria-live", "polite");
    document.body.appendChild(region);
  }
  const toast = document.createElement("div");
  toast.className = isError ? "toast is-error" : "toast";
  toast.textContent = message;
  region.appendChild(toast);
  window.setTimeout(() => {
    toast.remove();
  }, 4000);
}

export function bindDialogFocusRestore(dialog) {
  if (!dialog || dialog.dataset.focusBound === "1") {
    return;
  }
  dialog.dataset.focusBound = "1";
  let returnTarget = null;
  const origShowModal = dialog.showModal.bind(dialog);
  dialog.showModal = () => {
    returnTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    origShowModal();
  };
  dialog.addEventListener("close", () => {
    if (returnTarget && document.contains(returnTarget)) {
      returnTarget.focus();
    }
    returnTarget = null;
  });
}

export function renderLoadingState(container, rows = 3) {
  if (!container) return;
  container.replaceChildren();
  const box = document.createElement("div");
  box.className = "state-loading";
  box.setAttribute("role", "status");
  box.setAttribute("aria-label", "Loading");
  for (let i = 0; i < rows; i += 1) {
    const bar = document.createElement("div");
    bar.className = i % 2 === 1 ? "skel-row is-short" : "skel-row";
    box.appendChild(bar);
  }
  container.appendChild(box);
}

export function renderEmptyState(container, message, actionLabel, onActionOrHref) {
  if (!container) return;
  container.replaceChildren();
  const box = document.createElement("div");
  box.className = "state-empty";
  const text = document.createElement("p");
  text.className = "muted small";
  text.style.margin = "0";
  text.textContent = message;
  box.appendChild(text);

  if (actionLabel && onActionOrHref) {
    if (typeof onActionOrHref === "string") {
      const link = document.createElement("a");
      link.className = "btn btn-ghost";
      link.href = onActionOrHref;
      link.textContent = actionLabel;
      box.appendChild(link);
    } else if (typeof onActionOrHref === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-ghost";
      btn.textContent = actionLabel;
      btn.addEventListener("click", onActionOrHref);
      box.appendChild(btn);
    }
  }
  container.appendChild(box);
}

export function renderErrorState(container, message, onRetry) {
  if (!container) return;
  container.replaceChildren();
  const box = document.createElement("div");
  box.className = "state-error";
  box.setAttribute("role", "alert");

  const text = document.createElement("p");
  text.className = "small";
  text.style.margin = "0";
  text.textContent = message || "Unable to load data.";
  box.appendChild(text);

  if (typeof onRetry === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-danger";
    btn.textContent = "Retry";
    btn.addEventListener("click", onRetry);
    box.appendChild(btn);
  }
  container.appendChild(box);
}

export function initCopyButtons() {
  document.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-copy-target], [data-copy-text]");
    if (!btn) {
      return;
    }
    let text = btn.getAttribute("data-copy-text") || "";
    const targetId = btn.getAttribute("data-copy-target");
    if (!text && targetId) {
      const target = document.getElementById(targetId);
      text = target ? (target.value ?? target.textContent ?? "").trim() : "";
    }
    if (!text || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      const original = btn.textContent;
      btn.textContent = "Copied";
      showToast("Copied to clipboard.");
      window.setTimeout(() => {
        btn.textContent = original;
      }, 1500);
    } catch {
      showToast("Clipboard copy failed.", true);
    }
  });
}

export function initTabs() {
  for (const tablist of document.querySelectorAll('[role="tablist"]')) {
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    function activate(tab) {
      for (const t of tabs) {
        const selected = t === tab;
        t.setAttribute("aria-selected", selected ? "true" : "false");
        t.tabIndex = selected ? 0 : -1;
        const panelId = t.getAttribute("aria-controls");
        const panel = panelId ? document.getElementById(panelId) : null;
        if (panel) {
          panel.hidden = !selected;
        }
      }
    }

    tablist.addEventListener("click", (event) => {
      const tab = event.target.closest('[role="tab"]');
      if (tab) {
        activate(tab);
      }
    });

    tablist.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx === -1) {
        return;
      }
      let nextIdx = idx;
      if (event.key === "ArrowRight") {
        nextIdx = (idx + 1) % tabs.length;
      } else if (event.key === "ArrowLeft") {
        nextIdx = (idx - 1 + tabs.length) % tabs.length;
      } else if (event.key === "Home") {
        nextIdx = 0;
      } else if (event.key === "End") {
        nextIdx = tabs.length - 1;
      } else {
        return;
      }
      event.preventDefault();
      tabs[nextIdx].focus();
      activate(tabs[nextIdx]);
    });
  }
}

export function initNavMenu() {
  const toggle = document.querySelector("[data-nav-toggle]");
  const railMenu = document.querySelector("[data-rail-menu]");
  const nav = document.getElementById("site-nav");
  if (!nav) {
    return;
  }

  let openerEl = null;

  function setMenu(open) {
    if (toggle) {
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    }
    if (railMenu) {
      railMenu.setAttribute("aria-expanded", open ? "true" : "false");
    }
    nav.classList.toggle("is-open", open);
    if (open) {
      openerEl = document.activeElement instanceof HTMLElement ? document.activeElement : toggle;
      const firstFocusable = nav.querySelector("a, button:not([hidden])");
      if (firstFocusable instanceof HTMLElement) {
        firstFocusable.focus();
      }
    } else if (openerEl && document.contains(openerEl)) {
      openerEl.focus();
      openerEl = null;
    }
  }

  function flipMenu() {
    const expanded = toggle?.getAttribute("aria-expanded") === "true";
    setMenu(!expanded);
  }

  toggle?.addEventListener("click", flipMenu);
  railMenu?.addEventListener("click", flipMenu);

  document.addEventListener("keydown", (event) => {
    if (!nav.classList.contains("is-open")) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setMenu(false);
      return;
    }
    if (event.key === "Tab" && window.innerWidth < 1024) {
      const focusables = Array.from(
        nav.querySelectorAll('a, button:not([disabled]):not([hidden])')
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });
}

export function initChromeBars() {
  const bar = document.querySelector(".announce-bar");
  const closeBtn = document.querySelector("[data-announce-close]");
  const header = document.querySelector(".site-header");
  let dismissed = false;

  try {
    dismissed = window.sessionStorage.getItem("stackio_announce_dismissed") === "1";
  } catch {
    dismissed = false;
  }

  if (dismissed && bar) {
    bar.classList.add("is-hidden");
  }

  closeBtn?.addEventListener("click", () => {
    dismissed = true;
    bar?.classList.add("is-hidden");
    try {
      window.sessionStorage.setItem("stackio_announce_dismissed", "1");
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  });

  function syncScrollChrome() {
    const y = window.scrollY;
    if (header) {
      header.classList.toggle("is-scrolled", y > 40);
    }
    if (bar && !dismissed) {
      bar.classList.toggle("is-hidden", y > 40);
    }
  }

  syncScrollChrome();
  window.addEventListener("scroll", syncScrollChrome, { passive: true });
}

export function initRevealObserver() {
  const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const targets = Array.from(document.querySelectorAll(".rv, [data-reveal]"));
  if (prefersReduced || targets.length === 0 || !("IntersectionObserver" in window)) {
    for (const el of targets) {
      el.classList.add("is-in", "is-revealed");
    }
    return;
  }
  document.documentElement.classList.add("js-anim");
  const vh = window.innerHeight || 800;
  const remaining = [];
  for (const el of targets) {
    const rect = el.getBoundingClientRect();
    if (rect.top < vh * 0.95 && rect.bottom > 0) {
      el.classList.add("is-in", "is-revealed");
    } else {
      remaining.push(el);
    }
  }
  if (remaining.length === 0) {
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-in", "is-revealed");
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.1 }
  );
  for (const el of remaining) {
    observer.observe(el);
  }
}

export function initRightRail() {
  const dial = document.querySelector(".rail-dial");
  const dialLabel = document.querySelector("[data-rail-label]");
  const sections = Array.from(document.querySelectorAll("[data-rail-section]"));
  if (!dial || !dialLabel || sections.length === 0 || !("IntersectionObserver" in window)) {
    return;
  }

  const offsets = ["0%", "31%", "62%"];
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const idx = sections.indexOf(entry.target);
          const name = entry.target.getAttribute("data-rail-section") || "";
          dialLabel.textContent = name;
          dial.style.top = offsets[Math.min(idx, offsets.length - 1)] || "0%";
        }
      }
    },
    { threshold: 0.5 }
  );

  for (const sec of sections) {
    observer.observe(sec);
  }
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

function hexToRgbTuple(hex) {
  const clean = hex.trim().replace("#", "");
  if (clean.length !== 6) {
    return [20, 72, 56];
  }
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function initDotField() {
  const canvas = document.getElementById("dot-field");
  if (!canvas) {
    return;
  }
  const page = document.body?.getAttribute("data-page") || "";
  if (page === "check") {
    return;
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return;
  }

  const isHome = page === "home";
  const isChat = page === "chat";

  const styles = getComputedStyle(document.documentElement);
  const forestRgb = hexToRgbTuple(styles.getPropertyValue("--forest"));
  const accentRgb = hexToRgbTuple(styles.getPropertyValue("--accent"));
  const reducedMotion =
    window.matchMedia("(prefers-reduced-motion: reduce)").matches || isChat;

  let width = window.innerWidth;
  let height = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  let cachedScrollY = window.scrollY;
  let smoothP = Math.min(Math.max(cachedScrollY / Math.max(1, height), 0), 2);
  let pointerX = -9999;
  let pointerY = -9999;
  let smoothX = -9999;
  let smoothY = -9999;
  let pointerActive = false;
  let rafId = null;
  let pulseTimer = null;
  let resizeTimer = null;

  const pulses = [];

  function spawnPulse(now) {
    if (pulses.length >= 4 || document.hidden) {
      return;
    }
    pulses.push({
      x: Math.random() * width,
      y: Math.random() * height,
      start: now
    });
  }

  function resizeCanvas() {
    width = window.innerWidth;
    height = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
  }

  function sampleSectionParams(p) {
    if (!isHome) {
      return { spacing: 34, alpha: 0.08, driftX: 0 };
    }
    const mobile = width <= 900;
    if (mobile) {
      return { spacing: 36, alpha: 0.14, driftX: 0 };
    }
    if (p <= 1) {
      const t = easeInOutCubic(p);
      return {
        spacing: 28 + (22 - 28) * t,
        alpha: 0.14 + (0.18 - 0.14) * t,
        driftX: -40 * t
      };
    }
    const t = easeInOutCubic(p - 1);
    return {
      spacing: 22 + (34 - 22) * t,
      alpha: 0.18 + (0.10 - 0.18) * t,
      driftX: -40 + 40 * t
    };
  }

  function drawFrame(now) {
    if (isHome) {
      const targetP = Math.min(Math.max(cachedScrollY / Math.max(1, height), 0), 2);
      smoothP += (targetP - smoothP) * 0.08;
    }

    if (!reducedMotion && pointerActive && width > 900) {
      if (smoothX < -1000) {
        smoothX = pointerX;
        smoothY = pointerY;
      } else {
        smoothX += (pointerX - smoothX) * 0.06;
        smoothY += (pointerY - smoothY) * 0.06;
      }
    }

    const { spacing, alpha, driftX } = sampleSectionParams(smoothP);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    for (let i = pulses.length - 1; i >= 0; i -= 1) {
      if (now - pulses[i].start > 1400) {
        pulses.splice(i, 1);
      }
    }

    const cols = Math.ceil(width / spacing) + 3;
    const rows = Math.ceil(height / spacing) + 2;
    const startX = (driftX % spacing) - spacing;
    const usePointer = !reducedMotion && pointerActive && width > 900;
    const hasPulses = !reducedMotion && pulses.length > 0;

    // Batch un-highlighted background dots into two paths instead of ~2,500 per-dot fills.
    const highlighted = [];
    ctx.fillStyle = `rgba(${forestRgb[0]}, ${forestRgb[1]}, ${forestRgb[2]}, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    for (let row = 0; row < rows; row += 1) {
      const baseY = row * spacing;
      for (let col = 0; col < cols; col += 1) {
        if (col % 11 === 0) continue;
        const baseX = startX + col * spacing;
        let special = false;
        let dotRadius = 1.1;
        let dotAlpha = alpha;
        let drawX = baseX;
        let drawY = baseY;

        if (usePointer) {
          const dx = baseX - smoothX;
          const dy = baseY - smoothY;
          if (Math.abs(dx) < 140 && Math.abs(dy) < 140) {
            const dist = Math.hypot(dx, dy);
            if (dist < 140) {
              special = true;
              const k = 1 - dist / 140;
              const smoothK = k * k * (3 - 2 * k);
              dotRadius = 1.1 + (2.6 - 1.1) * smoothK;
              dotAlpha = Math.max(dotAlpha, 0.55 * smoothK);
              if (dist > 0.001) {
                const push = 3 * smoothK;
                drawX += (dx / dist) * push;
                drawY += (dy / dist) * push;
              }
            }
          }
        }

        if (hasPulses) {
          for (const pulse of pulses) {
            const age = (now - pulse.start) / 1400;
            if (age < 0 || age > 1) continue;
            const ringR = age * 220;
            const distToPulse = Math.hypot(baseX - pulse.x, baseY - pulse.y);
            const band = Math.abs(distToPulse - ringR);
            if (band < 32) {
              special = true;
              const lift = (1 - band / 32) * (1 - age) * 0.35;
              dotAlpha = Math.min(0.65, dotAlpha + lift);
            }
          }
        }

        if (special) {
          highlighted.push([drawX, drawY, dotRadius, dotAlpha, forestRgb]);
        } else {
          ctx.moveTo(baseX + 1.1, baseY);
          ctx.arc(baseX, baseY, 1.1, 0, Math.PI * 2);
        }
      }
    }
    ctx.fill();

    ctx.fillStyle = `rgba(${accentRgb[0]}, ${accentRgb[1]}, ${accentRgb[2]}, ${(alpha * 0.5).toFixed(3)})`;
    ctx.beginPath();
    for (let col = 0; col < cols; col += 11) {
      const baseX = startX + col * spacing;
      for (let row = 0; row < rows; row += 1) {
        const baseY = row * spacing;
        let special = false;
        let dotRadius = 1.1;
        let dotAlpha = alpha * 0.5;
        let drawX = baseX;
        let drawY = baseY;

        if (usePointer) {
          const dx = baseX - smoothX;
          const dy = baseY - smoothY;
          if (Math.abs(dx) < 140 && Math.abs(dy) < 140) {
            const dist = Math.hypot(dx, dy);
            if (dist < 140) {
              special = true;
              const k = 1 - dist / 140;
              const smoothK = k * k * (3 - 2 * k);
              dotRadius = 1.1 + (2.6 - 1.1) * smoothK;
              dotAlpha = Math.max(dotAlpha, 0.275 * smoothK);
              if (dist > 0.001) {
                const push = 3 * smoothK;
                drawX += (dx / dist) * push;
                drawY += (dy / dist) * push;
              }
            }
          }
        }

        if (hasPulses) {
          for (const pulse of pulses) {
            const age = (now - pulse.start) / 1400;
            if (age < 0 || age > 1) continue;
            const ringR = age * 220;
            const distToPulse = Math.hypot(baseX - pulse.x, baseY - pulse.y);
            const band = Math.abs(distToPulse - ringR);
            if (band < 32) {
              special = true;
              const lift = (1 - band / 32) * (1 - age) * 0.35;
              dotAlpha = Math.min(0.65, dotAlpha + lift);
            }
          }
        }

        if (special) {
          highlighted.push([drawX, drawY, dotRadius, dotAlpha, accentRgb]);
        } else {
          ctx.moveTo(baseX + 1.1, baseY);
          ctx.arc(baseX, baseY, 1.1, 0, Math.PI * 2);
        }
      }
    }
    ctx.fill();

    for (const [hx, hy, hr, ha, hrgb] of highlighted) {
      ctx.fillStyle = `rgba(${hrgb[0]}, ${hrgb[1]}, ${hrgb[2]}, ${ha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, Math.PI * 2);
      ctx.fill();
    }

    const pointerSettled = !usePointer || (Math.abs(pointerX - smoothX) < 0.5 && Math.abs(pointerY - smoothY) < 0.5);
    const homeSettled = !isHome || Math.abs(Math.min(Math.max(cachedScrollY / Math.max(1, height), 0), 2) - smoothP) < 0.002;
    const needsNextFrame = !reducedMotion && !document.hidden && (!pointerSettled || !homeSettled || pulses.length > 0);
    if (needsNextFrame) {
      rafId = window.requestAnimationFrame(drawFrame);
    } else {
      rafId = null;
    }
  }

  function startLoop() {
    if (reducedMotion || document.hidden || rafId !== null) {
      return;
    }
    rafId = window.requestAnimationFrame(drawFrame);
  }

  function stopLoop() {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  resizeCanvas();
  drawFrame(performance.now());

  if (!reducedMotion) {
    const pulseMs = isHome ? 900 : 2500;
    pulseTimer = window.setInterval(() => {
      spawnPulse(performance.now());
      startLoop();
    }, pulseMs);
    window.addEventListener(
      "pointermove",
      (event) => {
        if (width <= 900) return;
        pointerX = event.clientX;
        pointerY = event.clientY;
        pointerActive = true;
        startLoop();
      },
      { passive: true }
    );
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    });
    startLoop();
  }

  if (isHome) {
    window.addEventListener(
      "scroll",
      () => {
        cachedScrollY = window.scrollY;
        startLoop();
      },
      { passive: true }
    );
  }

  window.addEventListener("resize", () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeCanvas();
      if (reducedMotion) {
        drawFrame(performance.now());
      }
    }, 150);
  });
}

function initDocsToc() {
  if (document.body?.getAttribute("data-page") !== "docs") {
    return;
  }
  const desktopList = document.getElementById("docs-toc-list");
  const mobileList = document.getElementById("docs-toc-mobile-list");
  const headings = Array.from(document.querySelectorAll(".reading-wrap h2[id]"));
  if (headings.length === 0 || (!desktopList && !mobileList)) {
    return;
  }

  const linkPairs = [];
  for (const h2 of headings) {
    const id = h2.id;
    const text = h2.textContent || "";
    for (const targetList of [desktopList, mobileList]) {
      if (!targetList) continue;
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = `#${id}`;
      a.textContent = text;
      li.appendChild(a);
      targetList.appendChild(li);
      linkPairs.push({ id, link: a });
    }
  }

  if (!("IntersectionObserver" in window)) {
    return;
  }

  function setCurrent(activeId) {
    for (const item of linkPairs) {
      const current = item.id === activeId;
      item.link.classList.toggle("is-current", current);
      if (current) {
        item.link.setAttribute("aria-current", "location");
      } else {
        item.link.removeAttribute("aria-current");
      }
    }
  }

  setCurrent(headings[0].id);

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          setCurrent(entry.target.id);
        }
      }
    },
    { rootMargin: "-15% 0px -70% 0px", threshold: 0 }
  );

  for (const h2 of headings) {
    observer.observe(h2);
  }
}

export async function fetchCatalogueModels() {
  const res = await fetch("/api/models", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) {
    return null;
  }
  return res.json();
}

async function hydrateHome() {
  const [data, earnRes] = await Promise.all([
    fetchCatalogueModels(),
    fetch("/api/earn", { credentials: "same-origin" }).catch(() => null)
  ]);

  if (data) {
    const models = data.models || [];
    const freeModels = models.filter((m) => m.tier === "free");
    const paid = models.filter((m) => m.inMicro > 0);
    const lowestIn = paid.length > 0 ? Math.min(...paid.map((m) => m.inMicro)) : null;

    const countEl = document.getElementById("stat-models-count");
    const lowestEl = document.getElementById("stat-lowest-price");
    const freeEl = document.getElementById("stat-free-count");

    if (models.length === 0) {
      if (countEl) countEl.textContent = "No models synced yet";
      if (lowestEl) lowestEl.textContent = "No paid models listed";
      if (freeEl) freeEl.textContent = "No free models listed";
    } else {
      if (countEl) countEl.textContent = String(models.length);
      if (lowestEl) {
        lowestEl.textContent = lowestIn !== null ? formatMoney(lowestIn, 6) : "unavailable";
      }
      if (freeEl) freeEl.textContent = String(freeModels.length);
    }
  }

  if (earnRes && earnRes.ok) {
    const earn = await earnRes.json();
    const poolEl = document.getElementById("home-earn-pool");
    if (poolEl) {
      if (earn.hasTodaySnapshot && earn.today) {
        poolEl.textContent = `${formatMoney(earn.today.poolMicro, 6)} (day ${earn.today.day}, block ${earn.today.block})`;
      } else {
        poolEl.textContent = earn.lastSnapshotAt
          ? `Pending today (last snapshot ${new Date(earn.lastSnapshotAt).toLocaleString()})`
          : "No snapshot recorded yet";
      }
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  for (const dialog of document.querySelectorAll("dialog.modal")) {
    bindDialogFocusRestore(dialog);
  }
  initNavMenu();
  initChromeBars();
  initCopyButtons();
  initTabs();
  initRevealObserver();
  initRightRail();
  initDotField();
  initDocsToc();

  const page = document.body?.getAttribute("data-page");
  if (page === "home") {
    hydrateHome();
  }
});
