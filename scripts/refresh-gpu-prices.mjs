/import postgres from "postgres";
import { refreshGpuPrices } from "../src/gpu-prices.js";

function requireDatabaseUrl() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  return url;
}

async function main() {
  const databaseUrl = requireDatabaseUrl();
  const force = process.argv.includes("--force");
  const sql = postgres(databaseUrl, { max: 5, fetch_types: false, prepare: false });

  try {
    const res = await refreshGpuPrices(sql, process.env, { force });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
