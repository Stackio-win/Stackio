import {
  encodeFunctionData,
  hashTypedData,
  parseAbi,
  parseSignature,
  recoverTypedDataAddress
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { randomHex32 } from "./auth.js";
import { broadcastRawTransaction, readRpc } from "./chain.js";
import { withTransaction } from "./db.js";
import { redactSecrets } from "./security.js";
import {
  isChargingEnabled,
  readJsonObject,
  requireConfigInt,
  validateAddress,
  ValidationError
} from "./validate.js";

const USDG_DOMAIN_NAME = "Global Dollar";
const USDG_DOMAIN_VERSION = "1";
const QUOTE_TTL_SECONDS = 30 * 60;
const CLOCK_SKEW_SECONDS = 5 * 60;
const EXPLORER_BASE = "https://robinhoodchain.blockscout.com";
const TRANSFER_EVENT_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const USDG_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" }
  ]
};

const USDG_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"
]);

function requireConfigAddress(raw, name) {
  try {
    return validateAddress(raw, name);
  } catch {
    throw new Error(`Missing or invalid address config ${name}`);
  }
}

export function getTopupConfig(env) {
  const chainId = requireConfigInt(env?.CHAIN_ID, "CHAIN_ID", { min: 1 });
  const minUsd = requireConfigInt(env?.TOPUP_MIN_USD, "TOPUP_MIN_USD", { min: 1 });
  const maxUsd = requireConfigInt(env?.TOPUP_MAX_USD, "TOPUP_MAX_USD", { min: minUsd });
  const usdgAddress = requireConfigAddress(env?.USDG_ADDRESS, "USDG_ADDRESS");
  const treasuryAddress = requireConfigAddress(env?.TREASURY_ADDRESS, "TREASURY_ADDRESS");
  return { chainId, minUsd, maxUsd, usdgAddress, treasuryAddress };
}

export function parseAmountUsdToMicro(rawAmount, minUsd, maxUsd) {
  if (typeof rawAmount !== "number" || !Number.isFinite(rawAmount)) {
    throw new ValidationError("amount_usd", "amount_usd must be a finite number");
  }
  const str = String(rawAmount);
  if (!/^\d+(?:\.\d{1,2})?$/.test(str)) {
    throw new ValidationError(
      "amount_usd",
      "amount_usd must be a positive number with at most two decimal places"
    );
  }
  const [whole, frac = ""] = str.split(".");
  const cents = BigInt(whole) * 100n + BigInt(frac.padEnd(2, "0"));
  const amountMicro = cents * 10_000n;
  const minMicro = BigInt(minUsd) * 1_000_000n;
  const maxMicro = BigInt(maxUsd) * 1_000_000n;

  if (amountMicro < minMicro || amountMicro > maxMicro) {
    throw new ValidationError(
      "amount_usd",
      `amount_usd must be between ${minUsd} and ${maxUsd}`
    );
  }
  return amountMicro;
}

export function formatMicroToUsd(amountMicro) {
  const big = BigInt(amountMicro);
  const whole = big / 1_000_000n;
  const cents = (big % 1_000_000n) / 10_000n;
  return `${whole}.${cents.toString().padStart(2, "0")}`;
}

