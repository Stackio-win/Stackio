import { withTransaction } from "./db.js";
import { randomHex32 } from "./auth.js";
import { getCookieValue } from "./security.js";
import { requireConfigInt } from "./validate.js";

const GUEST_COOKIE_NAME = "stackio_guest";
const GUEST_TTL_SECONDS = 30 * 24 * 60 * 60;

export function getGuestLimits(env) {
  return {
    guestMessages: requireConfigInt(env?.GUEST_MESSAGES, "GUEST_MESSAGES", { min: 1 }),
    guestIpDaily: requireConfigInt(env?.GUEST_IP_DAILY, "GUEST_IP_DAILY", { min: 1 })
  };
}

export function readGuestId(request) {
  const value = getCookieValue(request, GUEST_COOKIE_NAME);
  if (!value || !/^[0-9a-f]{64}$/.test(value)) {
    return null;
  }
  return value;
}

export function createGuestId() {
  return randomHex32();
}

export function setGuestCookie(headers, guestId, request) {
  const isHttps = new URL(request.url).protocol === "https:";
  const secureFlag = isHttps ? "; Secure" : "";
  headers.append(
    "Set-Cookie",
    `${GUEST_COOKIE_NAME}=${guestId}; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=${GUEST_TTL_SECONDS}`
  );
}

export async function getGuestState(sql, { guestId, ipHash, limits }) {
  const dailyRows = await sql`
    select coalesce(sum(messages), 0)::int as daily_used
    from guests
    where ip_hash = ${ipHash}
      and created_at >= date_trunc('day', now())
  `;
  const dailyIpUsed = Number(dailyRows[0]?.daily_used ?? 0);

  let messagesUsed = 0;
  if (guestId) {
    const guestRows = await sql`
      select messages
      from guests
      where id = ${guestId}
    `;
    if (guestRows.length > 0) {
      messagesUsed = Number(guestRows[0].messages);
    }
  }

  const remaining = Math.max(
    0,
    Math.min(limits.guestMessages - messagesUsed, limits.guestIpDaily - dailyIpUsed)
  );

  return {
    idPresent: Boolean(guestId),
    messagesUsed,
    messagesLimit: limits.guestMessages,
    dailyIpUsed,
    dailyIpLimit: limits.guestIpDaily,
    remaining
  };
}

export async function consumeGuestMessage(sql, { guestId, ipHash, modelTier, limits }) {
  if (modelTier !== "free") {
    return {
      allowed: false,
      status: 403,
      body: {
        error: "Model requires a connected wallet",
        code: "wallet_required",
        message: "Guests can only use free-tier models. Connect a wallet to use this model.",
        next: "connect_wallet"
      }
    };
  }

  const activeGuestId = guestId || createGuestId();

  return withTransaction(sql, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${ipHash}))`;

    const dailyRows = await tx`
      select coalesce(sum(messages), 0)::int as daily_used
      from guests
      where ip_hash = ${ipHash}
        and created_at >= date_trunc('day', now())
    `;
    const dailyIpUsed = Number(dailyRows[0]?.daily_used ?? 0);

    const existingRows = await tx`
      select messages
      from guests
      where id = ${activeGuestId}
      for update
    `;
    const messagesUsed = existingRows.length > 0 ? Number(existingRows[0].messages) : 0;

    if (messagesUsed >= limits.guestMessages || dailyIpUsed >= limits.guestIpDaily) {
      return {
        allowed: false,
        status: 402,
        guestId: activeGuestId,
        isNewCookie: !guestId,
        body: {
          error: "Guest message limit reached",
          code: "guest_limit_reached",
          message: "You have used all free guest messages. Connect a wallet to continue.",
          next: "connect_wallet",
          guest: {
            messagesUsed,
            messagesLimit: limits.guestMessages,
            dailyIpUsed,
            dailyIpLimit: limits.guestIpDaily,
            remaining: 0
          }
        }
      };
    }

    const updated = await tx`
      insert into guests (id, ip_hash, messages, last_at)
      values (${activeGuestId}, ${ipHash}, 1, now())
      on conflict (id) do update
        set messages = guests.messages + 1,
            ip_hash = excluded.ip_hash,
            last_at = now()
      returning messages
    `;
    const newMessagesUsed = Number(updated[0].messages);
    const newDailyIpUsed = dailyIpUsed + 1;
    const remaining = Math.max(
      0,
      Math.min(limits.guestMessages - newMessagesUsed, limits.guestIpDaily - newDailyIpUsed)
    );

    return {
      allowed: true,
      guestId: activeGuestId,
      isNewCookie: !guestId,
      guest: {
        messagesUsed: newMessagesUsed,
        messagesLimit: limits.guestMessages,
        dailyIpUsed: newDailyIpUsed,
        dailyIpLimit: limits.guestIpDaily,
        remaining
      }
    };
  });
}
