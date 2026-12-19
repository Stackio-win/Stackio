import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.join(ROOT, "migrations");

function redactConnectionString(message, databaseUrl) {
  let text = String(message ?? "");
  if (databaseUrl) {
    text = text.split(databaseUrl).join("[REDACTED]");
  }
  return text.replace(/(postgres(?:ql)?:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@");
}

async function listMigrationFiles() {
  let info;
  try {
    info = await stat(MIGRATIONS_DIR);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  if (!info.isDirectory()) {
    return [];
  }

  const entries = await readdir(MIGRATIONS_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function main() {
  const dryRun = process.argv.includes("--dry");
  const databaseUrl = process.env.DATABASE_URL?.trim();

  if (!databaseUrl) {
    console.error("DATABASE_URL environment variable is required");
    process.exitCode = 1;
    return;
  }

  const files = await listMigrationFiles();
  const sql = postgres(databaseUrl, { max: 1 });

  try {
    if (dryRun) {
      const reg = await sql`select to_regclass('public._migrations') as name`;
      const applied = new Set();
      if (reg[0]?.name) {
        const rows = await sql`select name from _migrations order by name`;
        for (const row of rows) {
          applied.add(row.name);
        }
      }

      const pending = files.filter((name) => !applied.has(name));
      if (pending.length === 0) {
        console.log("Dry run: no pending migrations.");
        return;
      }
      console.log(`Dry run: ${pending.length} pending migration(s):`);
      for (const name of pending) {
        console.log(`  - ${name}`);
      }
      return;
    }

    await sql`
      create table if not exists _migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )
    `;

    const existing = await sql`select name from _migrations`;
    const applied = new Set(existing.map((row) => row.name));
    const pending = files.filter((name) => !applied.has(name));

    if (pending.length === 0) {
      console.log("Migrations up to date.");
      return;
    }

    for (const name of pending) {
      const filePath = path.join(MIGRATIONS_DIR, name);
      try {
        await sql.begin(async (tx) => {
          await tx.file(filePath);
          await tx`insert into _migrations (name) values (${name})`;
        });
        console.log(`Applied ${name}`);
      } catch (err) {
        const detail = redactConnectionString(err?.message || err, databaseUrl);
        console.error(`Migration failed (${name}): ${detail}`);
        process.exitCode = 1;
        return;
      }
    }
  } catch (err) {
    const detail = redactConnectionString(err?.message || err, databaseUrl);
    console.error(`Migration error: ${detail}`);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main();
