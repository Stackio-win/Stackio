# Security Policy

## Reporting a Vulnerability

Do not open a public GitHub issue for suspected security vulnerabilities.

Report issues privately to the Stackio security contact configured for your deployment domain (`security@stackio.<tld>`) with:

- A clear description of the issue and affected endpoint, module, or page.
- Minimal steps to reproduce without exfiltrating user data or disrupting service.
- Any relevant request IDs (`X-Request-Id` response header) rather than session cookies or private keys.

We acknowledge valid reports promptly and coordinate disclosure once a fix is verified and deployed.

## Scope

### In Scope

- Stackio Cloudflare Worker (`src/*.js`), routing, host isolation (`ROOT_HOST`, `API_HOST`, `DOCS_HOST`), and security headers.
- Wallet authentication, session management, CSRF double-submit verification, API key authentication (`/v1/*`), and rate limiting.
- Credit metering (`src/meter.js`), ledger consistency, gasless USDG top-up authorization verification and submission (`src/topup.js`), and Hold-to-Earn snapshot/claim accounting (`src/earn.js`).
- Static frontend pages and ES modules (`public/*`), including Content Security Policy enforcement (`scripts/csp-hashes.mjs`).

### Out of Scope

- Third-party wallet extensions (MetaMask, Rabby, Coinbase Wallet) and upstream model provider infrastructure.
- Social engineering, phishing domains outside Stackio infrastructure, and denial-of-service floods without an amplification or bypass bug.
- Issues requiring a user's leaked private key or compromised browser profile.

## Audit & Verification State

- **Smart Contracts**: Not audited. Stackio deploys no custom custody, staking, or vault contract; top-ups rely on USDG's EIP-3009 `transferWithAuthorization` implementation on Robinhood Chain, and Hold-to-Earn reads standard ERC-20 `Transfer` logs.
- **Internal Checks Performed**:
  - Verified USDG contract metadata, `DOMAIN_SEPARATOR()`, and `TRANSFER_WITH_AUTHORIZATION_TYPEHASH()` on-chain on Robinhood Chain (`4663`).
  - Enforced `script-src` without `'unsafe-inline'`, build-time SHA-256 hashing (`scripts/csp-hashes.mjs`) rejecting inline event handlers, and `connect-src` restricted to `'self'` and configured RPC origins.
  - Enforced all seven security response headers (`Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, `Permissions-Policy`) on every response including `404`, `500`, and `API_HOST`.
  - Verified every database query uses `postgres.js` tagged templates and every HTML interpolation uses `escape()` / `html`.
  - Verified integer `BigInt` accounting across metering, top-ups, and Hold-to-Earn snapshots.

## Operator Key Blast Radius

- **What `OPERATOR_KEY` can do**: Sign and broadcast gas-paying transactions from the operator EOA to call `transferWithAuthorization` on `USDG_ADDRESS` using authorizations already signed by users for `TREASURY_ADDRESS`.
- **What `OPERATOR_KEY` cannot do**: It cannot transfer user funds without a user's valid EIP-712 signature, cannot alter `TREASURY_ADDRESS` inside signed authorizations, cannot mint or claim user credit, and is never read in any HTTP request handler.
- **If `OPERATOR_KEY` is compromised**: An attacker can drain only the minimal gas-only ETH held in the operator address and submit or delay already-signed pending authorizations to the published treasury. They cannot reach user wallets, user USDG balances, Postgres credentials, `SESSION_SECRET`, `MODEL_API_KEY`, or user sessions.

## Dependency Audit Status

- `npm audit` ran with **0 vulnerabilities** (`0` info, `0` low, `0` moderate, `0` high, `0` critical) across `151` packages (`18` production, `134` dev). Any future unfixable transitive advisory in dev-only tooling (`wrangler`) will be documented here with its impact assessment.
