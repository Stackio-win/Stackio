// Every query in this project goes through postgres.js tagged templates.
import postgres from "postgres";

export function createDbClient(env) {
  const connectionString = env?.DB?.connectionString;
  if (!connectionString) {
    throw new Error("Missing DB Hyperdrive binding connectionString");
  }

  // Hyperdrive pools connections across requests, so the Worker opens a
  // short-lived client per request and never holds a global pool.
  return postgres(connectionString, {
    max: 5,
    fetch_types: false,
    prepare: false
  });
}

export async function withDb(env, fn) {
  const sql = createDbClient(env);
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export async function withTransaction(target, fn) {
  if (typeof target === "function") {
    return target.begin(fn);
  }
  return withDb(target, (sql) => sql.begin(fn));
}

export async function checkDatabase(env) {
  if (!env?.DB?.connectionString) {
    return false;
  }
  try {
    await withDb(env, (sql) => sql`select 1`);
    return true;
  } catch {
    return false;
  }
}
