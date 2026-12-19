import { fetchCatalogueModels, formatMoney } from "./ui.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const INK_CIRCLES = [
  { cx: 150, cy: 330, delay: 0 },
  { cx: 340, cy: 600, delay: 120 },
  { cx: 250, cy: 120, delay: 220 },
  { cx: 90, cy: 760, delay: 300 },
  { cx: 400, cy: 250, delay: 360 },
  { cx: 260, cy: 860, delay: 420 },
  { cx: 230, cy: 470, delay: 180 }
];

const MODULES = [
  {
    id: "chat",
    code: "01",
    short: "CHAT",
    title: "AI Chat",
    sub: "PAY PER TOKEN / STREAMING",
    meta: "01 — WORKSPACE · USDG",
    cardInfo: "Stream frontier AI models with integer USDG holds and instant refunds.",
    cardMetric: "0% Markup · Free guest tier",
    href: "/chat",
    cta: "OPEN AI CHAT →",
    altHref: "/models",
    altCta: "BROWSE MODELS",
    motif: "stream",
    dark: false,
    synopsis:
      "Stream frontier and open AI models inside a distraction-free workspace. Every reply opens an integer hold in USDG, settles to exact input and output tokens, and refunds the remainder immediately.",
    facts: [
      ["Billing", "Exact per-token settle & refund"],
      ["Guest trial", "Free-tier models without wallet"],
      ["Markup", "0% over upstream cost"],
      ["Catalog models", "Loading..."]
    ],
    credit: "Live streaming meter powered by Stackio Postgres holds."
  },
  {
    id: "models",
    code: "02",
    short: "MODELS",
    title: "Model Catalogue",
    sub: "OPEN & FRONTIER / 0% MARKUP",
    meta: "02 — CATALOGUE · USDG",
    cardInfo: "Transparent per-1M token pricing refreshed automatically from upstream.",
    cardMetric: "Loading active models...",
    href: "/models",
    cta: "BROWSE MODELS →",
    altHref: "/chat",
    altCta: "TRY IN CHAT",
    motif: "grid",
    dark: true,
    synopsis:
      "Every model listed on Stackio is refreshed automatically from upstream and priced transparently per million input and output tokens with zero markup added.",
    facts: [
      ["Models active", "Loading..."],
      ["Lowest input / 1M", "Loading..."],
      ["Free-tier models", "Loading..."],
      ["Price guard", "Fail-closed 90m freshness check"]
    ],
    credit: "Fail-closed price guard checks freshness before every call."
  },
  {
    id: "buy",
    code: "03",
    short: "BUY",
    title: "Buy GPU Hours",
    sub: "LOCK HOURLY RATE / 30 · 90 · 180 DAYS",
    meta: "03 — ROBINHOOD CHAIN · USDG",
    cardInfo: "Lock RTX 4090, A100, H100, H200 & B200 hourly USDG rates on mainnet.",
    cardMetric: "H100 / hr: Loading...",
    href: "/buy",
    cta: "BUY GPU HOURS →",
    altHref: "/market",
    altCta: "OPEN MARKET",
    motif: "hourglass",
    dark: false,
    synopsis:
      "Lock today's GPU median hourly rate for 30, 90, or 180 days across RTX 4090, A100 80GB, H100, H200, and B200. Pay directly with Wallet USDG on Robinhood Chain Mainnet (4663) or Stackio USDG credit.",
    facts: [
      ["H100 market / hr", "Loading..."],
      ["Lock terms", "30d (+2%) · 90d (+6%) · 180d (+12%)"],
      ["Payment", "Direct Wallet USDG (4663) or Credit"],
      ["Expiry floor", "Market minus 5%, reserve-capped"]
    ],
    credit: "Direct ERC-20 USDG mainnet transfer verified on Robinhood Chain."
  },
  {
    id: "market",
    code: "04",
    short: "MKT",
    title: "GPU Market",
    sub: "SECONDARY ORDERBOOK / P2P USDG",
    meta: "04 — PEER TO PEER · USDG",
    cardInfo: "Peer-to-peer GPU orderbook settled wallet-to-wallet in USDG.",
    cardMetric: "0% Fee · P2P USDG",
    href: "/market",
    cta: "TRADE ON MARKET →",
    altHref: "/buy",
    altCta: "MINT NEW HOURS",
    motif: "market",
    dark: true,
    synopsis:
      "List unused GPU hours at your own hourly USDG rate or buy discounted series directly from other holders wallet-to-wallet on Robinhood Chain Mainnet.",
    facts: [
      ["GPUs tracked", "8 hardware tiers"],
      ["Open listings", "Loading..."],
      ["Market fee", "0% wallet-to-wallet settlement"],
      ["Reserve lock", "Atomic claim prevents double-fills"]
    ],
    credit: "Atomic lot reservations prevent double-fills across buyers."
  },
  {
    id: "hours",
    code: "05",
    short: "LOTS",
    title: "My Hours",
    sub: "PORTFOLIO / EXPIRY SWAP-BACK",
    meta: "05 — HOLDINGS · USDG",
    cardInfo: "Track locked hour lots, sell active lots, or swap expired hours back.",
    cardMetric: "Blockscout verified lots",
    href: "/hours",
    cta: "VIEW MY HOURS →",
    altHref: "/market",
    altCta: "SELL ON MARKET",
    motif: "stack",
    dark: false,
    synopsis:
      "Track every GPU hour lot you bought or traded, compare your locked hourly rate against live market medians, sell active lots on the market, or swap expired unused hours back for USDG credit.",
    facts: [
      ["Settlement records", "Blockscout explorer links"],
      ["Active lots", "Sell anytime on Market"],
      ["Expired lots", "Instant swap-back to USDG credit"],
      ["Chain ID", "4663 (Robinhood Chain Mainnet)"]
    ],
    credit: "Nothing wasted: unused expired hours return floor value."
  },
  {
    id: "topup",
    code: "06",
    short: "USDG",
    title: "Top Up USDG",
    sub: "MAINNET DEPOSIT / ACCOUNT BALANCE",
    meta: "06 — ROBINHOOD CHAIN · USDG",
    cardInfo: "Gasless EIP-3009 USDG credit deposit keyed uniquely by payer and nonce.",
    cardMetric: "Min $1 · Max $500 USDG",
    href: "/topup",
    cta: "TOP UP CREDIT →",
    altHref: "/account",
    altCta: "VIEW ACCOUNT",
    motif: "coin",
    dark: true,
    synopsis:
      "Fund your Stackio account with USDG on Robinhood Chain (chain 4663). Sign one EIP-3009 transfer authorization without paying gas, keyed uniquely by payer and nonce.",
    facts: [
      ["Token", "USDG (0x5fc5...168 · 6 decimals)"],
      ["Top-up bounds", "$1 to $500 USDG per quote"],
      ["Replay guard", "Primary-keyed by payer:nonce"],
      ["Ledger invariant", "Sum of rows equals balance"]
    ],
    credit: "Zero custody keys; non-replayable authorization."
  },
  {
    id: "earn",
    code: "07",
    short: "EARN",
    title: "Hold to Earn",
    sub: "DAILY CREDIT POOL / NO LOCKUP",
    meta: "07 — SNAPSHOT · STACKIO",
    cardInfo: "Hold $STACKIO in your wallet to claim a daily 00:00 UTC credit pool.",
    cardMetric: "Min 1,000 STACKIO · 30d",
    href: "/earn",
    cta: "OPEN EARN POOL →",
    altHref: "/token",
    altCta: "TOKEN DETAILS",
    motif: "leaf",
    dark: false,
    synopsis:
      "Hold $STACKIO in your own wallet with no staking contract or lockup. Each UTC day at 00:00 UTC, eligible wallets earn a claimable compute credit share from platform revenue and trading fees.",
    facts: [
      ["Today's pool", "Loading..."],
      ["Pool sources", "50% net revenue + 10% fees + rollover"],
      ["Eligibility rule", "Minimum 1,000 STACKIO (lower of 2 days)"],
      ["Expiry", "30 days, spent before purchased credit"]
    ],
    credit: "Calculated from verifiable chain Transfer logs and Postgres snapshots."
  },
  {
    id: "token",
    code: "08",
    short: "TOK",
    title: "$STACKIO Token",
    sub: "ON-CHAIN SUPPLY / RULES",
    meta: "08 — ROBINHOOD CHAIN · ERC-20",
    cardInfo: "Live total supply, pool exclusions, and full Hold-to-Earn rules.",
    cardMetric: "Chain 4663 · ERC-20",
    href: "/token",
    cta: "VIEW TOKEN PAGE →",
    altHref: "/earn",
    altCta: "EARN RULES",
    motif: "ring",
    dark: true,
    synopsis:
      "Plain specification of $STACKIO on Robinhood Chain: total supply read live from chain, contract and pool exclusions, and the complete Hold-to-Earn accounting rules without projections.",
    facts: [
      ["Chain", "Robinhood Chain (4663)"],
      ["Excluded wallets", "Smart contracts & LP pools"],
      ["No projections", "Zero estimated APY or yield claims"],
      ["Disclaimer", "Utility compute credit eligibility only"]
    ],
    credit: "Every figure read live from chain or Postgres at request time."
  },
  {
    id: "docs",
    code: "09",
    short: "API",
    title: "Developer API",
    sub: "OPENAI SHAPE / V1 ENDPOINTS",
    meta: "09 — API.STACKIO.WIN · V1",
    cardInfo: "OpenAI-compatible /v1/chat/completions & /v1/models on api.stackio.win.",
    cardMetric: "Bearer sk_stackio_ Auth",
    href: "/docs",
    cta: "READ API DOCS →",
    altHref: "/keys",
    altCta: "MANAGE KEYS",
    motif: "terminal",
    dark: false,
    synopsis:
      "Drop-in OpenAI-compatible endpoints served on api.stackio.win/v1. Switch your base URL, authenticate with a Bearer sk_stackio key, and pay exact per-token cost in USDG.",
    facts: [
      ["Base URL", "https://api.stackio.win/v1"],
      ["Endpoints", "/v1/models · /v1/chat/completions"],
      ["Streaming", "SSE stream=true & JSON stream=false"],
      ["Auth isolation", "Bearer only; zero cookies on /v1/*"]
    ],
    credit: "Zero cookies on /v1/*; strict Bearer hash authentication."
  },
  {
    id: "keys",
    code: "10",
    short: "KEY",
    title: "API Keys",
    sub: "SHA-256 HASHED / SPEND CAPS",
    meta: "10 — ACCESS CONTROL · USDG",
    cardInfo: "SHA-256 hashed Bearer keys with per-key USDG spend caps & instant revoke.",
    cardMetric: "Shown once · Instant revoke",
    href: "/keys",
    cta: "OPEN API KEYS →",
    altHref: "/docs",
    altCta: "API QUICKSTART",
    motif: "key",
    dark: true,
    synopsis:
      "Issue scoped API keys with optional per-key USDG spend caps. Full secrets are displayed once at creation, stored solely as SHA-256 digests, and revoked immediately.",
    facts: [
      ["Format", "sk_stackio_<base58> (32 random bytes)"],
      ["Storage", "SHA-256 hash + last 4 characters"],
      ["Controls", "Optional hard spend cap per key"],
      ["Revocation", "Immediate on next request"]
    ],
    credit: "Constant-time lookup; wrong and revoked keys return identical 401."
  },
  {
    id: "security",
    code: "11",
    short: "SEC",
    title: "Security & Custody",
    sub: "BOUNDS / FAIL-CLOSED METER",
    meta: "11 — ARCHITECTURE · STACKIO",
    cardInfo: "Integer BIGINT ledger, snapshot-locked holds, strict CSP & Postgres limits.",
    cardMetric: "No float · Sum checked",
    href: "/security",
    cta: "SECURITY OVERVIEW →",
    altHref: "/disclosures",
    altCta: "DISCLOSURES",
    motif: "shield",
    dark: false,
    synopsis:
      "Every dollar stays an integer in USDG micro-units. Price snapshots lock on hold open, startup bounds reject out-of-range configuration, and double-submit CSRF plus Postgres rate limits guard every route.",
    facts: [
      ["Money type", "BIGINT micro-units (1e6 = $1)"],
      ["CSP", "No unsafe-inline in script-src"],
      ["Holds", "Snapshot price locked at open"],
      ["Ledger audit", "Continuous sum verification sweep"]
    ],
    credit: "Session cookies are HttpOnly, Secure, SameSite=Strict."
  },
  {
    id: "check",
    code: "12",
    short: "CHK",
    title: "Official Check",
    sub: "ANTI-PHISHING / VERIFIER",
    meta: "12 — VERIFICATION · STACKIO",
    cardInfo: "Verify official Stackio domains, USDG contract, treasury & @Stackio_win.",
    cardMetric: "Anti-phishing chain check",
    href: "/check",
    cta: "VERIFY ADDRESS →",
    altHref: "/account",
    altCta: "MY ACCOUNT",
    motif: "check",
    dark: true,
    synopsis:
      "Paste any contract address, domain, URL, or social handle to confirm whether it belongs to Stackio, catch homoglyph or look-alike domains, and inspect token metadata directly from chain.",
    facts: [
      ["Checks", "Contracts · Domains · Handles"],
      ["Look-alike scan", "Edit distance & homoglyphs"],
      ["Official X", "https://x.com/Stackio_win"],
      ["Chain lookup", "Reads symbol & name live on-chain"]
    ],
    credit: "Verify official @Stackio_win links and USDG contracts before signing."
  }
];

