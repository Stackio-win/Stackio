import { parseScaledDecimal } from "./catalogue.js";
import { withDb, withTransaction } from "./db.js";
import { redactSecrets } from "./security.js";

const GPUPERHOUR_CSV_URL = "https://api.gpuperhour.com/api/price-index/export.csv?days=30";
const GETDEPLOYING_HTML_URL = "https://getdeploying.com/gpus";
const DEFAULT_REFRESH_MINUTES = 30;

const GPH_SLUG_TO_GPU = new Map([
  ["rtx-4090", { key: "rtx4090", priority: 1 }],
  ["a100-sxm-80gb", { key: "a100", priority: 1 }],
  ["a100-pcie-80gb", { key: "a100", priority: 2 }],
  ["h100-sxm-80gb", { key: "h100", priority: 1 }],
  ["h100-pcie-80gb", { key: "h100", priority: 2 }],
  ["h200-sxm", { key: "h200", priority: 1 }],
  ["h200-nvl", { key: "h200", priority: 2 }],
  ["b200-sxm", { key: "b200", priority: 1 }],
  ["l40s", { key: "l40s", priority: 1 }],
  ["rtx-5090", { key: "rtx5090", priority: 1 }],
  ["mi300x", { key: "mi300x", priority: 1 }]
]);

const GD_NAME_PATTERNS = [
  { key: "rtx4090", pattern: /^Nvidia RTX 4090\b/i },
  { key: "a100", pattern: /^Nvidia A100\b/i },
  { key: "h100", pattern: /^Nvidia H100\b/i },
  { key: "h200", pattern: /^Nvidia H200\b/i },
  { key: "b200", pattern: /^Nvidia B200\b/i },
  { key: "l40s", pattern: /^Nvidia L40S\b/i },
  { key: "rtx5090", pattern: /^Nvidia RTX 5090\b/i },
  { key: "mi300x", pattern: /^AMD MI300X\b/i }
];

export function getGpuRefreshIntervalMinutes(env) {
  const raw = env?.GPU_PRICE_REFRESH_MINUTES;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_REFRESH_MINUTES;
  }
  const parsed = Number(String(raw).trim());
  if (!Number.isInteger(parsed) || parsed < 5 || parsed > 1440) {
    throw new Error("GPU_PRICE_REFRESH_MINUTES must be an integer between 5 and 1440");
  }
  return parsed;
}

function parseCsvLine(line) {
  const cells = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

function parseMicroUsd(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^\$/, "");
  if (!cleaned || cleaned === "--") {
    return null;
  }
  try {
    const micro = parseScaledDecimal(cleaned, 6);
    return micro > 0n ? micro : null;
  } catch {
    return null;
  }
}

export async function fetchGpuPerHourData() {
  const res = await fetch(GPUPERHOUR_CSV_URL, {
    headers: { accept: "text/csv,text/plain,*/*" }
  });
  if (!res.ok) {
    throw new Error(`GPUPerHour HTTP ${res.status}`);
  }
  const text = await res.text();
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error("GPUPerHour CSV returned no rows");
  }

  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const idxDate = header.indexOf("snapshot_date");
  const idxSlug = header.indexOf("gpu_slug");
  const idxMedian = header.indexOf("median_price_per_gpu");
  const idxProviders = header.indexOf("provider_count");
  if (idxDate < 0 || idxSlug < 0 || idxMedian < 0) {
    throw new Error("GPUPerHour CSV missing expected columns");
  }

  // Keep highest-priority variant per GPU key and day.
  const byGpuDay = new Map();
  let newestDate = null;

  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    const cols = parseCsvLine(lines[i]);
    const day = (cols[idxDate] || "").trim();
    const slug = (cols[idxSlug] || "").trim().toLowerCase();
    const mapping = GPH_SLUG_TO_GPU.get(slug);
    if (!mapping || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      continue;
    }
    const medianMicro = parseMicroUsd(cols[idxMedian]);
    if (medianMicro === null) {
      continue;
    }
    const providerCount =
      idxProviders >= 0 && /^\d+$/.test((cols[idxProviders] || "").trim())
        ? Number(cols[idxProviders].trim())
        : null;

    if (!newestDate || day > newestDate) {
      newestDate = day;
    }

    let dayMap = byGpuDay.get(mapping.key);
    if (!dayMap) {
      dayMap = new Map();
      byGpuDay.set(mapping.key, dayMap);
    }
    const prev = dayMap.get(day);
    if (!prev || mapping.priority < prev.priority) {
      dayMap.set(day, {
        day,
        priceMicro: medianMicro,
        providers: providerCount,
        priority: mapping.priority
      });
    }
  }

  return { byGpuDay, newestDate };
}