export function buildUsdgTypedData({
  chainId,
  usdgAddress,
  from,
  to,
  valueMicro,
  validAfter,
  validBefore,
  nonce
}) {
  const domain = {
    name: USDG_DOMAIN_NAME,
    version: USDG_DOMAIN_VERSION,
    chainId,
    verifyingContract: usdgAddress
  };
  const message = {
    from,
    to,
    value: BigInt(valueMicro).toString(),
    validAfter: String(validAfter),
    validBefore: String(validBefore),
    nonce
  };
  return {
    domain,
    types: USDG_TYPES,
    primaryType: "TransferWithAuthorization",
    message
  };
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

export async function handleTopupQuote({ request, env, session }) {
  if (!session) {
    return jsonResponse({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonResponse(
      { error: "Charging is paused until launch mode is enabled" },
      503,
      request.method
    );
  }

  const config = getTopupConfig(env);
  const body = await readJsonObject(request, { allowedKeys: ["amount_usd"] });
  const amountMicro = parseAmountUsdToMicro(body.amount_usd, config.minUsd, config.maxUsd);
  const nonce = `0x${randomHex32()}`;
  const validBefore = Math.floor(Date.now() / 1000) + QUOTE_TTL_SECONDS;

  const typedData = buildUsdgTypedData({
    chainId: config.chainId,
    usdgAddress: config.usdgAddress,
    from: session.address,
    to: config.treasuryAddress,
    valueMicro: amountMicro,
    validAfter: 0,
    validBefore,
    nonce
  });

  const digest = hashTypedData({
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: {
      ...typedData.message,
      value: amountMicro,
      validAfter: 0n,
      validBefore: BigInt(validBefore)
    }
  });

  return jsonResponse(
    {
      ...typedData,
      digest,
      amountUsd: formatMicroToUsd(amountMicro),
      amountMicro: Number(amountMicro),
      usdgAddress: config.usdgAddress,
      treasuryAddress: config.treasuryAddress,
      chainId: config.chainId,
      validBefore,
      nonce
    },
    200,
    request.method
  );
}

function validateAuthPayload(rawAuth, config, sessionAddress) {
  if (!rawAuth || typeof rawAuth !== "object" || Array.isArray(rawAuth)) {
    throw new ValidationError("authorization", "authorization must be an object");
  }

  const allowed = new Set([
    "from",
    "to",
    "value",
    "validAfter",
    "validBefore",
    "nonce",
    "chainId",
    "verifyingContract",
    "signature"
  ]);
  for (const key of Object.keys(rawAuth)) {
    if (!allowed.has(key)) {
      throw new ValidationError(`authorization.${key}`, `Unexpected field: ${key}`);
    }
  }

  const from = validateAddress(rawAuth.from, "authorization.from");
  if (from !== sessionAddress.toLowerCase()) {
    throw new ValidationError("authorization.from", "Signer does not match active session");
  }

  const to = validateAddress(rawAuth.to, "authorization.to");
  if (to !== config.treasuryAddress) {
    throw new ValidationError("authorization.to", "Treasury address mismatch");
  }

  const verifyingContract = validateAddress(
    rawAuth.verifyingContract,
    "authorization.verifyingContract"
  );
  if (verifyingContract !== config.usdgAddress) {
    throw new ValidationError("authorization.verifyingContract", "USDG contract mismatch");
  }

  if (!Number.isInteger(rawAuth.chainId) || rawAuth.chainId !== config.chainId) {
    throw new ValidationError("authorization.chainId", "Chain ID mismatch");
  }

  const valueStr = String(rawAuth.value ?? "");
  if (!/^\d+$/.test(valueStr)) {
    throw new ValidationError("authorization.value", "value must be an integer string");
  }
  const valueMicro = BigInt(valueStr);
  const minMicro = BigInt(config.minUsd) * 1_000_000n;
  const maxMicro = BigInt(config.maxUsd) * 1_000_000n;
  if (valueMicro < minMicro || valueMicro > maxMicro || valueMicro % 10_000n !== 0n) {
    throw new ValidationError(
      "authorization.value",
      "value out of allowed top-up range or precision"
    );
  }

  const validAfterNum = Number(rawAuth.validAfter);
  if (!Number.isInteger(validAfterNum) || validAfterNum !== 0) {
    throw new ValidationError("authorization.validAfter", "validAfter must be 0");
  }

  const validBeforeNum = Number(rawAuth.validBefore);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (
    !Number.isInteger(validBeforeNum) ||
    validBeforeNum <= nowSeconds ||
    validBeforeNum > nowSeconds + QUOTE_TTL_SECONDS + CLOCK_SKEW_SECONDS
  ) {
    throw new ValidationError(
      "authorization.validBefore",
      "validBefore is expired or beyond allowed window"
    );
  }

  if (typeof rawAuth.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(rawAuth.nonce)) {
    throw new ValidationError("authorization.nonce", "nonce must be a 32-byte hex string");
  }
  const nonce = rawAuth.nonce.toLowerCase();

  if (
    typeof rawAuth.signature !== "string" ||
    rawAuth.signature.length !== 132 ||
    !/^0x[0-9a-fA-F]{130}$/.test(rawAuth.signature)
  ) {
    throw new ValidationError(
      "authorization.signature",
      "signature must be a 65-byte hex signature"
    );
  }

  return {
    from,
    to,
    verifyingContract,
    chainId: rawAuth.chainId,
    valueMicro,
    validAfter: 0,
    validBefore: validBeforeNum,
    nonce,
    signature: rawAuth.signature
  };
}

export async function handleTopupSubmit({ request, env, sql, session }) {
  if (!session) {
    return jsonResponse({ error: "Authentication required" }, 401, request.method);
  }
  if (!isChargingEnabled(env)) {
    return jsonResponse(
      { error: "Charging is paused until launch mode is enabled" },
      503,
      request.method
    );
  }

  const config = getTopupConfig(env);
  const body = await readJsonObject(request, { allowedKeys: ["authorization"] });
  const auth = validateAuthPayload(body.authorization, config, session.address);

  const typedData = buildUsdgTypedData({
    chainId: config.chainId,
    usdgAddress: config.usdgAddress,
    from: auth.from,
    to: auth.to,
    valueMicro: auth.valueMicro,
    validAfter: 0,
    validBefore: auth.validBefore,
    nonce: auth.nonce
  });

  let recovered;
  try {
    recovered = await recoverTypedDataAddress({
      domain: typedData.domain,
      types: typedData.types,
      primaryType: typedData.primaryType,
      message: {
        ...typedData.message,
        value: auth.valueMicro,
        validAfter: 0n,
        validBefore: BigInt(auth.validBefore)
      },
      signature: auth.signature
    });
  } catch {
    return jsonResponse({ error: "Invalid authorization signature" }, 401, request.method);
  }

  if (recovered.toLowerCase() !== session.address.toLowerCase()) {
    return jsonResponse(
      { error: "Authorization signature does not match session address" },
      401,
      request.method
    );
  }

  const blockHex = await readRpc(env, "eth_blockNumber", []);
  const fromBlock = Number(BigInt(blockHex));
  const id = `${session.address.toLowerCase()}:${auth.nonce}`;

  const storedPayload = JSON.stringify({
    from: auth.from,
    to: auth.to,
    value: auth.valueMicro.toString(),
    validAfter: "0",
    validBefore: String(auth.validBefore),
    nonce: auth.nonce,
    chainId: auth.chainId,
    verifyingContract: auth.verifyingContract,
    signature: auth.signature
  });

  return withTransaction(sql, async (tx) => {
    const inserted = await tx`
      insert into topups (
        id, address, amount_micro, treasury, state, "authorization", valid_before, from_block
      ) values (
        ${id},
        ${session.address},
        ${auth.valueMicro.toString()},
        ${config.treasuryAddress},
        'signed',
        ${storedPayload},
        ${auth.validBefore},
        ${fromBlock}
      )
      on conflict (id) do nothing
      returning id, state, amount_micro, valid_before, from_block, tx_hash, error
    `;

    if (inserted.length === 0) {
      const existingRows = await tx`
        select id, state, amount_micro, valid_before, from_block, tx_hash, error
        from topups
        where id = ${id}
          and address = ${session.address}
      `;
      if (existingRows.length === 0) {
        return jsonResponse({ error: "Authorization conflict" }, 409, request.method);
      }
      const row = existingRows[0];
      return jsonResponse(
        {
          id: row.id,
          state: row.state,
          amountMicro: Number(row.amount_micro),
          validBefore: Number(row.valid_before),
          fromBlock: Number(row.from_block),
          txHash: row.tx_hash ?? null,
          error: row.error ?? null,
          explorerUrl: row.tx_hash ? `${EXPLORER_BASE}/tx/${row.tx_hash}` : null,
          duplicate: true
        },
        200,
        request.method
      );
    }

    const row = inserted[0];
    await tx`
      insert into audit (actor, action, detail)
      values (
        ${session.address},
        'topup.signed',
        ${tx.json({
          topupId: row.id,
          amountMicro: auth.valueMicro.toString(),
          fromBlock
        })}
      )
    `;

    return jsonResponse(
      {
        id: row.id,
        state: row.state,
        amountMicro: Number(row.amount_micro),
        validBefore: Number(row.valid_before),
        fromBlock: Number(row.from_block),
        txHash: null,
        error: null,
        explorerUrl: null,
        duplicate: false
      },
      201,
      request.method
    );
  });
}

export async function handleGetTopup({ request, params, sql, session }) {
  if (!session) {
    return jsonResponse({ error: "Authentication required" }, 401, request.method);
  }

  const id = String(params.id || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}:0x[0-9a-f]{64}$/.test(id)) {
    throw new ValidationError("id", "Invalid topup id");
  }

  const rows = await sql`
    select
      id,
      state,
      amount_micro,
      treasury,
      valid_before,
      from_block,
      tx_hash,
      error,
      created_at,
      updated_at
    from topups
    where id = ${id}
      and address = ${session.address}
  `;

  if (rows.length === 0) {
    return jsonResponse({ error: "Top-up not found" }, 404, request.method);
  }

  const row = rows[0];
  return jsonResponse(
    {
      id: row.id,
      state: row.state,
      amountMicro: Number(row.amount_micro),
      treasury: row.treasury,
      validBefore: Number(row.valid_before),
      fromBlock: Number(row.from_block),
      txHash: row.tx_hash ?? null,
      error: row.error ?? null,
      explorerUrl: row.tx_hash ? `${EXPLORER_BASE}/tx/${row.tx_hash}` : null,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    },
    200,
    request.method
  );
}

async function setOperatorGasFlag(sql, isLow) {
  await sql`
    insert into earn_state (key, value)
    values ('operator_gas_low', ${isLow ? "true" : "false"})
    on conflict (key) do update set value = excluded.value
  `;
}

function padTopicAddress(address) {
  return `0x${address.toLowerCase().slice(2).padStart(64, "0")}`;
}

function isPermanentRevertMessage(message) {
  return /execution reverted|invalid signature|authorization|expired|exceeds balance|already used/i.test(
    message
  );
}

function isOutOfGasMessage(message) {
  return /insufficient funds|overshot|intrinsic gas/i.test(message);
}

export async function runTopupsSweep(sql, env) {
  const rawTreasury = env?.TREASURY_ADDRESS?.trim() || "";
  if (!rawTreasury || /^<[^>]+>$/.test(rawTreasury)) {
    console.log(
      JSON.stringify({ event: "topups_sweep_skipped", reason: "treasury_not_configured" })
    );
    return { skipped: true, reason: "treasury_not_configured" };
  }
  const config = getTopupConfig(env);
  let processed = 0;

  const signedRows = await sql`
    select id, address, amount_micro, treasury, "authorization", valid_before
    from topups
    where state = 'signed'
    order by created_at asc
  `;

  if (signedRows.length > 0) {
    const operatorKey = env?.OPERATOR_KEY?.trim();
    if (!operatorKey) {
      await setOperatorGasFlag(sql, true);
      throw new Error("OPERATOR_KEY is missing");
    }

    const account = privateKeyToAccount(operatorKey);
    const nowSeconds = Math.floor(Date.now() / 1000);
    let nextNonce = Number(
      BigInt(await readRpc(env, "eth_getTransactionCount", [account.address, "pending"]))
    );
    let balanceWei = BigInt(await readRpc(env, "eth_getBalance", [account.address, "latest"]));
    const gasPriceWei = BigInt(await readRpc(env, "eth_gasPrice", []));

    for (const row of signedRows) {
      if (Number(row.valid_before) <= nowSeconds) {
        await withTransaction(sql, async (tx) => {
          await tx`
            update topups
            set state = 'failed',
                error = 'Authorization expired before submission',
                updated_at = now()
            where id = ${row.id}
              and state = 'signed'
          `;
          await tx`
            insert into audit (actor, action, detail)
            values (
              ${row.address},
              'topup.failed',
              ${tx.json({ topupId: row.id, reason: "authorization_expired" })}
            )
          `;
        });
        processed += 1;
        continue;
      }

      const auth = JSON.parse(row.authorization);
      const sig = parseSignature(auth.signature);
      const calldata = encodeFunctionData({
        abi: USDG_ABI,
        functionName: "transferWithAuthorization",
        args: [
          auth.from,
          auth.to,
          BigInt(auth.value),
          BigInt(auth.validAfter),
          BigInt(auth.validBefore),
          auth.nonce,
          Number(sig.v ?? (sig.yParity ? 28 : 27)),
          sig.r,
          sig.s
        ]
      });

      let gasEstimate;
      try {
        const estHex = await readRpc(env, "eth_estimateGas", [
          {
            from: account.address,
            to: config.usdgAddress,
            data: calldata
          }
        ]);
        gasEstimate = (BigInt(estHex) * 12n) / 10n;
      } catch (err) {
        const msg = redactSecrets(err?.message || "Gas estimation failed", env);
        if (isOutOfGasMessage(msg)) {
          await setOperatorGasFlag(sql, true);
          await sql`
            insert into audit (actor, action, detail)
            values (null, 'operator.gas_low', ${sql.json({ topupId: row.id })})
          `;
          continue;
        }
        if (isPermanentRevertMessage(msg)) {
          await withTransaction(sql, async (tx) => {
            await tx`
              update topups
              set state = 'failed',
                  error = ${msg.slice(0, 300)},
                  updated_at = now()
              where id = ${row.id}
                and state = 'signed'
            `;
            await tx`
              insert into audit (actor, action, detail)
              values (
                ${row.address},
                'topup.failed',
                ${tx.json({ topupId: row.id, reason: msg.slice(0, 300) })}
              )
            `;
          });
          processed += 1;
        }
        continue;
      }

      const requiredWei = gasEstimate * gasPriceWei;
      if (balanceWei < requiredWei) {
        await setOperatorGasFlag(sql, true);
        await sql`
          insert into audit (actor, action, detail)
          values (null, 'operator.gas_low', ${sql.json({ topupId: row.id })})
        `;
        continue;
      }

      await setOperatorGasFlag(sql, false);

      try {
        const signedTx = await account.signTransaction({
          chainId: config.chainId,
          nonce: nextNonce,
          to: config.usdgAddress,
          data: calldata,
          gas: gasEstimate,
          gasPrice: gasPriceWei,
          value: 0n
        });

        const txHash = await broadcastRawTransaction(env, signedTx);
        nextNonce += 1;
        balanceWei -= requiredWei;

        await withTransaction(sql, async (tx) => {
          await tx`
            update topups
            set state = 'sent',
                tx_hash = ${txHash},
                updated_at = now()
            where id = ${row.id}
              and state = 'signed'
          `;
          await tx`
            insert into audit (actor, action, detail)
            values (
              ${row.address},
              'topup.sent',
              ${tx.json({ topupId: row.id, txHash })}
            )
          `;
        });
        processed += 1;
      } catch (err) {
        const msg = redactSecrets(err?.message || "Submission failed", env);
        if (isOutOfGasMessage(msg)) {
          await setOperatorGasFlag(sql, true);
          await sql`
            insert into audit (actor, action, detail)
            values (null, 'operator.gas_low', ${sql.json({ topupId: row.id })})
          `;
        } else if (isPermanentRevertMessage(msg)) {
          await withTransaction(sql, async (tx) => {
            await tx`
              update topups
              set state = 'failed',
                  error = ${msg.slice(0, 300)},
                  updated_at = now()
              where id = ${row.id}
                and state = 'signed'
            `;
            await tx`
              insert into audit (actor, action, detail)
              values (
                ${row.address},
                'topup.failed',
                ${tx.json({ topupId: row.id, reason: msg.slice(0, 300) })}
              )
            `;
          });
          processed += 1;
        }
      }
    }
  }

  const sentRows = await sql`
    select
      id,
      address,
      amount_micro,
      treasury,
      from_block,
      tx_hash,
      (created_at <= now() - interval '1 hour') as is_stale
    from topups
    where state = 'sent'
    order by updated_at asc
  `;

  for (const row of sentRows) {
    const fromHex = `0x${BigInt(row.from_block).toString(16)}`;
    let logs = [];
    try {
      logs = await readRpc(env, "eth_getLogs", [
        {
          address: config.usdgAddress,
          fromBlock: fromHex,
          toBlock: "latest",
          topics: [
            TRANSFER_EVENT_TOPIC,
            padTopicAddress(row.address),
            padTopicAddress(row.treasury)
          ]
        }
      ]);
    } catch {
      logs = [];
    }

    const expectedValue = BigInt(row.amount_micro);
    const matchingLog = Array.isArray(logs)
      ? logs.find((log) => {
          try {
            return BigInt(log.data) === expectedValue;
          } catch {
            return false;
          }
        })
      : null;

    if (matchingLog) {
      const confirmedTxHash = matchingLog.transactionHash || row.tx_hash;
      await withTransaction(sql, async (tx) => {
        const locked = await tx`
          select id, state
          from topups
          where id = ${row.id}
          for update
        `;
        if (locked.length === 0 || locked[0].state !== "sent") {
          return;
        }

        await tx`
          update topups
          set state = 'credited',
              tx_hash = coalesce(tx_hash, ${confirmedTxHash}),
              updated_at = now()
          where id = ${row.id}
        `;

        const insertedLedger = await tx`
          insert into ledger (address, delta_micro, kind, ref)
          values (${row.address}, ${row.amount_micro.toString()}, 'topup', ${row.id})
          on conflict (kind, ref) where ref is not null do nothing
          returning id
        `;

        if (insertedLedger.length > 0) {
          await tx`
            update accounts
            set credit_micro = credit_micro + ${row.amount_micro.toString()}
            where address = ${row.address}
          `;
        }

        await tx`
          insert into audit (actor, action, detail)
          values (
            ${row.address},
            'topup.credited',
            ${tx.json({
              topupId: row.id,
              amountMicro: row.amount_micro.toString(),
              txHash: confirmedTxHash
            })}
          )
        `;
      });
      processed += 1;
      continue;
    }

    if (row.is_stale) {
      await withTransaction(sql, async (tx) => {
        await tx`
          update topups
          set state = 'review',
              updated_at = now()
          where id = ${row.id}
            and state = 'sent'
        `;
        await tx`
          insert into audit (actor, action, detail)
          values (
            ${row.address},
            'topup.review',
            ${tx.json({ topupId: row.id, txHash: row.tx_hash ?? null })}
          )
        `;
      });
      processed += 1;
    }
  }

  return processed;
}
