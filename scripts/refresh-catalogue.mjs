import postgres from "postgres";
import { getCatalogueState, refreshCatalogue } from "../src/catalogue.js";

function redactSecrets(message, databaseUrl, apiKey) {
  let text = String(message ?? "");
  if (databaseUrl) {
    text = text.split(databaseUrl).join("[REDACTED]");
  }
  if (apiKey) {
    text = text.split(apiKey).join("[REDACTED]");
  }
  return text.replace(/(postgres(?:ql)?:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@");
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const modelApiKey = process.env.MODEL_API_KEY?.trim() || "";

  if (!databaseUrl) {
    console.error("DATABASE_URL environment variable is required");
    process.exitCode = 1;
    return;
  }

  if (!modelApiKey) {
    console.log("Skipped catalogue refresh: MODEL_API_KEY is not set.");
    return;
  }

  const env = {
    MODEL_API_KEY: modelApiKey,
    MODEL_API_URL: process.env.MODEL_API_URL?.trim(),
    MARKUP: process.env.MARKUP?.trim(),
    CATALOGUE_REFRESH_MINUTES: process.env.CATALOGUE_REFRESH_MINUTES?.trim() || "30"
  };

  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const result = await refreshCatalogue(sql, env);
    const priceRows = await sql`
      select max(observed_at) as newest_price_at
      from model_prices
    `;
    const newest = priceRows[0]?.newest_price_at
      ? new Date(priceRows[0].newest_price_at).toISOString()
      : "none";
    const state = await getCatalogueState(sql);

    if (result.skipped) {
      console.log(
        `Skipped catalogue refresh (${result.reason}); last refresh ${result.lastSuccessAt ?? "never"}, active models: ${state.modelCount}, newest price timestamp: ${newest}`
      );
      return;
    }

    console.log(
      `Catalogue refreshed: wrote ${result.written} model(s) (status: ${result.status}). Newest price timestamp: ${result.newestPriceAt ?? newest}`
    );
  } catch (err) {
    console.error(`Catalogue refresh failed: ${redactSecrets(err?.message || err, databaseUrl, modelApiKey)}`);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main();
