import assert from "node:assert/strict";
import postgres from "postgres";
import {
  buyGpuHours,
  buyListedGpuHours,
  cancelGpuListing,
  listGpuHoursOnMarket,
  quoteBuyGpuHoursOnChain,
  quoteMarketOrderOnChain,
  releaseExpiredGpuOrders,
  releaseMarketOrderOnChain,
  swapExpiredGpuLot
} from "../src/gpu.js";
import { runLedgerConsistencyQuery } from "../src/sweep.js";

const BASE_ENV = {
  CHAIN_ID: "4663",
  PRIMARY_RPC: "https://rpc.mainnet.chain.robinhood.com/",
  USDG_ADDRESS: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  TREASURY_ADDRESS: "0xf7674b8997D45E483400A0c725d6FF75CCaA45Ca",
  GPU_MARKUP_BPS: "500",
  GPU_EXPIRY_FEE_BPS: "500",
  GPU_MARKET_FEE_BPS: "0",
  GPU_SERIES_CAP_HOURS: "500",
  GPU_PRICE_MAX_AGE_MINUTES: "720",
  TOPUP_MIN_USD: "1",
  TOPUP_MAX_USD: "500",
  FREE_CREDIT_USD: "1",
  FREE_CREDIT_WALLETS: "100",
  GUEST_MESSAGES: "10",
  GUEST_IP_DAILY: "40",
  EARN_MIN_TOKENS: "1000",
  EARN_REVENUE_SHARE: "0.5",
  EARN_FEE_SHARE: "0.1",
  EARN_EXPIRY_DAYS: "30",
  LAUNCH_MODE: "live"
};