function createMotifSvg(motif, dark, strokeColor) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 200 220");
  svg.setAttribute("aria-hidden", "true");
  const accent = dark ? "#C8A24A" : "#1E6049";
  const fillBg = dark ? "#144838" : "#F2EBDA";

  const frame = document.createElementNS(SVG_NS, "rect");
  frame.setAttribute("x", "10");
  frame.setAttribute("y", "10");
  frame.setAttribute("width", "180");
  frame.setAttribute("height", "200");
  frame.setAttribute("fill", fillBg);
  frame.setAttribute("stroke", strokeColor);
  frame.setAttribute("stroke-width", "2");
  svg.appendChild(frame);

  const add = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    svg.appendChild(el);
    return el;
  };

  if (motif === "hourglass") {
    add("polygon", { points: "55,44 145,44 100,110", fill: accent, stroke: strokeColor, "stroke-width": 2 });
    add("polygon", { points: "100,110 145,176 55,176", fill: "none", stroke: strokeColor, "stroke-width": 2 });
    add("line", { x1: 46, y1: 44, x2: 154, y2: 44, stroke: strokeColor, "stroke-width": 3 });
    add("line", { x1: 46, y1: 176, x2: 154, y2: 176, stroke: strokeColor, "stroke-width": 3 });
  } else if (motif === "market") {
    [42, 74, 106, 138].forEach((x, idx) => {
      const h = [72, 118, 94, 132][idx];
      add("rect", {
        x,
        y: 172 - h,
        width: 20,
        height: h,
        fill: idx === 3 ? accent : "none",
        stroke: strokeColor,
        "stroke-width": 2
      });
    });
    add("path", { d: "M36 96 L74 72 L114 86 L158 46", fill: "none", stroke: strokeColor, "stroke-width": 2.5 });
  } else if (motif === "stream") {
    [54, 82, 110, 138, 166].forEach((y, idx) => {
      add("rect", {
        x: 34,
        y,
        width: [110, 82, 132, 94, 68][idx],
        height: 12,
        fill: idx % 2 === 0 ? accent : "none",
        stroke: strokeColor,
        "stroke-width": 1.8
      });
    });
  } else if (motif === "grid") {
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 3; c += 1) {
        add("rect", {
          x: 42 + c * 42,
          y: 50 + r * 42,
          width: 30,
          height: 30,
          fill: (r + c) % 2 === 0 ? accent : "none",
          stroke: strokeColor,
          "stroke-width": 2
        });
      }
    }
  } else if (motif === "stack") {
    [0, 1, 2].forEach((i) => {
      add("polygon", {
        points: `100,${44 + i * 38} 162,${70 + i * 38} 100,${96 + i * 38} 38,${70 + i * 38}`,
        fill: i === 0 ? accent : "none",
        stroke: strokeColor,
        "stroke-width": 2
      });
    });
  } else if (motif === "coin" || motif === "ring") {
    add("circle", { cx: 100, cy: 110, r: 58, fill: "none", stroke: strokeColor, "stroke-width": 2.5 });
    add("circle", { cx: 100, cy: 110, r: 34, fill: accent, stroke: strokeColor, "stroke-width": 2 });
    add("line", { x1: 100, y1: 38, x2: 100, y2: 182, stroke: strokeColor, "stroke-width": 1.5 });
  } else if (motif === "terminal") {
    add("rect", { x: 30, y: 52, width: 140, height: 116, fill: "none", stroke: strokeColor, "stroke-width": 2 });
    add("path", { d: "M48 92 L70 110 L48 128", fill: "none", stroke: accent, "stroke-width": 4 });
    add("line", { x1: 84, y1: 128, x2: 132, y2: 128, stroke: strokeColor, "stroke-width": 4 });
  } else if (motif === "key") {
    add("circle", { cx: 74, cy: 110, r: 28, fill: accent, stroke: strokeColor, "stroke-width": 2.5 });
    add("line", { x1: 102, y1: 110, x2: 162, y2: 110, stroke: strokeColor, "stroke-width": 3 });
    add("line", { x1: 136, y1: 110, x2: 136, y2: 132, stroke: strokeColor, "stroke-width": 3 });
    add("line", { x1: 154, y1: 110, x2: 154, y2: 126, stroke: strokeColor, "stroke-width": 3 });
  } else if (motif === "shield") {
    add("path", {
      d: "M100 40 L154 62 V114 C154 148 128 172 100 184 C72 172 46 148 46 114 V62 Z",
      fill: accent,
      stroke: strokeColor,
      "stroke-width": 2.5
    });
    add("path", { d: "M78 112 L94 128 L126 94", fill: "none", stroke: strokeColor, "stroke-width": 4 });
  } else if (motif === "check") {
    add("circle", { cx: 100, cy: 110, r: 54, fill: "none", stroke: strokeColor, "stroke-width": 2.5 });
    add("path", { d: "M74 112 L94 132 L130 88", fill: "none", stroke: accent, "stroke-width": 5 });
  } else {
    // Geometric leaf mark inspired by Stackio emblem
    add("path", { d: "M100 110 A36 36 0 0 1 100 38 V110 Z", fill: accent, stroke: strokeColor, "stroke-width": 1.8 });
    add("path", { d: "M100 110 A36 36 0 0 1 172 110 H100 Z", fill: "none", stroke: strokeColor, "stroke-width": 1.8 });
    add("path", { d: "M100 110 A36 36 0 0 1 100 182 V110 Z", fill: accent, stroke: strokeColor, "stroke-width": 1.8 });
    add("path", { d: "M100 110 A36 36 0 0 1 28 110 H100 Z", fill: "none", stroke: strokeColor, "stroke-width": 1.8 });
  }

  return svg;
}

