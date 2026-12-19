# Stackio

Pay-per-token AI model inference and prepaid GPU compute marketplace on **Robinhood Chain** (`CHAIN_ID = 4663`).

- **App**: [stackio.win](https://stackio.win)
- **Public API**: `https://api.stackio.win/v1`
- **Docs**: [docs.stackio.win](https://docs.stackio.win)
- **X**: [@Stackio_win](https://x.com/Stackio_win)

---

## Overview

Stackio combines zero-markup AI model routing, prepaid hourly GPU rate locks, a peer-to-peer GPU hours orderbook, gasless USDG deposits, and Hold-to-Earn credit pools on a single Cloudflare Workers + Postgres (Hyperdrive) stack with zero frontend frameworks or bundlers.

| Capability | Summary |
| --- | --- |
| **AI Chat & Catalogue** | Upstream model catalogue refreshed on schedule; integer micro-USDG holds (`1 USDG = 1,000,000`) locked at opening price (`src/priceguard.js`, `src/meter.js`) and settled to exact input/output tokens with instant refund of unused hold. |
| **Buy GPU Hours** | Lock hourly USDG rates (`30d`, `90d`, `180d`) across tracked GPU tiers using direct Robinhood Chain Mainnet (`4663`) USDG transfers or account credit (`src/gpu.js`, `src/gpu-prices.js`). |
| **P2P GPU Market** | Peer-to-peer orderbook (`0%` market fee) with atomic reservations preventing double-fills and swap-back expiry floor handling for unused expired hours (`src/gpu.js`). |
| **Gasless USDG Top-Ups** | EIP-3009 `transferWithAuthorization` signed once by the user wallet and broadcast by the scheduled operator sweep (`src/topup.js`). |
| **Hold-to-Earn** | Non-custodial `$STACKIO` `Transfer` indexer taking `00:00 UTC` lower-of-two-days balance snapshots to allocate daily credit pools with 30-day expiry (`src/earn.js`). |
| **OpenAI-Compatible API** | Bearer-authenticated `/v1/models` and `/v1/chat/completions` (`stream=true` / `false`) on `api.stackio.win`, keyed by `sk_stackio_` SHA-256 hashes with optional per-key spend caps (`src/v1.js`, `src/keys.js`). |
| **Multi-Wallet Auth** | EIP-6963 discovery + fallback support for MetaMask, Phantom, Rabby, Coinbase Wallet, OKX Wallet, Trust Wallet, Rainbow, and Brave Wallet with gasless `personal_sign` sessions (`public/js/wallet.js`). |

---

## Architecture

| Layer | Implementation |
| --- | --- |
| **Runtime & Routing** | Cloudflare Worker (`src/index.js`) with strict host isolation across `ROOT_HOST`, `API_HOST`, and `DOCS_HOST` |
| **Static Frontend** | Workers Assets (`./public`, `run_worker_first: true`), plain HTML, plain CSS (`tokens.css`, `app.css`, `home-archive.css`), vanilla ES modules, and self-hosted WOFF2 fonts |
| **Database** | Postgres via Cloudflare Hyperdrive (`src/db.js`); all queries parameterized through `postgres.js` tagged templates |
| **Chain Reads & Broadcast** | `viem` custom fallback transport trying Alchemy -> `BACKUP_RPC` -> `PRIMARY_RPC` (`src/chain.js`) |
| **Safety & Metering** | Compile-time config bounds (`src/bounds.js`), fail-closed freshness gate (`src/priceguard.js`), snapshot-locked holds (`src/meter.js`) |
| **Security & Headers** | Build-time CSP SHA-256 hashes (`scripts/csp-hashes.mjs`), double-submit CSRF tokens, Postgres-backed rate limits (`src/security.js`), and `/check` verifier (`src/check.js`) |
| **Scheduled Sweeps** | Every 5 minutes (`src/sweep.js`): holds settlement/release, model catalogue sync, GPU price index sync, lot expiry, ledger integrity check, top-up submissions, and `$STACKIO` snapshots |

---

## Languages & Stack

Measured across tracked source files (`src/`, `public/`, `migrations/`, `scripts/`):

| Language | Share | Used For |
| --- | --- | --- |
| **JavaScript (ES Modules)** | `71.0%` | Cloudflare Worker backend (`src/*.js`), frontend browser ES modules (`public/js/*.js`), and Node 20+ CLI/test scripts (`scripts/*.mjs`) |
| **HTML** | `18.8%` | Semantic static pages (`public/*.html`) rendered without a frontend framework or bundler |
| **CSS** | `7.5%` | Custom design tokens (`tokens.css`), shared component styles (`app.css`), and 3D archive layout (`home-archive.css`) |
| **SQL (PostgreSQL)** | `2.8%` | Schema migrations (`migrations/0001`–`0013`) and ledger consistency checks (`scripts/check-ledger.sql`) |

Additional configuration, vector brand/wallet icons, and local runner files use **JSON / JSONC** (`wrangler.jsonc`, `package.json`, `site.webmanifest`), **SVG** (`public/brand/`), and **PowerShell** (`dev.ps1`). Runtime dependencies are limited to `viem`, `postgres`, and `@resvg/resvg-wasm` (`wrangler` in devDependencies).

---

## Repository Layout

```text
stackio/
  src/
    index.js         Worker fetch router, SSR stat injection, scheduled entry
    auth.js          Wallet nonce/signature auth & HttpOnly session lifecycle
    bounds.js        Compile-time config & pricing bounds enforcement
    catalogue.js     Upstream model catalogue sync & queries
    chain.js         Robinhood Chain client & multi-RPC fallback transport
    chat.js          Streaming /api/chat handler & generation metering
    check.js         Official contract, domain & handle phishing verifier
    db.js            Per-request Hyperdrive Postgres client & transaction helpers
    earn.js          Transfer log indexer, daily snapshots & claims
    gpu-prices.js    Live GPU hourly price index aggregator
    gpu.js           GPU hour purchases, P2P market listings & expiry swap-back
    guests.js        Guest trial quota tracking by cookie & hashed IP
    html.js          HTML escaping helper
    keys.js          API key issuance, SHA-256 storage & spend caps
    meter.js         Integer micro-USDG holds, settle & refund accounting
    priceguard.js    Fail-closed price freshness & validity gate
    security.js      CSP, security headers, CSRF tokens & Postgres rate limits
    sweep.js         5-minute cron orchestrator
    topup.js         EIP-3009 USDG authorization quotes, verification & sweeps
    v1.js            Public OpenAI-compatible /v1 API endpoints
    validate.js      Hand-written input validators
  public/            Static HTML pages, CSS tokens/styles, vanilla JS & brand SVGs
  migrations/        Numbered SQL migrations (0001 through 0013)
  scripts/           CSP hash generator, DB runner, refresh & verification scripts
  LICENSE            MIT License
  SECURITY.md        Vulnerability disclosure, audit state & operator key scope
  wrangler.jsonc     Cloudflare Worker configuration & environment variables
```

---

## Contracts & Explorer Links (Robinhood Chain `4663`)

- **USDG (`USDG_ADDRESS`)**: [`0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`](https://robinhoodchain.blockscout.com/address/0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168)
- **Treasury (`TREASURY_ADDRESS`)**: [`0xf7674b8997D45E483400A0c725d6FF75CCaA45Ca`](https://robinhoodchain.blockscout.com/address/0xf7674b8997D45E483400A0c725d6FF75CCaA45Ca)
- **$STACKIO Token (`TOKEN_ADDRESS`)**: Set in `wrangler.jsonc` when deployed (`https://robinhoodchain.blockscout.com/token/<token-address>`)
- **Excluded Liquidity Pool (`TOKEN_EXCLUDE`)**: Set in `wrangler.jsonc` (`https://robinhoodchain.blockscout.com/address/<pool-address>`)

---

## Environment Variables (`wrangler.jsonc`)

| Variable | Description |
| --- | --- |
| `ROOT_HOST`, `API_HOST`, `DOCS_HOST` | Custom domain hosts for the web app, `/v1` API, and documentation |
| `FREE_CREDIT_WALLETS`, `FREE_CREDIT_USD` | Starter credit wallet cap and USD grant amount |
| `GUEST_MESSAGES`, `GUEST_IP_DAILY` | Per-cookie total and per-IP daily guest free-tier message caps |
| `MARKUP` | AI model markup ratio (`0` = upstream cost; validated by `src/bounds.js`) |
| `TOPUP_MIN_USD`, `TOPUP_MAX_USD` | Min/max USDG top-up bounds (`1` to `500`) |
| `TOKEN_SYMBOL`, `TOKEN_ADDRESS`, `TOKEN_START_BLOCK`, `TOKEN_EXCLUDE` | `$STACKIO` token config for Hold-to-Earn indexing |
| `TREASURY_ADDRESS`, `USDG_ADDRESS`, `CHAIN_ID` | Settlement treasury, USDG contract, and Robinhood Chain ID (`4663`) |
| `PRIMARY_RPC`, `BACKUP_RPC` | Primary and comma-separated fallback JSON-RPC endpoints |
| `EARN_MIN_TOKENS`, `EARN_REVENUE_SHARE`, `EARN_FEE_SHARE`, `EARN_EXPIRY_DAYS` | Hold-to-Earn eligibility threshold, revenue/fee shares, and credit expiry |
| `CATALOGUE_REFRESH_MINUTES` | Minimum interval between upstream model catalogue polls (`30`) |
| `GPU_MARKUP_BPS`, `GPU_EXPIRY_FEE_BPS`, `GPU_MARKET_FEE_BPS` | GPU hour markup, expiry swap-back fee, and P2P market fee in basis points |
| `GPU_SERIES_CAP_HOURS`, `GPU_PRICE_REFRESH_MINUTES`, `GPU_PRICE_MAX_AGE_MINUTES`, `GPU_MARKET_PAUSED` | GPU series supply cap, price refresh cadence/max age, and market pause toggle |
| `LAUNCH_MODE` | `"locked"` pauses all charging until set to `"live"` |

---

## Secrets (`wrangler secret put`)

Set production secrets via `npx wrangler secret put <NAME>` and keep local values only in `.dev.vars` (gitignored):

| Secret | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon/Postgres connection string used by migration and maintenance scripts |
| `SESSION_SECRET` | HMAC secret signing double-submit CSRF tokens and salting IP hashes |
| `OPERATOR_KEY` | Gas-only EOA key read exclusively inside the scheduled sweep to relay signed EIP-3009 authorizations |
| `MODEL_API_KEY` | Upstream AI model provider key (never exposed to clients or logs) |
| `ALCHEMY_KEY` | Optional Alchemy RPC endpoint tried first for chain reads |

---

## Local Development

1. Install dependencies (Node 20+ required):
   ```sh
   npm install
   ```
2. Copy `.dev.vars.example` to `.dev.vars` and fill in your local secrets:
   ```sh
   cp .dev.vars.example .dev.vars
   ```
3. Preview and apply database migrations (`0001`–`0013`):
   ```sh
   npm run migrate -- --dry
   npm run migrate
   ```
4. Optionally seed catalogue & GPU prices locally:
   ```sh
   npm run refresh-catalogue
   npm run refresh-gpu-prices
   ```
5. Generate CSP hashes and start the local Worker (set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` to your Postgres URI):
   ```sh
   npm run hashes
   npx wrangler dev --host localhost
   ```

---

## Production Deployment

1. Create a Hyperdrive binding against your Postgres database and set its ID in `wrangler.jsonc`:
   ```sh
   npx wrangler hyperdrive create stackio-db --connection-string="postgres://..."
   ```
2. Configure all production secrets with `npx wrangler secret put <NAME>`.
3. Attach the custom domains (`stackio.<tld>`, `www.stackio.<tld>`, `api.stackio.<tld>`, `docs.stackio.<tld>`) in the Cloudflare Workers dashboard.
4. Apply all pending migrations against production Postgres:
   ```sh
   DATABASE_URL="postgres://..." npm run migrate
   ```
5. Run CSP hash generation and deploy:
   ```sh
   npm run deploy
   ```

---

## Security & Verification Checks

```sh
npm run hashes
npm audit
node scripts/security-check.mjs
node scripts/test-hold-snapshot.mjs
node scripts/test-gpu-market.mjs
psql "$DATABASE_URL" -f scripts/check-ledger.sql
```

See [SECURITY.md](SECURITY.md) for vulnerability reporting, audit scope, and operator key blast radius.

---

## License

MIT License. Copyright (c) 2026 Stackio. See [LICENSE](LICENSE).
