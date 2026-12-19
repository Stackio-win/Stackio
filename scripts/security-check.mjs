import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import worker from "../src/index.js";
import { inspectTarget } from "../src/check.js";
import { escape, html } from "../src/html.js";
import { constantTimeEqual, issueCsrfToken, verifyCsrf } from "../src/security.js";

const TEST_ENV = {
  ROOT_HOST: "stackio.example",
  API_HOST: "api.stackio.example",
  DOCS_HOST: "docs.stackio.example",
  CHAIN_ID: "4663",
  PRIMARY_RPC: "https://rpc.mainnet.chain.robinhood.com/",
  USDG_ADDRESS: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  TOKEN_SYMBOL: "STACKIO",
  TOKEN_ADDRESS: "0x1111111111111111111111111111111111111111",
  TOKEN_EXCLUDE: "0x2222222222222222222222222222222222222222",
  TREASURY_ADDRESS: "0x3333333333333333333333333333333333333333",
  OFFICIAL_HANDLES: "@stackio",
  FREE_CREDIT_WALLETS: "100",
  FREE_CREDIT_USD: "1",
  GUEST_MESSAGES: "10",
  GUEST_IP_DAILY: "40",
  TOPUP_MIN_USD: "1",
  TOPUP_MAX_USD: "500",
  EARN_MIN_TOKENS: "1000",
  EARN_REVENUE_SHARE: "0.5",
  EARN_FEE_SHARE: "0.1",
  EARN_EXPIRY_DAYS: "30",
  LAUNCH_MODE: "locked",
  SESSION_SECRET: "check-session-secret"
};

function assertSecurityHeaders(res, label) {
  const csp = res.headers.get("content-security-policy") || "";
  assert.ok(csp.includes("script-src 'self'"), `${label}: missing script-src`);
  assert.ok(!csp.includes("'unsafe-inline'") || !csp.split("script-src")[1].split(";")[0].includes("'unsafe-inline'"), `${label}: unsafe-inline in script-src`);
  assert.equal(res.headers.get("x-frame-options"), "DENY", `${label}: X-Frame-Options`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: X-Content-Type-Options`);
  assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin", `${label}: Referrer-Policy`);
  assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin", `${label}: COOP`);
  assert.ok(res.headers.get("strict-transport-security")?.includes("includeSubDomains"), `${label}: HSTS`);
  assert.ok(res.headers.get("permissions-policy")?.includes("camera=()"), `${label}: Permissions-Policy`);
}

async function runStaticChecks() {
  const escaped = html`<p>${'<script>alert("x")</script>'}</p>`;
  assert.equal(escaped, "<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>");
  assert.equal(escape("&<>\"'"), "&amp;&lt;&gt;&quot;&#39;");

  assert.equal(constantTimeEqual("abc", "abc"), true);
  assert.equal(constantTimeEqual("abc", "abd"), false);
  assert.equal(constantTimeEqual("abc", "abcd"), false);

  const csrfToken = await issueCsrfToken(TEST_ENV, "sess-1");
  const missingCsrf = await verifyCsrf(
    new Request("https://stackio.example/api/logout", { method: "POST" }),
    TEST_ENV,
    { sessionId: "sess-1" }
  );
  assert.equal(missingCsrf.valid, false);

  const mismatchCsrf = await verifyCsrf(
    new Request("https://stackio.example/api/logout", {
      method: "POST",
      headers: {
        cookie: `stackio_csrf=${encodeURIComponent(csrfToken)}`,
        "x-csrf-token": "wrong.token"
      }
    }),
    TEST_ENV,
    { sessionId: "sess-1" }
  );
  assert.equal(mismatchCsrf.valid, false);

  const unknownRes = await worker.fetch(new Request("https://evil.example/"), TEST_ENV, {});
  assert.equal(unknownRes.status, 404);
  assertSecurityHeaders(unknownRes, "unknown-host-404");

  const apiNonV1 = await worker.fetch(new Request("https://api.stackio.example/api/account"), TEST_ENV, {});
  assert.equal(apiNonV1.status, 404);
  assertSecurityHeaders(apiNonV1, "api-non-v1-404");

  const corsModels = await worker.fetch(
    new Request("https://api.stackio.example/v1/models", { method: "OPTIONS" }),
    TEST_ENV,
    {}
  );
  assert.equal(corsModels.status, 204);
  assert.equal(corsModels.headers.get("access-control-allow-origin"), "*");
  assert.equal(corsModels.headers.get("access-control-allow-credentials"), null);
  assertSecurityHeaders(corsModels, "api-cors-options");

  const officialAddr = await inspectTarget(TEST_ENV, TEST_ENV.TOKEN_ADDRESS);
  assert.equal(officialAddr.verdict, "official");

  const lookalikeAddr = await inspectTarget(
    TEST_ENV,
    "0x1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1111"
  );
  assert.equal(lookalikeAddr.verdict, "lookalike");

  const lookalikeDomain = await inspectTarget(TEST_ENV, "stacklo.example");
  assert.equal(lookalikeDomain.verdict, "lookalike");

  const homoglyphDomain = await inspectTarget(TEST_ENV, "st\u0430ckio.example");
  assert.equal(homoglyphDomain.verdict, "lookalike");

  const gitignore = await readFile(path.join(process.cwd(), ".gitignore"), "utf8");
  assert.ok(gitignore.split(/\r?\n/).includes(".dev.vars"), ".dev.vars must be gitignored");

  const srcFiles = await readdir(path.join(process.cwd(), "src"));
  for (const name of srcFiles) {
    if (!name.endsWith(".js")) continue;
    const content = await readFile(path.join(process.cwd(), "src", name), "utf8");
    assert.ok(!/(\$\{[^}]+\}.*\b(select|insert|update|delete)\b|\b(select|insert|update|delete)\b.*\+\s*[a-zA-Z_])/i.test(
      content.replace(/sql`[\s\S]*?`/g, "").replace(/tx`[\s\S]*?`/g, "")
    ), `Potential non-template SQL in src/${name}`);
  }

  console.log("Static, header, CSRF, CORS, /check, and injection checks passed.");
}

runStaticChecks().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