function buildPosterArtIntoGroup(group, mod) {
  group.replaceChildren();
  const dark = mod.dark;
  const bg = dark ? "#0E3228" : "#FAF6EC";
  const fg = dark ? "#FAF6EC" : "#144838";
  const accent = "#C8A24A";

  const add = (tag, attrs, text) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    if (text !== undefined) el.textContent = text;
    group.appendChild(el);
    return el;
  };

  add("rect", { x: 0, y: 0, width: 474, height: 900, fill: bg, stroke: fg, "stroke-width": 4 });
  add("line", { x1: 28, y1: 68, x2: 446, y2: 68, stroke: fg, "stroke-width": 2 });
  add("text", {
    x: 28,
    y: 48,
    fill: fg,
    "font-family": "monospace",
    "font-size": 16,
    "letter-spacing": 3
  }, `STACKIO ARCHIVE · ${mod.code}`);
  add("text", {
    x: 446,
    y: 48,
    fill: accent,
    "text-anchor": "end",
    "font-family": "monospace",
    "font-size": 16
  }, mod.short);

  const motif = createMotifSvg(mod.motif, dark, fg);
  motif.setAttribute("x", "57");
  motif.setAttribute("y", "130");
  motif.setAttribute("width", "360");
  motif.setAttribute("height", "396");
  group.appendChild(motif);

  add("text", {
    x: 28,
    y: 620,
    fill: fg,
    "font-family": "sans-serif",
    "font-weight": 700,
    "font-size": 46
  }, mod.title.toUpperCase());

  add("text", {
    x: 28,
    y: 662,
    fill: accent,
    "font-family": "monospace",
    "font-size": 15,
    "letter-spacing": 2
  }, mod.sub);

  add("text", {
    x: 28,
    y: 716,
    fill: fg,
    "font-family": "monospace",
    "font-size": 14,
    opacity: 0.88
  }, mod.cardMetric);

  add("line", { x1: 28, y1: 816, x2: 446, y2: 816, stroke: fg, "stroke-width": 2 });
  add("text", {
    x: 28,
    y: 856,
    fill: fg,
    "font-family": "monospace",
    "font-size": 15,
    "letter-spacing": 2
  }, "ROBINHOOD CHAIN · USDG");
  add("rect", { x: 368, y: 834, width: 78, height: 32, fill: "none", stroke: fg, "stroke-width": 2 });
  add("text", {
    x: 407,
    y: 855,
    fill: fg,
    "text-anchor": "middle",
    "font-family": "monospace",
    "font-size": 14
  }, "STACKIO");
}

