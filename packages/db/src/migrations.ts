import type { SqlClient } from "./pg-client.js";
import { MIGRATIONS } from "./schema.js";

const MIGRATION_ADVISORY_LOCK_KEY = 7_421_990_013;

function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = "";
  let inSingle = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" && sql[i - 1] !== "\\") {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === ";" && !inSingle) {
      const stmt = buf.trim();
      if (stmt) out.push(stmt);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * Apply pending PostgreSQL migrations idempotently.
 * Uses pg_advisory_lock on real PostgreSQL pools so multi-node boots serialize cleanly.
 */
export async function runMigrations(pg: SqlClient): Promise<string[]> {
  const applied: string[] = [];
  const useLock = pg.dialect === "pg";
  if (useLock) {
    await pg.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
  }
  try {
    await pg.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const existingRes = await pg.query<{ id: string }>("SELECT id FROM schema_migrations");
    const done = new Set(existingRes.rows.map((r) => String(r.id)));

    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      if (typeof pg.exec === "function") {
        await pg.exec(m.sql);
        await pg.query(
          "INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING",
          [m.id],
        );
      } else {
        await pg.withTransaction(async (tx) => {
          for (const stmt of splitSqlStatements(m.sql)) {
            await tx.query(stmt);
          }
          await tx.query(
            "INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING",
            [m.id],
          );
        });
      }
      applied.push(m.id);
    }
  } finally {
    if (useLock) {
      try {
        await pg.query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
      } catch {
        /* ignore unlock error on closed conn */
      }
    }
  }
  return applied;
}
