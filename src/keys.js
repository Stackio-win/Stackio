import { withTransaction } from "./db.js";
import { sha256Hex } from "./security.js";
import { parseAmountUsdToMicro } from "./topup.js";
import { readJsonObject, validateString } from "./validate.js";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function randomBase58Key32() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let num = 0n;
  for (const byte of bytes) {
    num = (num << 8n) + BigInt(byte);
  }
  let encoded = "";
  while (num > 0n) {
    const rem = Number(num % 58n);
    encoded = BASE58_ALPHABET[rem] + encoded;
    num /= 58n;
  }
  for (const byte of bytes) {
    if (byte === 0) {
      encoded = `1${encoded}`;
    } else {
      break;
    }
  }
  return `sk_stackio_${encoded}`;
}

function jsonResponse(payload, status, method) {
  return new Response(method === "HEAD" ? null : JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

export async function handleListKeys({ request, sql, session }) {
  if (!session) {
    return jsonResponse({ error: "Authentication required" }, 401, request.method);
  }

  const rows = await sql`
    select
      id,
      name,
      last_four,
      spend_cap_micro,
      spent_micro,
      created_at,
      last_used_at,
      revoked_at
    from api_keys
    where address = ${session.address}
    order by created_at desc
  `;

  return jsonResponse(
    {
      keys: rows.map((row) => ({
        id: row.id,
        name: row.name,
        lastFour: row.last_four,
        spendCapMicro: row.spend_cap_micro === null ? null : Number(row.spend_cap_micro),
        spentMicro: Number(row.spent_micro),
        createdAt: new Date(row.created_at).toISOString(),
        lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
        revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null
      }))
    },
    200,
    request.method
  );
}

export async function handleCreateKey({ request, sql, session }) {
  if (!session) {
    return jsonResponse({ error: "Authentication required" }, 401, request.method);
  }

  const body = await readJsonObject(request, { allowedKeys: ["name", "spend_cap_usd"] });
  const name = validateString(body.name?.trim?.(), "name", { min: 1, max: 64 });

  let spendCapMicro = null;
  if (body.spend_cap_usd !== undefined && body.spend_cap_usd !== null && body.spend_cap_usd !== "") {
    spendCapMicro = parseAmountUsdToMicro(body.spend_cap_usd, 1, 1_000_000);
  }

  const fullKey = randomBase58Key32();
  const id = fullKey.slice(0, 19);
  const hash = await sha256Hex(fullKey);
  const lastFour = fullKey.slice(-4);

  const created = await withTransaction(sql, async (tx) => {
    const rows = await tx`
      insert into api_keys (id, address, name, hash, last_four, spend_cap_micro)
      values (
        ${id},
        ${session.address},
        ${name},
        ${hash},
        ${lastFour},
        ${spendCapMicro === null ? null : spendCapMicro.toString()}
      )
      returning id, name, last_four, spend_cap_micro, spent_micro, created_at
    `;

    await tx`
      insert into audit (actor, action, detail)
      values (
        ${session.address},
        'key.create',
        ${tx.json({
          keyId: id,
          name,
          spendCapMicro: spendCapMicro === null ? null : spendCapMicro.toString()
        })}
      )
    `;

    return rows[0];
  });

  return jsonResponse(
    {
      id: created.id,
      name: created.name,
      lastFour: created.last_four,
      spendCapMicro: created.spend_cap_micro === null ? null : Number(created.spend_cap_micro),
      spentMicro: Number(created.spent_micro),
      createdAt: new Date(created.created_at).toISOString(),
      key: fullKey
    },
    201,
    request.method
  );
}

export async function handleRevokeKey({ request, params, sql, session }) {
  if (!session) {
    return jsonResponse({ error: "Authentication required" }, 401, request.method);
  }

  const id = validateString(params.id, "id", {
    min: 19,
    max: 19,
    pattern: /^sk_stackio_[1-9A-HJ-NP-Za-km-z]{8}$/
  });

  const revoked = await withTransaction(sql, async (tx) => {
    const rows = await tx`
      update api_keys
      set revoked_at = now()
      where id = ${id}
        and address = ${session.address}
        and revoked_at is null
      returning id
    `;
    if (rows.length === 0) {
      return false;
    }

    await tx`
      insert into audit (actor, action, detail)
      values (${session.address}, 'key.revoke', ${tx.json({ keyId: id })})
    `;
    return true;
  });

  if (!revoked) {
    return jsonResponse({ error: "API key not found" }, 404, request.method);
  }

  return jsonResponse({ ok: true, id }, 200, request.method);
}

function escapeCsvCell(value, allowLeadingMinus = false) {
  let str = value === null || value === undefined ? "" : String(value);
  const dangerousStart = allowLeadingMinus ? /^[=+@\t\r]/ : /^[=+\-@\t\r]/;
  if (dangerousStart.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function serializeTopupExport(row) {
  return {
    id: row.id,
    amountMicro: Number(row.amount_micro),
    treasury: row.treasury,
    state: row.state,
    authorization: row.authorization,
    validBefore: Number(row.valid_before),
    fromBlock: Number(row.from_block),
    txHash: row.tx_hash ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

export async function handleLedger({ request, sql, session }) {
  if (!session) {
    return jsonResponse({ error: "Authentication required" }, 401, request.method);
  }

  const [acctRows, rows, topupRows] = await Promise.all([
    sql`
      select credit_micro
      from accounts
      where address = ${session.address}
    `,
    sql`
      select id, delta_micro, kind, ref, created_at
      from ledger
      where address = ${session.address}
      order by created_at asc, id asc
    `,
    sql`
      select
        id, amount_micro, treasury, state, "authorization",
        valid_before, from_block, tx_hash, created_at, updated_at
      from topups
      where address = ${session.address}
      order by created_at asc
    `
  ]);

  const topups = topupRows.map(serializeTopupExport);
  const topupById = new Map(topups.map((t) => [t.id, t]));
  const creditedTopupIds = new Set();

  let running = 0n;
  const ascEntries = rows.map((row) => {
    const delta = BigInt(row.delta_micro);
    running += delta;
    const topup = row.kind === "topup" && row.ref ? topupById.get(row.ref) ?? null : null;
    if (topup) {
      creditedTopupIds.add(topup.id);
    }
    return {
      id: Number(row.id),
      deltaMicro: Number(delta),
      runningBalanceMicro: Number(running),
      kind: row.kind,
      ref: row.ref ?? null,
      createdAt: new Date(row.created_at).toISOString(),
      topup
    };
  });

  const entries = ascEntries.reverse();
  const url = new URL(request.url);
  const format = url.searchParams.get("format");
  const download = url.searchParams.get("download") === "1";

  if (format === "csv") {
    const lines = [
      "id,created_at,kind,delta_micro,running_balance_micro,ref,topup_id,topup_state,topup_treasury,topup_tx_hash,topup_authorization"
    ];
    for (const row of entries) {
      lines.push(
        [
          escapeCsvCell(row.id),
          escapeCsvCell(row.createdAt),
          escapeCsvCell(row.kind),
          escapeCsvCell(row.deltaMicro, true),
          escapeCsvCell(row.runningBalanceMicro, true),
          escapeCsvCell(row.ref ?? ""),
          escapeCsvCell(row.topup?.id ?? ""),
          escapeCsvCell(row.topup?.state ?? ""),
          escapeCsvCell(row.topup?.treasury ?? ""),
          escapeCsvCell(row.topup?.txHash ?? ""),
          escapeCsvCell(row.topup?.authorization ?? "")
        ].join(",")
      );
    }
    for (const t of topups) {
      if (creditedTopupIds.has(t.id)) {
        continue;
      }
      lines.push(
        [
          "",
          escapeCsvCell(t.createdAt),
          escapeCsvCell(`topup_${t.state}`),
          "0",
          "",
          escapeCsvCell(t.id),
          escapeCsvCell(t.id),
          escapeCsvCell(t.state),
          escapeCsvCell(t.treasury),
          escapeCsvCell(t.txHash ?? ""),
          escapeCsvCell(t.authorization)
        ].join(",")
      );
    }
    return new Response(request.method === "HEAD" ? null : `${lines.join("\n")}\n`, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="stackio-ledger.csv"',
        "cache-control": "no-store"
      }
    });
  }

  const extraHeaders =
    format === "json" || download
      ? { "content-disposition": 'attachment; filename="stackio-ledger.json"' }
      : {};

  return new Response(
    request.method === "HEAD"
      ? null
      : JSON.stringify({
          address: session.address,
          balanceMicro:
            acctRows.length > 0 ? Number(acctRows[0].credit_micro) : Number(running),
          exportedAt: new Date().toISOString(),
          entries,
          topups
        }),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...extraHeaders
      }
    }
  );
}