function createTapeElement(mod, virtualIndex, copyIndex) {
  const tape = document.createElement("div");
  tape.className = "tape";
  tape.dataset.virtualIndex = String(virtualIndex);
  tape.dataset.moduleIndex = String(virtualIndex % MODULES.length);

  const spine = document.createElement("div");
  spine.className = copyIndex % 2 === 1 ? "tape-face tape-sp is-alt" : "tape-face tape-sp";

  const spMark = document.createElement("img");
  spMark.className = "tape-sp-mark";
  spMark.src = "/brand/mark.svg";
  spMark.alt = "";

  const spTitle = document.createElement("span");
  spTitle.className = "tape-sp-title";
  spTitle.textContent = mod.title;

  const spFoot = document.createElement("span");
  spFoot.className = "tape-sp-foot";
  spFoot.textContent = mod.code;

  spine.append(spMark, spTitle, spFoot);

  const cover = document.createElement("div");
  cover.className = mod.dark ? "tape-face tape-cv is-dark" : "tape-face tape-cv";

  const cvTop = document.createElement("div");
  cvTop.className = "tape-cv-top";
  const topLeft = document.createElement("span");
  topLeft.textContent = "STACKIO";
  const topRight = document.createElement("span");
  topRight.textContent = mod.code;
  cvTop.append(topLeft, topRight);

  const cvKicker = document.createElement("div");
  cvKicker.className = "tape-cv-kicker";
  cvKicker.textContent = mod.sub;

  const cvArt = document.createElement("div");
  cvArt.className = "tape-cv-art";
  cvArt.appendChild(createMotifSvg(mod.motif, mod.dark, mod.dark ? "#FAF6EC" : "#144838"));

  const cvTitle = document.createElement("h2");
  cvTitle.className = "tape-cv-title";
  cvTitle.textContent = mod.title;

  const cvDesc = document.createElement("p");
  cvDesc.className = "tape-cv-desc";
  cvDesc.textContent = mod.cardInfo;

  const cvMetric = document.createElement("div");
  cvMetric.className = "tape-cv-metric";
  cvMetric.textContent = mod.cardMetric;

  const cvBottom = document.createElement("div");
  cvBottom.className = "tape-cv-bottom";
  const botLeft = document.createElement("span");
  botLeft.textContent = "OPEN SECTION →";
  const botBadge = document.createElement("span");
  botBadge.className = "tape-cv-badge";
  botBadge.textContent = mod.short;
  cvBottom.append(botLeft, botBadge);

  cover.append(cvTop, cvKicker, cvArt, cvTitle, cvDesc, cvMetric, cvBottom);
  tape.append(spine, cover);

  return { el: tape, spine, cover, metricEl: cvMetric, modId: mod.id, lift: 0 };
}