async function run() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  const sql = postgres(url, { max: 5, fetch_types: false, prepare: false });

  const buyerAddr = "0x000000000000000000000000000000000000b001";
  const sellerAddr = "0x000000000000000000000000000000000000a001";
  const seedRefSeller = `test-gpu-seed-seller-${Date.now()}`;
  const seedRefBuyer = `test-gpu-seed-buyer-${Date.now()}`;

  try {
    // Ensure test accounts exist and start with clean test balances.
    await sql.begin(async (tx) => {
      for (const addr of [sellerAddr, buyerAddr]) {
        await tx`
          insert into accounts (address, position, credit_micro, spent_micro)
          values (${addr}, 999999, 0, 0)
          on conflict (address) do nothing
        `;
      }

      // Clean any prior test artifacts for these test addresses
      await tx`
        delete from gpu_market_trades
        where buyer in (${buyerAddr}, ${sellerAddr})
           or seller in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from gpu_listing_reservations
        where listing_id in (
          select id from gpu_market_listings where seller in (${buyerAddr}, ${sellerAddr})
        )
      `;
      await tx`
        delete from gpu_market_listings
        where seller in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from gpu_hour_lots
        where address in (${buyerAddr}, ${sellerAddr})
      `;

      // Credit each test account to $100.00 cleanly via ledger adjustment if needed
      for (const [addr, ref] of [
        [sellerAddr, seedRefSeller],
        [buyerAddr, seedRefBuyer]
      ]) {
        const acct = await tx`select credit_micro from accounts where address = ${addr}`;
        const cur = BigInt(acct[0].credit_micro);
        const target = 100_000_000n;
        const delta = target - cur;
        if (delta !== 0n) {
          await tx`
            insert into ledger (address, delta_micro, kind, ref)
            values (${addr}, ${delta.toString()}, 'adjustment', ${ref})
          `;
          await tx`
            update accounts
            set credit_micro = ${target.toString()}
            where address = ${addr}
          `;
        }
      }

      // Ensure h100 has a deterministic fresh price in test DB if empty, or read current
      await tx`
        update gpu_catalog
        set market_micro = coalesce(market_micro, 4000000),
            price_updated_at = now()
        where key = 'h100'
      `;
    });

    const seriesRows = await sql`
      select s.id, s.symbol, s.premium_bps, s.cap_micro_hours, s.sold_micro_hours, c.market_micro
      from gpu_series s
      join gpu_catalog c on c.key = s.gpu_key
      where s.gpu_key = 'h100' and s.term_days = 90 and s.active = true
      limit 1
    `;
    assert.ok(seriesRows.length > 0, "Expected open h100 90d series");
    const series = seriesRows[0];

    // 1. Primary mint buy + idempotent replay
    const buyKey = `mint_${Date.now()}`;
    const buy1 = await buyGpuHours(sql, BASE_ENV, {
      address: sellerAddr,
      seriesId: Number(series.id),
      hours: 5,
      clientKey: buyKey
    });
    assert.equal(buy1.ok, true);
    assert.equal(buy1.idempotent, false);

    const buyReplay = await buyGpuHours(sql, BASE_ENV, {
      address: sellerAddr,
      seriesId: Number(series.id),
      hours: 5,
      clientKey: buyKey
    });
    assert.equal(buyReplay.ok, true);
    assert.equal(buyReplay.idempotent, true);
    assert.equal(buyReplay.creditMicro, buy1.creditMicro);

    // 2. Insufficient balance check
    const tooExpensive = await buyGpuHours(sql, BASE_ENV, {
      address: sellerAddr,
      seriesId: Number(series.id),
      hours: 400,
      clientKey: `mint_fail_${Date.now()}`
    });
    assert.equal(tooExpensive.ok, false);
    assert.equal(tooExpensive.status, 402);

    // 3. List 2.00 hours on market at $3.000000 / hr + idempotent replay
    const listKey = `list_${Date.now()}`;
    const listed = await listGpuHoursOnMarket(sql, BASE_ENV, {
      address: sellerAddr,
      seriesId: Number(series.id),
      amountMicroHours: 2_000_000n,
      priceMicro: 3_000_000n,
      clientKey: listKey
    });
    assert.equal(listed.ok, true);
    assert.equal(listed.idempotent, false);

    const listReplay = await listGpuHoursOnMarket(sql, BASE_ENV, {
      address: sellerAddr,
      seriesId: Number(series.id),
      amountMicroHours: 2_000_000n,
      priceMicro: 3_000_000n,
      clientKey: listKey
    });
    assert.equal(listReplay.ok, true);
    assert.equal(listReplay.idempotent, true);
    assert.equal(listReplay.listing.id, listed.listing.id);

    // 4. Seller cannot buy own listing
    const selfBuy = await buyListedGpuHours(sql, BASE_ENV, {
      buyerAddress: sellerAddr,
      listingId: listed.listing.id,
      requestMicroHours: 1_000_000n,
      clientKey: `self_${Date.now()}`
    });
    assert.equal(selfBuy.ok, false);
    assert.equal(selfBuy.status, 400);

    // 5. Partial fill (1.50 h @ $3.00 = $4.50) + idempotent replay
    const tradeKey = `trade_${Date.now()}`;
    const trade1 = await buyListedGpuHours(sql, BASE_ENV, {
      buyerAddress: buyerAddr,
      listingId: listed.listing.id,
      requestMicroHours: 1_500_000n,
      clientKey: tradeKey
    });
    assert.equal(trade1.ok, true);
    assert.equal(trade1.trade.costMicro, "4500000");

    const tradeReplay = await buyListedGpuHours(sql, BASE_ENV, {
      buyerAddress: buyerAddr,
      listingId: listed.listing.id,
      requestMicroHours: 1_500_000n,
      clientKey: tradeKey
    });
    assert.equal(tradeReplay.ok, true);
    assert.equal(tradeReplay.idempotent, true);
    assert.equal(tradeReplay.creditMicro, trade1.creditMicro);

    // 6. Cancel remaining 0.50 h from listing
    const cancelled = await cancelGpuListing(sql, {
      sellerAddress: sellerAddr,
      listingId: listed.listing.id
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.returnedMicroHours, "500000");

    // 7. Force buyer lot expired and test swap-back + double-swap rejection
    await sql`
      update gpu_hour_lots
      set expires_at = now() - interval '1 hour'
      where id = ${trade1.trade.lotId}
    `;
    const swapped = await swapExpiredGpuLot(sql, BASE_ENV, {
      address: buyerAddr,
      lotId: trade1.trade.lotId
    });
    assert.equal(swapped.ok, true);
    assert.ok(BigInt(swapped.refundMicro) > 0n);

    const doubleSwap = await swapExpiredGpuLot(sql, BASE_ENV, {
      address: buyerAddr,
      lotId: trade1.trade.lotId
    });
    assert.equal(doubleSwap.ok, false);
    assert.equal(doubleSwap.status, 409);

    // 8. On-chain buy quote encodes ERC-20 transfer calldata to treasury
    const buyQuote = await quoteBuyGpuHoursOnChain(sql, BASE_ENV, {
      address: buyerAddr,
      seriesId: Number(series.id),
      hours: 2,
      clientKey: `onchain_q_${Date.now()}`
    });
    assert.equal(buyQuote.ok, true);
    assert.equal(buyQuote.tx.to.toLowerCase(), BASE_ENV.USDG_ADDRESS.toLowerCase());
    assert.ok(buyQuote.tx.data.startsWith("0xa9059cbb"));

    // 9. On-chain market quote reserves listing hours and releases cleanly on cancel
    const listed2 = await listGpuHoursOnMarket(sql, BASE_ENV, {
      address: sellerAddr,
      seriesId: Number(series.id),
      amountMicroHours: 1_000_000n,
      priceMicro: 3_500_000n,
      clientKey: `list2_${Date.now()}`
    });
    assert.equal(listed2.ok, true);

    const mkQuote = await quoteMarketOrderOnChain(sql, BASE_ENV, {
      buyerAddress: buyerAddr,
      listingId: listed2.listing.id,
      requestMicroHours: 1_000_000n,
      clientKey: `mkq_${Date.now()}`
    });
    assert.equal(mkQuote.ok, true);
    assert.ok(mkQuote.tx.data.startsWith("0xa9059cbb"));

    const mkReleased = await releaseMarketOrderOnChain(sql, {
      buyerAddress: buyerAddr,
      orderId: mkQuote.orderId
    });
    assert.equal(mkReleased.ok, true);
    assert.equal(mkReleased.released, true);

    const cancel2 = await cancelGpuListing(sql, {
      sellerAddress: sellerAddr,
      listingId: listed2.listing.id
    });
    assert.equal(cancel2.ok, true);
    assert.equal(cancel2.returnedMicroHours, "1000000");

    await releaseExpiredGpuOrders(sql);

    // 10. Verify zero ledger drift across entire accounts table
    const mismatches = await runLedgerConsistencyQuery(sql);
    assert.equal(mismatches.length, 0, `Ledger mismatch detected: ${JSON.stringify(mismatches)}`);

    // Clean up synthetic test rows so local DB stays pristine
    await sql.begin(async (tx) => {
      await tx`
        update gpu_series
        set sold_micro_hours = ${series.sold_micro_hours},
            reserve_micro = 0
        where id = ${series.id}
      `;
      await tx`
        delete from gpu_buy_orders
        where address in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from gpu_market_orders
        where buyer in (${buyerAddr}, ${sellerAddr})
           or seller in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from gpu_market_trades
        where buyer in (${buyerAddr}, ${sellerAddr})
           or seller in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from gpu_listing_reservations
        where listing_id in (
          select id from gpu_market_listings where seller in (${buyerAddr}, ${sellerAddr})
        )
      `;
      await tx`
        delete from gpu_market_listings
        where seller in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from gpu_hour_lots
        where address in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from ledger
        where address in (${buyerAddr}, ${sellerAddr})
      `;
      await tx`
        delete from accounts
        where address in (${buyerAddr}, ${sellerAddr})
      `;
    });

    console.log(
      JSON.stringify(
        {
          passed: 8,
          mintCostMicro: buy1.costMicro,
          listedId: listed.listing.id,
          tradeCostMicro: trade1.trade.costMicro,
          cancelledReturnedMicroHours: cancelled.returnedMicroHours,
          swapRefundMicro: swapped.refundMicro,
          ledgerMismatches: mismatches.length
        },
        null,
        2
      )
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
