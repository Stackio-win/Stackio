import { verifyMessage } from "viem";
import { buildAuthMessage } from "../public/js/auth-message.js";
import { withTransaction } from "./db.js";
import { getCookieValue } from "./security.js";
import { requireConfigInt } from "./validate.js";

const SESSION_COOKIE_NAME = "stackio_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const NONCE_TTL_MS = 5 * 60 * 1000;

export function randomHex32() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function setSessionCookie(headers, sessionId) {
  headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}`
  );
}

export function clearSessionCookie(headers) {
  headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
  );
}

export async function resolveSession(sql, request, ctx = null) {
  const sessionId = getCookieValue(request, SESSION_COOKIE_NAME);
  if (!sessionId || !/^[0-9a-f]{64}$/.test(sessionId)) {
    return null;
  }

  const rows = await sql`
    select
      s.id,
      s.address,
      s.expires_at,
      a.position,
      a.credit_micro,
      a.spent_micro,
      a.earn_mark,
      a.blocked,
      a.last_seen_at
    from sessions s
    join accounts a on a.address = s.address
    where s.id = ${sessionId}
      and s.revoked_at is null
      and s.expires_at > now()
  `;

  if (rows.length === 0) {
    return null;
  }

  const row = rows[0];
  if (row.blocked) {
    return null;
  }

  const lastSeenMs = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
  if (!lastSeenMs || Date.now() - lastSeenMs >= 60_000) {
    const touch = sql`
      update accounts
      set last_seen_at = now()
      where address = ${row.address}
        and (last_seen_at is null or last_seen_at <= now() - interval '1 minute')
    `.catch(() => {});
    if (ctx?.waitUntil) {
      ctx.waitUntil(touch);
    } else {
      await touch;
    }
  }

  return {
    id: row.id,
    address: row.address,
    expiresAt: new Date(row.expires_at).toISOString(),
    account: {
      address: row.address,
      position: Number(row.position),
      creditMicro: Number(row.credit_micro),
      spentMicro: Number(row.spent_micro),
      earnMark: Number(row.earn_mark)
    }
  };
}

export async function issueNonce(sql, request, env, address) {
  const chainId = requireConfigInt(env?.CHAIN_ID, "CHAIN_ID", { min: 1 });
  const domain = new URL(request.url).host;
  const nonce = randomHex32();

  const row = await withTransaction(sql, async (tx) => {
    await tx`
      delete from nonces
      where created_at < now() - interval '10 minutes'
    `;
    const inserted = await tx`
      insert into nonces (nonce, address)
      values (${nonce}, ${address})
      returning created_at
    `;
    return inserted[0];
  });

  const createdAt = new Date(row.created_at);
  return {
    nonce,
    domain,
    chainId,
    issuedAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + NONCE_TTL_MS).toISOString()
  };
}

export async function verifyAndCreateSession(sql, request, env, { address, signature, ipHash }) {
  const chainId = requireConfigInt(env?.CHAIN_ID, "CHAIN_ID", { min: 1 });
  const freeCreditWallets = requireConfigInt(env?.FREE_CREDIT_WALLETS, "FREE_CREDIT_WALLETS", {
    min: 0
  });
  const freeCreditUsd = requireConfigInt(env?.FREE_CREDIT_USD, "FREE_CREDIT_USD", { min: 0 });
  const freeCreditMicro = BigInt(freeCreditUsd) * 1_000_000n;

  const nonceRows = await sql`
    select nonce, created_at
    from nonces
    where address = ${address}
      and used_at is null
      and created_at >= now() - interval '5 minutes'
    order by created_at desc
    limit 1
  `;

  if (nonceRows.length === 0) {
    return { ok: false, status: 401, error: "Invalid or expired sign-in nonce" };
  }

  const nonceRow = nonceRows[0];
  const createdAt = new Date(nonceRow.created_at);
  const message = buildAuthMessage({
    domain: new URL(request.url).host,
    address,
    chainId,
    nonce: nonceRow.nonce,
    issuedAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + NONCE_TTL_MS).toISOString()
  });

  let validSignature = false;
  try {
    validSignature = await verifyMessage({
      address,
      message,
      signature
    });
  } catch {
    validSignature = false;
  }

  if (!validSignature) {
    return { ok: false, status: 401, error: "Invalid signature" };
  }

  const sessionId = randomHex32();
  const userAgent = request.headers.get("user-agent")?.slice(0, 512) || null;

  return withTransaction(sql, async (tx) => {
    const used = await tx`
      update nonces
      set used_at = now()
      where nonce = ${nonceRow.nonce}
        and address = ${address}
        and used_at is null
      returning nonce
    `;

    if (used.length === 0) {
      return { ok: false, status: 401, error: "Sign-in nonce already used" };
    }

    const existing = await tx`
      select address, position, blocked
      from accounts
      where address = ${address}
      for update
    `;

    let isNew = false;
    let position;
    let grantedMicro = 0n;

    if (existing.length === 0) {
      isNew = true;
      // Serialize signup position assignment across concurrent registrations.
      await tx`select pg_advisory_xact_lock(1001)`;
      const posRows = await tx`
        select coalesce(max(position), 0)::bigint + 1 as next_pos
        from accounts
      `;
      position = Number(posRows[0].next_pos);

      await tx`
        insert into accounts (address, position, credit_micro, last_seen_at)
        values (${address}, ${position}, 0, now())
      `;

      if (position <= freeCreditWallets && freeCreditMicro > 0n) {
        const grantRef = `signup:${address}`;
        const insertedGrant = await tx`
          insert into ledger (address, delta_micro, kind, ref)
          values (${address}, ${freeCreditMicro.toString()}, 'grant', ${grantRef})
          on conflict (kind, ref) where ref is not null do nothing
          returning id
        `;
        if (insertedGrant.length > 0) {
          grantedMicro = freeCreditMicro;
          await tx`
            update accounts
            set credit_micro = credit_micro + ${freeCreditMicro.toString()}
            where address = ${address}
          `;
        }
      }
    } else {
      if (existing[0].blocked) {
        return { ok: false, status: 403, error: "Account is blocked" };
      }
      position = Number(existing[0].position);
      await tx`
        update accounts
        set last_seen_at = now()
        where address = ${address}
      `;
    }

    await tx`
      insert into sessions (id, address, expires_at, user_agent, ip_hash)
      values (
        ${sessionId},
        ${address},
        now() + interval '7 days',
        ${userAgent},
        ${ipHash}
      )
    `;

    await tx`
      insert into audit (actor, action, detail)
      values (
        ${address},
        ${isNew ? "auth.signup" : "auth.login"},
        ${tx.json({ position, grantedMicro: grantedMicro.toString() })}
      )
    `;

    return {
      ok: true,
      sessionId,
      address
    };
  });
}

export async function revokeSession(sql, session) {
  if (!session) {
    return;
  }
  await withTransaction(sql, async (tx) => {
    const revoked = await tx`
      update sessions
      set revoked_at = now()
      where id = ${session.id}
        and revoked_at is null
      returning id
    `;
    if (revoked.length > 0) {
      await tx`
        insert into audit (actor, action, detail)
        values (
          ${session.address},
          'auth.logout',
          ${tx.json({ sessionPrefix: session.id.slice(0, 8) })}
        )
      `;
    }
  });
}