function initCurvedArchive() {
  const probe = document.getElementById("arch-probe");
  const shelf = document.getElementById("arch-shelf");
  const stage = document.getElementById("arch-stage");
  const playRing = document.getElementById("arch-play-ring");
  const prevBtn = document.getElementById("arch-prev");
  const nextBtn = document.getElementById("arch-next");
  const capTitle = document.getElementById("cap-title");
  const capSub = document.getElementById("cap-sub");
  const capMeta = document.getElementById("cap-meta");
  const timeline = document.getElementById("arch-timeline");
  const tlTicks = document.getElementById("arch-tl-ticks");
  const tlDot = document.getElementById("arch-tl-dot");
  const cursor = document.getElementById("arch-cursor");

  const detail = document.getElementById("arch-detail");
  const detailClose = document.getElementById("detail-close");
  const detailPrev = document.getElementById("detail-prev");
  const detailNext = document.getElementById("detail-next");
  const detailCounter = document.getElementById("detail-counter");
  const detailSub = document.getElementById("detail-sub");
  const detailTitle = document.getElementById("detail-title");
  const detailMeta = document.getElementById("detail-meta");
  const detailSynopsis = document.getElementById("detail-synopsis");
  const detailFacts = document.getElementById("detail-facts");
  const detailCredit = document.getElementById("detail-credit");
  const detailCta = document.getElementById("detail-cta");
  const detailAltCta = document.getElementById("detail-alt-cta");
  const posterGroup = document.getElementById("detail-poster-group");
  const inkCircles = Array.from(document.querySelectorAll(".ink-circle"));

  if (!probe || !shelf || !stage) return;

  const N = MODULES.length;
  const TOTAL = N * 3;
  const P = 1400;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const easeArch = "cubic-bezier(0.2, 0.8, 0.2, 1)";
  const easeSheet = "cubic-bezier(0.76, 0, 0.18, 1)";

  // Open on index 2 (Buy GPU Hours) centered in middle copy (2 + 12 = 14)
  let T = 2 + N;
  let s = T;
  let activeModule = 2;
  let detailOpen = false;
  let detailAnims = [];
  let hoveredV = -1;

  let mx = window.innerWidth / 2;
  let my = window.innerHeight / 2;
  let curX = mx;
  let curY = my;
  let dotPos = 2;
  let tiltX = 0;
  let tiltY = 0;

  let dragging = false;
  let dragStartX = 0;
  let dragStartT = T;
  let dragMoved = false;
  let wheelSnapTimer = null;

  const tapes = [];
  for (let copy = 0; copy < 3; copy += 1) {
    for (let i = 0; i < N; i += 1) {
      const v = copy * N + i;
      const item = createTapeElement(MODULES[i], v, copy);
      tapes.push(item);
      stage.appendChild(item.el);
    }
  }

  // Build bottom module ruler ticks (01..12)
  function buildTimelineTicks() {
    if (!tlTicks) return;
    tlTicks.replaceChildren();
    MODULES.forEach((mod, i) => {
      const frac = i / (N - 1);
      const tick = document.createElement("span");
      const major = i === 0 || i === 2 || i === 5 || i === 8 || i === 11;
      tick.className = major ? "arch-tl-tick is-major" : "arch-tl-tick";
      tick.style.left = `${(frac * 100).toFixed(4)}%`;
      tlTicks.appendChild(tick);

      if (major) {
        const lbl = document.createElement("span");
        lbl.className = "arch-tl-num";
        if (i === 0) lbl.classList.add("is-first");
        if (i === N - 1) lbl.classList.add("is-last");
        if (i % 2 === 1 && i !== N - 1) lbl.classList.add("is-even");
        lbl.style.left = `${(frac * 100).toFixed(4)}%`;
        lbl.textContent = `${mod.code} ${mod.short}`;
        tlTicks.appendChild(lbl);
      }
    });
  }
  buildTimelineTicks();

  const floorEl = document.querySelector(".arch-floor");
  let H = 0;
  let ws = 0;
  let d = 0;
  let gap = 0;
  let U = 0;
  let XS = new Float64Array(0);
  let shelfCy = window.innerHeight * 0.36;

  function measureGeometry() {
    const rect = shelf.getBoundingClientRect();
    const probeH = probe.getBoundingClientRect().height || 340;
    H = Math.max(175, Math.min(probeH, Math.max(175, rect.height * 0.88)));
    ws = (H * 142) / 840;
    d = (H * 474) / 900;
    gap = H * 0.035;
    U = window.innerWidth < 768 ? H * 1.05 : H * 1.3;
    shelfCy = rect.top + rect.height / 2;

    if (floorEl) {
      floorEl.style.top = `${Math.round(shelfCy + H * 0.44)}px`;
    }
    if (capTitle && prevBtn && nextBtn) {
      const capTop = capTitle.getBoundingClientRect().top;
      const arrowTop = Math.round(capTop + Math.max(0, (capTitle.offsetHeight - 44) / 2));
      prevBtn.style.top = `${arrowTop}px`;
      nextBtn.style.top = `${arrowTop}px`;
    }

    for (const t of tapes) {
      t.spine.style.height = `${H}px`;
      t.spine.style.top = `${-H * 0.5}px`;
      t.spine.style.width = `${ws}px`;
      t.spine.style.left = `${-ws / 2}px`;
      t.spine.style.transform = `translateZ(${d / 2}px)`;

      t.cover.style.height = `${H}px`;
      t.cover.style.top = `${-H * 0.5}px`;
      t.cover.style.width = `${d}px`;
      t.cover.style.left = `${-d / 2}px`;
      t.cover.style.transform = `rotateY(90deg) translateZ(${ws / 2}px)`;
    }

    const steps = Math.ceil((3 * U) / 2) + 2;
    XS = new Float64Array(steps);
    let acc = 0;
    for (let i = 0; i < steps; i += 1) {
      XS[i] = acc;
      const u = i * 2;
      acc += 2 / (1 + Math.pow(u / U, 1.6));
    }
  }
  measureGeometry();
  window.addEventListener("resize", measureGeometry, { passive: true });

  function smoothstep(t) {
    const c = Math.max(0, Math.min(1, t));
    return c * c * (3 - 2 * c);
  }

  function relIndex(v, pos) {
    let r = ((v - pos) % TOTAL + TOTAL) % TOTAL;
    if (r >= TOTAL / 2) r -= TOTAL;
    return r;
  }

  function arcLength(r) {
    const b =
      Math.abs(r) < 1
        ? (r + Math.sin(Math.PI * r) / Math.PI) / 2
        : r > 0
          ? 0.5
          : -0.5;
    return r * (ws + gap) + (d - ws + 1.4 * gap) * b;
  }

  function scaleAt(u) {
    return 1 / (1 + Math.pow(Math.abs(u) / U, 1.6));
  }

  function screenX(u) {
    const absU = Math.abs(u);
    const idx = Math.min(XS.length - 1, Math.floor(absU / 2));
    return (u < 0 ? -1 : 1) * XS[idx];
  }

  function swapMaskText(maskEl, nextText, dir) {
    if (!maskEl) return;
    const prevSpans = Array.from(maskEl.children);
    const nextSpan = document.createElement("span");
    nextSpan.textContent = nextText;
    maskEl.appendChild(nextSpan);

    if (reducedMotion) {
      for (const old of prevSpans) old.remove();
      return;
    }

    const sign = dir >= 0 ? 1 : -1;
    nextSpan.animate(
      [{ transform: `translateY(${sign * 105}%)` }, { transform: "translateY(0)" }],
      { duration: 650, easing: easeArch, fill: "both" }
    );

    for (const old of prevSpans) {
      const anim = old.animate(
        [{ transform: getComputedStyle(old).transform || "none" }, { transform: `translateY(${-sign * 105}%)` }],
        { duration: 650, easing: easeArch, fill: "both" }
      );
      anim.onfinish = () => old.remove();
    }
  }

  function syncCaption(idx, dir) {
    const mod = MODULES[idx];
    swapMaskText(capTitle, mod.title, dir);
    swapMaskText(capSub, mod.sub, dir);
    swapMaskText(capMeta, mod.meta, dir);
    timeline?.setAttribute("aria-valuenow", String(idx + 1));
  }

  function getSettledCoverFace() {
    const centerV = ((Math.round(T) % TOTAL) + TOTAL) % TOTAL;
    return tapes[centerV]?.cover || null;
  }

  function coverRectToInset(rect) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const top = Math.max(0, Math.round(rect.top));
    const right = Math.max(0, Math.round(vw - rect.right));
    const bottom = Math.max(0, Math.round(vh - rect.bottom));
    const left = Math.max(0, Math.round(rect.left));
    return `inset(${top}px ${right}px ${bottom}px ${left}px round 3px)`;
  }

  function populateDetail(mod) {
    if (detailCounter) detailCounter.textContent = `${mod.code} / ${String(N).padStart(2, "0")}`;
    if (detailSub) detailSub.textContent = mod.sub;
    if (detailTitle) detailTitle.textContent = mod.title;
    if (detailMeta) detailMeta.textContent = mod.meta;
    if (detailSynopsis) detailSynopsis.textContent = mod.synopsis;
    if (detailCredit) detailCredit.textContent = mod.credit;
    if (detailCta) {
      detailCta.href = mod.href;
      detailCta.textContent = mod.cta;
    }
    if (detailAltCta) {
      detailAltCta.href = mod.altHref;
      detailAltCta.textContent = mod.altCta;
    }
    if (detailFacts) {
      detailFacts.replaceChildren();
      for (const [k, v] of mod.facts) {
        const li = document.createElement("li");
        const kSpan = document.createElement("span");
        kSpan.textContent = k;
        const vSpan = document.createElement("span");
        vSpan.textContent = v;
        li.append(kSpan, vSpan);
        detailFacts.appendChild(li);
      }
    }
    if (posterGroup) {
      buildPosterArtIntoGroup(posterGroup, mod);
    }
  }

  function openDetail(idx) {
    if (!detail) return;
    const modIdx = ((idx % N) + N) % N;
    T = Math.round(T);
    s = T;
    activeModule = modIdx;
    syncShelfLayout(performance.now(), 0.016);
    populateDetail(MODULES[modIdx]);
    detailOpen = true;

    for (const a of detailAnims) a.cancel();
    detailAnims = [];
    detail.style.clipPath = "";

    for (const c of inkCircles) {
      c.setAttribute("r", "0");
    }

    const coverFace = getSettledCoverFace();
    const startInset = coverFace
      ? coverRectToInset(coverFace.getBoundingClientRect())
      : "inset(25% 38% 25% 38% round 3px)";

    detail.hidden = false;
    detail.scrollTop = 0;

    if (reducedMotion) {
      detail.style.clipPath = "inset(0px round 0px)";
      for (const c of inkCircles) c.setAttribute("r", "720");
      detailClose?.focus();
      return;
    }

    try {
      const sheetAnim = detail.animate(
        [{ clipPath: startInset }, { clipPath: "inset(0px round 0px)" }],
        { duration: 850, easing: easeSheet, fill: "both" }
      );
      sheetAnim.onfinish = () => {
        detail.style.clipPath = "inset(0px round 0px)";
      };
      detailAnims.push(sheetAnim);
    } catch {
      detail.style.clipPath = "inset(0px round 0px)";
    }

    const textLines = Array.from(document.querySelectorAll(".arch-detail-line-inner"));
    textLines.forEach((line, i) => {
      try {
        const a = line.animate(
          [{ transform: "translateY(110%)" }, { transform: "translateY(0)" }],
          { duration: 750, delay: 420 + i * 65, easing: easeArch, fill: "both" }
        );
        detailAnims.push(a);
      } catch {}
    });

    inkCircles.forEach((circle, i) => {
      const delay = 360 + (INK_CIRCLES[i]?.delay ?? 0);
      try {
        const a = circle.animate(
          [{ r: "0px" }, { r: "720px" }],
          { duration: 1100, delay, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" }
        );
        a.onfinish = () => circle.setAttribute("r", "720");
        detailAnims.push(a);
      } catch {
        circle.setAttribute("r", "720");
      }
    });

    detailClose?.focus();
  }

  function closeDetail() {
    if (!detailOpen || !detail) return;
    detailOpen = false;

    for (const a of detailAnims) a.cancel();
    detailAnims = [];

    if (reducedMotion) {
      detail.style.clipPath = "";
      detail.hidden = true;
      return;
    }

    const coverFace = getSettledCoverFace();
    const endInset = coverFace
      ? coverRectToInset(coverFace.getBoundingClientRect())
      : "inset(25% 38% 25% 38% round 3px)";

    try {
      const anim = detail.animate(
        [{ clipPath: "inset(0px round 0px)" }, { clipPath: endInset }],
        { duration: 700, easing: easeSheet, fill: "both" }
      );
      detailAnims.push(anim);
      anim.onfinish = () => {
        for (const a of detailAnims) a.cancel();
        detailAnims = [];
        detail.style.clipPath = "";
        detail.hidden = true;
      };
    } catch {
      detail.style.clipPath = "";
      detail.hidden = true;
    }
  }

  function switchDetail(delta) {
    if (!detailOpen) return;
    T = Math.round(T) + delta;
    s = T;
    activeModule = ((Math.round(T) % N) + N) % N;
    syncCaption(activeModule, delta);
    populateDetail(MODULES[activeModule]);
    detail.scrollTop = 0;
  }

  function stepBy(delta) {
    if (detailOpen) return;
    const prevIdx = ((Math.round(T) % N) + N) % N;
    T = Math.round(T) + delta;
    if (reducedMotion) {
      s = T;
    }
    const nextIdx = ((Math.round(T) % N) + N) % N;
    if (nextIdx !== prevIdx) {
      activeModule = nextIdx;
      syncCaption(nextIdx, delta);
    }
  }

  prevBtn?.addEventListener("click", () => stepBy(-1));
  nextBtn?.addEventListener("click", () => stepBy(1));
  playRing?.addEventListener("click", (event) => {
    event.stopPropagation();
    openDetail(((Math.round(T) % N) + N) % N);
  });
  capTitle?.addEventListener("click", () => {
    openDetail(((Math.round(T) % N) + N) % N);
  });
  detailPrev?.addEventListener("click", () => switchDetail(-1));
  detailNext?.addEventListener("click", () => switchDetail(1));
  detailClose?.addEventListener("click", closeDetail);

  const isModalOpen = () => Boolean(document.querySelector("dialog[open]"));

  document.addEventListener("keydown", (event) => {
    if (isModalOpen()) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }
    if (event.key === "Escape" && detailOpen) {
      event.preventDefault();
      closeDetail();
      return;
    }
    if (detailOpen) {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        switchDetail(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        switchDetail(1);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepBy(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepBy(1);
    } else if (event.key === "Enter" && document.activeElement?.tagName !== "A" && document.activeElement?.tagName !== "BUTTON") {
      openDetail(activeModule);
    }
  });

  // Pointer drag, hover, click on shelf (do not capture pointer until real drag starts,
  // otherwise pointerup retargets event.target to shelf instead of the clicked .tape).
  let downTapeV = -1;
  let capturedPointerId = null;

  shelf.addEventListener("pointerdown", (event) => {
    if (detailOpen || isModalOpen() || event.button !== 0) return;
    dragging = true;
    dragStartX = event.clientX;
    dragStartT = T;
    dragMoved = false;
    const hitTape = event.target.closest?.(".tape");
    downTapeV = hitTape ? Number(hitTape.dataset.virtualIndex) : -1;
  });

  shelf.addEventListener("pointermove", (event) => {
    if (isModalOpen()) {
      hoveredV = -1;
      return;
    }
    mx = event.clientX;
    my = event.clientY;
    const targetTape = event.target.closest?.(".tape");
    hoveredV = targetTape ? Number(targetTape.dataset.virtualIndex) : -1;

    if (!dragging) return;
    const dx = event.clientX - dragStartX;
    if (!dragMoved && Math.abs(dx) > 8) {
      dragMoved = true;
      if (capturedPointerId === null && shelf.setPointerCapture) {
        try {
          shelf.setPointerCapture(event.pointerId);
          capturedPointerId = event.pointerId;
        } catch {}
      }
    }
    if (dragMoved) {
      T = dragStartT - dx / (ws + gap);
    }
  });

  function finishDrag(event) {
    if (!dragging) return;
    dragging = false;
    if (capturedPointerId !== null && shelf.hasPointerCapture?.(capturedPointerId)) {
      try {
        shelf.releasePointerCapture(capturedPointerId);
      } catch {}
    }
    capturedPointerId = null;

    if (dragMoved) {
      lastDragAt = Date.now();
      T = Math.round(T);
      if (reducedMotion) s = T;
      return;
    }

    const vw = window.innerWidth;
    const inCenterCover =
      Math.abs(event.clientX - vw / 2) <= 0.62 * d &&
      Math.abs(event.clientY - shelfCy) <= 0.56 * H;

    if (inCenterCover) {
      lastOpenAt = Date.now();
      openDetail(((Math.round(T) % N) + N) % N);
      return;
    }

    const hitEl = document.elementFromPoint(event.clientX, event.clientY)?.closest?.(".tape");
    const v = downTapeV >= 0 ? downTapeV : hitEl ? Number(hitEl.dataset.virtualIndex) : -1;
    downTapeV = -1;
    if (v < 0) return;

    const r = relIndex(v, T);
    if (Math.abs(r) < 0.45) {
      lastOpenAt = Date.now();
      openDetail(((Math.round(T) % N) + N) % N);
    } else {
      const targetT = Math.round(T + r);
      const dir = Math.sign(targetT - T) || 1;
      T = targetT;
      if (reducedMotion) s = T;
      const nextIdx = ((T % N) + N) % N;
      if (nextIdx !== activeModule) {
        activeModule = nextIdx;
        syncCaption(nextIdx, dir);
      }
    }
  }

  let lastDragAt = 0;
  let lastOpenAt = 0;

  shelf.addEventListener("pointerup", finishDrag);
  shelf.addEventListener("pointercancel", finishDrag);
  shelf.addEventListener("click", (event) => {
    if (detailOpen) return;
    if (Date.now() - lastDragAt < 200 || Date.now() - lastOpenAt < 250) return;
    const vw = window.innerWidth;
    const inCenterCover =
      Math.abs(event.clientX - vw / 2) <= 0.62 * d &&
      Math.abs(event.clientY - shelfCy) <= 0.56 * H;
    const clickedCover = Boolean(event.target.closest?.(".tape-cv"));
    if (inCenterCover || clickedCover) {
      openDetail(((Math.round(T) % N) + N) % N);
    }
  });
  shelf.addEventListener("mouseleave", () => {
    hoveredV = -1;
  });

  window.addEventListener(
    "pointermove",
    (event) => {
      if (isModalOpen()) return;
      mx = event.clientX;
      my = event.clientY;
    },
    { passive: true }
  );

  // Wheel scrubbing with 160ms snap
  shelf.addEventListener(
    "wheel",
    (event) => {
      if (detailOpen || isModalOpen()) return;
      event.preventDefault();
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      T += (delta / (ws + gap)) * 0.5;
      window.clearTimeout(wheelSnapTimer);
      wheelSnapTimer = window.setTimeout(() => {
        T = Math.round(T);
        if (reducedMotion) s = T;
      }, 160);
    },
    { passive: false }
  );

  // Timeline click navigation
  timeline?.addEventListener("click", (event) => {
    if (detailOpen) return;
    const rect = timeline.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    const targetMod = Math.round(frac * (N - 1));
    const curMod = ((Math.round(T) % N) + N) % N;
    let diff = targetMod - curMod;
    if (diff > N / 2) diff -= N;
    if (diff < -N / 2) diff += N;
    if (diff !== 0) {
      stepBy(diff);
    }
  });

  // Main single animation frame loop
  let lastTime = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;

    if (reducedMotion) {
      s = T;
    } else {
      const springK = dragging ? 18 : 5.2;
      s += (T - s) * (1 - Math.exp(-springK * dt));
    }

    if (s > N * 4) {
      s -= N * 2;
      T -= N * 2;
    } else if (s < -N * 4) {
      s += N * 2;
      T += N * 2;
    }

    const curIdx = ((Math.round(s) % N) + N) % N;
    if (curIdx !== activeModule) {
      const dir = Math.sign(T - s) || 1;
      activeModule = curIdx;
      syncCaption(curIdx, dir);
    }

    // Timeline dot smooth interpolation with shortest-wrap jump at boundary
    const modPos = ((s % N) + N) % N;
    if (Math.abs(modPos - dotPos) > 6) {
      dotPos = modPos;
    } else {
      dotPos += (modPos - dotPos) * (reducedMotion ? 1 : 1 - Math.exp(-14 * dt));
    }
    if (tlDot) {
      tlDot.style.left = `${((dotPos / (N - 1)) * 100).toFixed(4)}%`;
    }

    // Cover pointer tilt (frozen whenever a modal dialog is open)
    const modalOpen = isModalOpen();
    if (modalOpen) hoveredV = -1;
    const vw = window.innerWidth;
    const onCover =
      !detailOpen &&
      !modalOpen &&
      Math.abs(T - s) < 0.3 &&
      Math.abs(mx - vw / 2) <= 0.55 * d &&
      Math.abs(my - shelfCy) <= 0.55 * H;

    const targetTiltY = modalOpen
      ? 0
      : onCover
        ? ((mx - vw / 2) / (0.55 * d)) * 8
        : ((mx - vw / 2) / vw) * 4;
    const targetTiltX = !modalOpen && onCover ? -((my - shelfCy) / (H / 2)) * 5 : 0;

    const tiltAlpha = reducedMotion ? 1 : 1 - Math.exp(-7 * dt);
    tiltY += (targetTiltY - tiltY) * tiltAlpha;
    tiltX += (targetTiltX - tiltX) * tiltAlpha;

    // Position play ring cleanly at outer bottom-left corner of center cover
    if (playRing) {
      const settled = detailOpen ? 0 : smoothstep(Math.max(0, 1 - Math.abs(T - s) * 3));
      playRing.style.left = `${Math.round(vw / 2 - d / 2 - 19)}px`;
      playRing.style.top = `${Math.round(shelfCy + H * 0.5 - 19)}px`;
      playRing.style.transform = `scale(${settled.toFixed(4)})`;
    }

    // Position and shade each tape
    syncShelfLayout(now, dt);

    // Custom cursor smoothing + state classes
    if (cursor) {
      if (modalOpen) {
        cursor.style.opacity = "0";
        cursor.classList.remove("is-open", "is-btn", "is-spine");
      } else {
        cursor.style.opacity = "";
        const curAlpha = reducedMotion ? 1 : 1 - Math.exp(-16 * dt);
        curX += (mx - curX) * curAlpha;
        curY += (my - curY) * curAlpha;
        cursor.style.transform = `translate3d(${curX.toFixed(1)}px, ${curY.toFixed(1)}px, 0)`;

        const elUnder = document.elementFromPoint(mx, my);
        const overBtn = Boolean(
          elUnder?.closest?.("a, button, .arch-timeline, #cap-title")
        );
        const overSpine = Boolean(!onCover && !overBtn && hoveredV >= 0 && !detailOpen);
        cursor.classList.toggle("is-open", onCover && !overBtn);
        cursor.classList.toggle("is-btn", overBtn);
        cursor.classList.toggle("is-spine", overSpine);
      }
    }

    window.requestAnimationFrame(frame);
  }

  function syncShelfLayout(_now, dt) {
    const liftAlpha = reducedMotion ? 1 : 1 - Math.exp(-12 * dt);
    for (let v = 0; v < TOTAL; v += 1) {
      const t = tapes[v];
      const r = relIndex(v, s);
      const o = smoothstep(Math.max(0, 1 - Math.abs(r)));
      const u = arcLength(r);

      if (Math.abs(u) > U * 1.95) {
        t.el.style.display = "none";
        continue;
      }
      t.el.style.display = "block";

      const targetLift = !detailOpen && v === hoveredV && Math.abs(r) > 0.5 ? 1 : 0;
      t.lift += (targetLift - t.lift) * liftAlpha;

      const sc = scaleAt(u);
      const k = 1 / sc;
      const z = P * (1 - k) + o * H * 0.1;
      const x = screenX(u) * k;
      const y = (H * 0.5 * (1 - sc) * 0.42 + o * H * 0.012 - t.lift * H * 0.05) * k;
      const signU = u < 0 ? -1 : u > 0 ? 1 : 0;
      const rotY = signU * Math.min(1, Math.abs(u) / U) * 26 * (1 - o) - 90 * o + tiltY * o;
      const rotX = tiltX * o;

      t.el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, ${z.toFixed(2)}px) rotateX(${rotX.toFixed(3)}deg) rotateY(${rotY.toFixed(3)}deg)`;
      t.el.style.zIndex = String(Math.round(3000 + z));

      const spineShade = Math.min(0.6, o * 0.55 + (1 - sc) * 0.32);
      const coverShade = (1 - o) * 0.82;
      t.spine.style.setProperty("--shade", spineShade.toFixed(3));
      t.cover.style.setProperty("--shade", coverShade.toFixed(3));
    }
  }

  function updateCardMetrics(modId, text) {
    for (const t of tapes) {
      if (t.modId === modId && t.metricEl) {
        t.metricEl.textContent = text;
      }
    }
  }

  window.requestAnimationFrame(frame);

  // Hydrate each live Stackio API slice independently so fast endpoints render right away
  fetchCatalogueModels().then((modelsData) => {
    if (!modelsData) return;
    const models = modelsData.models || [];
    const freeCount = models.filter((m) => m.tier === "free").length;
    const paid = models.filter((m) => m.inMicro > 0);
    const lowestIn = paid.length > 0 ? Math.min(...paid.map((m) => m.inMicro)) : null;

    const modelsMod = MODULES.find((m) => m.id === "models");
    if (modelsMod) {
      const countLabel = models.length > 0 ? String(models.length) : "No models synced yet";
      modelsMod.facts[0][1] = countLabel;
      modelsMod.facts[1][1] = lowestIn !== null ? formatMoney(lowestIn, 6) : "unavailable";
      modelsMod.facts[2][1] = String(freeCount);
      modelsMod.cardMetric = models.length > 0 ? `${models.length} models · ${freeCount} free` : "No models synced yet";
      updateCardMetrics("models", modelsMod.cardMetric);
    }

    const chatMod = MODULES.find((m) => m.id === "chat");
    if (chatMod) {
      chatMod.facts[3][1] = models.length > 0 ? `${models.length} active (${freeCount} free)` : "No models synced yet";
      chatMod.cardMetric = freeCount > 0 ? `0% Markup · ${freeCount} free models` : "0% Markup · USDG holds";
      updateCardMetrics("chat", chatMod.cardMetric);
    }

    if (detailOpen) populateDetail(MODULES[activeModule]);
  });

  fetch("/api/gpu/prices", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((gpuData) => {
      if (!gpuData?.gpus) return;
      const h100 = gpuData.gpus.find((g) => g.key === "h100");
      const h100El = document.getElementById("stat-h100-price");
      const h100Str = h100?.marketMicro
        ? formatMoney(h100.marketMicro, 6, { minFractionDigits: 2, maxFractionDigits: 4 })
        : "unavailable";
      if (h100El) h100El.textContent = h100Str;

      const buyMod = MODULES.find((m) => m.id === "buy");
      if (buyMod) {
        const rateText = h100Str === "unavailable" ? "unavailable" : `${h100Str} / hr`;
        buyMod.facts[0][1] = rateText;
        buyMod.cardMetric = `H100 / hr: ${h100Str}`;
        updateCardMetrics("buy", buyMod.cardMetric);
      }
      if (detailOpen) populateDetail(MODULES[activeModule]);
    });

  fetch("/api/gpu/market", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((marketData) => {
      if (!marketData) return;
      const mktMod = MODULES.find((m) => m.id === "market");
      if (mktMod) {
        const count = Array.isArray(marketData.listings) ? marketData.listings.length : null;
        mktMod.facts[1][1] = count !== null ? `${count} active` : "unavailable";
        mktMod.cardMetric = count !== null ? `0% Fee · ${count} open listings` : "0% Fee · P2P USDG";
        updateCardMetrics("market", mktMod.cardMetric);
      }
      if (detailOpen) populateDetail(MODULES[activeModule]);
    });

  fetch("/api/earn", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((earnData) => {
      if (!earnData) return;
      const earnMod = MODULES.find((m) => m.id === "earn");
      if (earnMod) {
        const poolText =
          earnData.hasTodaySnapshot && earnData.today
            ? `${formatMoney(earnData.today.poolMicro, 6)} (day ${earnData.today.day})`
            : earnData.lastSnapshotAt
              ? `Pending today (last: ${new Date(earnData.lastSnapshotAt).toLocaleDateString()})`
              : "No snapshot yet";
        earnMod.facts[0][1] = poolText;
        earnMod.cardMetric = earnData.hasTodaySnapshot && earnData.today
          ? `Pool: ${formatMoney(earnData.today.poolMicro, 6)}`
          : "Daily 00:00 UTC snapshot";
        updateCardMetrics("earn", earnMod.cardMetric);
      }
      if (detailOpen) populateDetail(MODULES[activeModule]);
    });
}

document.addEventListener("DOMContentLoaded", initCurvedArchive);