export async function fetchGetDeployingData() {
  const res = await fetch(GETDEPLOYING_HTML_URL, {
    headers: { accept: "text/html,*/*" }
  });
  if (!res.ok) {
    throw new Error(`GetDeploying HTTP ${res.status}`);
  }
  const htmlText = await res.text();
  const rows = [...htmlText.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  const byGpu = new Map();

  for (const rowMatch of rows) {
    const cells = [...rowMatch[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) =>
      c[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    );
    if (cells.length < 5) {
      continue;
    }
    const gpuNameCell = cells[0];
    const medianCell = cells[3];
    const providersCell = cells[4];

    const matched = GD_NAME_PATTERNS.find((item) => item.pattern.test(gpuNameCell));
    if (!matched || byGpu.has(matched.key)) {
      continue;
    }

    const medianMicro = parseMicroUsd(medianCell);
    if (medianMicro === null) {
      continue;
    }
    const provMatch = providersCell.match(/(\d+)/);
    const providers = provMatch ? Number(provMatch[1]) + (providersCell.includes("+") ? 1 : 0) : null;
    byGpu.set(matched.key, { priceMicro: medianMicro, providers });
  }

  return { byGpu, date: new Date().toISOString().slice(0, 10) };
}

export async function getGpuPriceState(sql) {
  if (!sql) {
    return {
      status: "never",
      lastSuccessAt: null,
      lastAttemptAt: null,
      sources: [],
      lastError: null
    };
  }
  try {
    const rows = await sql`
      select last_attempt_at, last_success_at, status, sources_json, last_error
      from gpu_price_state
      where id = 1
    `;
    const row = rows[0] ?? null;
    return {
      status: row?.status ?? "never",
      lastSuccessAt: row?.last_success_at ? new Date(row.last_success_at).toISOString() : null,
      lastAttemptAt: row?.last_attempt_at ? new Date(row.last_attempt_at).toISOString() : null,
      sources: Array.isArray(row?.sources_json) ? row.sources_json : [],
      lastError: row?.last_error ?? null
    };
  } catch {
    return {
      status: "never",
      lastSuccessAt: null,
      lastAttemptAt: null,
      sources: [],
      lastError: null
    };
  }
}

async function recordGpuFeedFailure(sql, message, sources) {
  try {
    await sql`
      insert into gpu_price_state (id, last_attempt_at, status, sources_json, last_error)
      values (1, now(), 'never', ${sql.json(sources)}, ${message})
      on conflict (id) do update set
        last_attempt_at = now(),
        sources_json = excluded.sources_json,
        last_error = excluded.last_error
    `;
  } catch {
    // Ignore failure write if table is not yet created.
  }
}

export async function refreshGpuPrices(sql, env, { force = false } = {}) {
  const intervalMinutes = getGpuRefreshIntervalMinutes(env);
  const current = await getGpuPriceState(sql);
  if (!force && current.lastSuccessAt) {
    const elapsedMs = Date.now() - Date.parse(current.lastSuccessAt);
    if (Number.isFinite(elapsedMs) && elapsedMs < intervalMinutes * 60_000) {
      return {
        skipped: true,
        reason: "within_interval",
        intervalMinutes,
        lastSuccessAt: current.lastSuccessAt,
        updated: 0
      };
    }
  }

  const [gphOutcome, gdOutcome] = await Promise.allSettled([
    fetchGpuPerHourData(),
    fetchGetDeployingData()
  ]);

  const gph = gphOutcome.status === "fulfilled" ? gphOutcome.value : null;
  const gd = gdOutcome.status === "fulfilled" ? gdOutcome.value : null;

  const sources = [
    {
      id: "gpuperhour",
      name: "GPUPerHour Price Index",
      url: "https://gpuperhour.com/gpu-price-index",
      license: "CC BY 4.0",
      ok: Boolean(gph && gph.byGpuDay.size > 0),
      date: gph?.newestDate ?? null
    },
    {
      id: "getdeploying",
      name: "GetDeploying GPU Index",
      url: "https://getdeploying.com/gpus",
      license: "CC BY 4.0",
      ok: Boolean(gd && gd.byGpu.size > 0),
      date: gd?.date ?? null
    }
  ];

  if (!sources[0].ok && !sources[1].ok) {
    const gphErr = gphOutcome.status === "rejected" ? gphOutcome.reason?.message : "no rows";
    const gdErr = gdOutcome.status === "rejected" ? gdOutcome.reason?.message : "no rows";
    const message = redactSecrets(`GPU price feeds failed: GPUPerHour (${gphErr}); GetDeploying (${gdErr})`, env);
    await recordGpuFeedFailure(sql, message, sources);
    throw new Error(message);
  }

  let updated = 0;
  const todayStr = new Date().toISOString().slice(0, 10);

  await withTransaction(sql, async (tx) => {
    const catalogRows = await tx`
      select key
      from gpu_catalog
      order by sort_order asc
    `;

    for (const row of catalogRows) {
      const gpuKey = row.key;
      const gphDaysMap = gph?.byGpuDay.get(gpuKey) || null;
      const gphPoints = gphDaysMap
        ? Array.from(gphDaysMap.values()).sort((a, b) => a.day.localeCompare(b.day))
        : [];

      for (const pt of gphPoints) {
        await tx`
          insert into gpu_price_history (gpu_key, day, price_micro, source, observed_at)
          values (${gpuKey}, ${pt.day}::date, ${pt.priceMicro.toString()}, 'gpuperhour', now())
          on conflict (gpu_key, day, source) do update set
            price_micro = excluded.price_micro,
            observed_at = now()
        `;
      }

      const gdEntry = gd?.byGpu.get(gpuKey) || null;
      if (gdEntry) {
        await tx`
          insert into gpu_price_history (gpu_key, day, price_micro, source, observed_at)
          values (${gpuKey}, ${todayStr}::date, ${gdEntry.priceMicro.toString()}, 'getdeploying', now())
          on conflict (gpu_key, day, source) do update set
            price_micro = excluded.price_micro,
            observed_at = now()
        `;
      }

      const latestGph = gphPoints.length > 0 ? gphPoints[gphPoints.length - 1] : null;
      const latestGphMicro = latestGph ? latestGph.priceMicro : null;
      const gdMicro = gdEntry ? gdEntry.priceMicro : null;

      let marketMicro = null;
      if (latestGphMicro !== null && gdMicro !== null) {
        marketMicro = (latestGphMicro + gdMicro) / 2n;
      } else if (latestGphMicro !== null) {
        marketMicro = latestGphMicro;
      } else if (gdMicro !== null) {
        marketMicro = gdMicro;
      }

      if (marketMicro === null) {
        continue;
      }

      let low30dMicro = null;
      let high30dMicro = null;
      let change30dBps = null;
      if (gphPoints.length > 0) {
        for (const pt of gphPoints) {
          if (low30dMicro === null || pt.priceMicro < low30dMicro) {
            low30dMicro = pt.priceMicro;
          }
          if (high30dMicro === null || pt.priceMicro > high30dMicro) {
            high30dMicro = pt.priceMicro;
          }
        }
        const firstPrice = gphPoints[0].priceMicro;
        const lastPrice = gphPoints[gphPoints.length - 1].priceMicro;
        if (firstPrice > 0n) {
          change30dBps = Number(((lastPrice - firstPrice) * 10_000n) / firstPrice);
        }
      }

      const providers = Math.max(latestGph?.providers ?? 0, gdEntry?.providers ?? 0) || null;
      const sourceBreakdown = {
        gpuperhourMicro: latestGphMicro !== null ? latestGphMicro.toString() : null,
        getdeployingMicro: gdMicro !== null ? gdMicro.toString() : null
      };

      await tx`
        update gpu_catalog
        set market_micro = ${marketMicro.toString()},
            low_30d_micro = ${low30dMicro !== null ? low30dMicro.toString() : null},
            high_30d_micro = ${high30dMicro !== null ? high30dMicro.toString() : null},
            change_30d_bps = ${change30dBps},
            providers = ${providers},
            sources_json = ${tx.json(sourceBreakdown)},
            price_updated_at = now()
        where key = ${gpuKey}
      `;
      updated += 1;
    }

    const nextStatus = updated > 0 ? "populated" : "empty";
    await tx`
      insert into gpu_price_state (
        id, last_attempt_at, last_success_at, status, sources_json, last_error
      ) values (
        1, now(), now(), ${nextStatus}, ${tx.json(sources)}, null
      )
      on conflict (id) do update set
        last_attempt_at = now(),
        last_success_at = now(),
        status = excluded.status,
        sources_json = excluded.sources_json,
        last_error = null
    `;
  });

  console.log(
    JSON.stringify({
      event: "gpu_prices_refreshed",
      updated,
      sources: sources.map((s) => ({ id: s.id, ok: s.ok, date: s.date }))
    })
  );

  return {
    skipped: false,
    updated,
    sources,
    lastSuccessAt: new Date().toISOString()
  };
}

export async function runGpuPriceRefreshWithDb(env, opts = {}) {
  return withDb(env, (sql) => refreshGpuPrices(sql, env, opts));
}
