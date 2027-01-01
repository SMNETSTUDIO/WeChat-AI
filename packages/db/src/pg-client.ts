import { readFileSync } from "node:fs";
import pg from "pg";

const { Pool } = pg;

export type SqlRow = Record<string, unknown>;

export interface SqlQueryResult<T = SqlRow> {
  rows: T[];
  rowCount: number;
}

export interface SqlExecutor {
  query<T = SqlRow>(text: string, params?: readonly unknown[]): Promise<SqlQueryResult<T>>;
}

export interface SqlClient extends SqlExecutor {
  readonly dialect: "pg" | "pglite";
  withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  exec?(sql: string): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Normalize pg/PGlite TIMESTAMPTZ values (Date | string) into ISO 8601 strings. */
export function toIso(v: unknown, fallback?: string): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && v) return v;
  return fallback ?? new Date(0).toISOString();
}

export function toIsoOrNull(v: unknown): string | null {
  if (v == null || v === "") return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return null;
}

/** Normalize pg Buffer or PGlite Uint8Array BYTEA outputs into Node Buffers. */
export function toBuf(v: unknown): Buffer {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "string") {
    if (v.startsWith("\\x")) return Buffer.from(v.slice(2), "hex");
    return Buffer.from(v, "base64");
  }
  return Buffer.alloc(0);
}

/** Normalize BIGINT / COUNT / SUM outputs (string | bigint | number) into JS numbers. */
export function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

export function toJsonVal<T>(v: unknown, fallback: T): T {
  if (v == null) return fallback;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

export function isPlaceholderDatabaseUrl(url: string | undefined | null): boolean {
  const s = (url ?? "").trim();
  if (!s) return true;
  return /YOUR_PG|YOUR_POSTGRES|YOUR_DB_PASSWORD|USER:PASSWORD@HOST/i.test(s);
}

export function redactDatabaseUrl(url: string): string {
  return String(url || "")
    .replace(/:\/\/([^:/?#]+):([^/?#]*)@/, "://$1:***@")
    .replace(/([?&](?:ssl)?password=)[^&#]*/gi, "$1***");
}

function loadPgSslCa(): string | undefined {
  const raw = (process.env.PG_SSL_CA ?? "").trim();
  if (!raw) return undefined;
  if (raw.includes("BEGIN CERTIFICATE")) return raw.replace(/\\n/g, "\n");
  try {
    return readFileSync(raw, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read PG_SSL_CA file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function stripUrlSslParams(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete("sslmode");
    u.searchParams.delete("ssl");
    u.searchParams.delete("uselibpqcompat");
    return u.toString();
  } catch {
    return rawUrl
      .replace(/([?&])(sslmode|ssl|uselibpqcompat)=[^&#]*(&?)/gi, (_, p1, _k, p3) =>
        p3 ? p1 : "",
      )
      .replace(/[?&]$/, "");
  }
}

function shouldUsePgSsl(
  url: string,
): { connectionString: string; ssl: boolean | { rejectUnauthorized: boolean; ca?: string } } {
  const ca = loadPgSslCa();
  const explicit = (process.env.PG_SSL ?? "").trim().toLowerCase();
  if (explicit === "false") {
    return { connectionString: stripUrlSslParams(url), ssl: false };
  }
  if (explicit === "true") {
    return {
      connectionString: stripUrlSslParams(url),
      ssl: ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true },
    };
  }
  if (explicit === "no-verify") {
    return {
      connectionString: stripUrlSslParams(url),
      ssl: ca ? { rejectUnauthorized: false, ca } : { rejectUnauthorized: false },
    };
  }
  if (/[?&]sslmode=(require|verify-full|verify-ca)\b/i.test(url)) {
    const rejectUnauthorized =
      process.env.PG_SSL_REJECT_UNAUTHORIZED === "false" ? false : true;
    return {
      connectionString: stripUrlSslParams(url),
      ssl: ca ? { rejectUnauthorized, ca } : { rejectUnauthorized },
    };
  }
  return { connectionString: url, ssl: false };
}

export class PgPoolClient implements SqlClient {
  readonly dialect = "pg" as const;
  private readonly pool: InstanceType<typeof Pool>;

  constructor(databaseUrl: string) {
    const max = Math.max(1, Number(process.env.PG_POOL_MAX ?? "16") || 16);
    const connectionTimeoutMillis = Math.max(
      1000,
      Number(process.env.PG_CONNECT_TIMEOUT_MS ?? "10000") || 10_000,
    );
    const idleTimeoutMillis = Math.max(
      5000,
      Number(process.env.PG_IDLE_TIMEOUT_MS ?? "30000") || 30_000,
    );
    const rawStmtTimeout = process.env.PG_STATEMENT_TIMEOUT_MS;
    const stmtTimeout =
      rawStmtTimeout === undefined || rawStmtTimeout.trim() === ""
        ? 30_000
        : Math.floor(Number(rawStmtTimeout));
    const statementTimeout =
      Number.isFinite(stmtTimeout) && stmtTimeout > 0 ? stmtTimeout : undefined;
    const { connectionString, ssl } = shouldUsePgSsl(databaseUrl);
    this.pool = new Pool({
      connectionString,
      max,
      connectionTimeoutMillis,
      idleTimeoutMillis,
      ...(statementTimeout ? { statement_timeout: statementTimeout } : {}),
      ...(ssl ? { ssl } : {}),
    });
    this.pool.on("error", (err: Error) => {
      console.error("[pg]", err.message);
    });
  }

  async query<T = SqlRow>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlQueryResult<T>> {
    const res = await this.pool.query(text, params as unknown[]);
    return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let destroyClient = false;
    try {
      await client.query("BEGIN");
      const tx: SqlExecutor = {
        async query<R = SqlRow>(text: string, params: readonly unknown[] = []) {
          const res = await client.query(text, params as unknown[]);
          return { rows: res.rows as R[], rowCount: res.rowCount ?? res.rows.length };
        },
      };
      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        destroyClient = true;
      }
      throw err;
    } finally {
      client.release(destroyClient);
    }
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

interface PGliteLike {
  query<T = SqlRow>(text: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Single-connection embedded PostgreSQL (PGlite) client with an async mutex so
 * concurrent Promise.all() queries and transactions never interleave.
 */
export class PgliteClient implements SqlClient {
  readonly dialect = "pglite" as const;
  private readonly target: string;
  private dbPromise: Promise<PGliteLike> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(databaseUrl: string) {
    this.target = databaseUrl.trim();
  }

  private async open(): Promise<PGliteLike> {
    if (this.closed) throw new Error("PGlite client is closed");
    if (!this.dbPromise) {
      this.dbPromise = (async () => {
        const mod = (await import("@electric-sql/pglite")) as {
          PGlite: new (dataDir?: string) => PGliteLike;
        };
        const raw = this.target.replace(/^pglite:\/\//i, "");
        if (!raw || raw === "memory" || raw === ":memory:") {
          return new mod.PGlite();
        }
        return new mod.PGlite(raw);
      })();
    }
    return this.dbPromise;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((r) => {
      release = r;
    });
    return prev.then(fn).finally(() => release());
  }

  private async rawQuery<T = SqlRow>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlQueryResult<T>> {
    const db = await this.open();
    const res = await db.query<T>(text, params as unknown[]);
    return {
      rows: res.rows,
      rowCount: typeof res.affectedRows === "number" ? res.affectedRows : res.rows.length,
    };
  }

  query<T = SqlRow>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlQueryResult<T>> {
    return this.runExclusive(() => this.rawQuery<T>(text, params));
  }

  exec(sql: string): Promise<void> {
    return this.runExclusive(async () => {
      const db = await this.open();
      await db.exec(sql);
    });
  }

  withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.runExclusive(async () => {
      const db = await this.open();
      await db.query("BEGIN");
      const tx: SqlExecutor = {
        query: <R = SqlRow>(text: string, params: readonly unknown[] = []) =>
          this.rawQuery<R>(text, params),
      };
      try {
        const result = await fn(tx);
        await db.query("COMMIT");
        return result;
      } catch (err) {
        try {
          await db.query("ROLLBACK");
        } catch {
          /* ignore rollback failure */
        }
        throw err;
      }
    });
  }

  async ping(): Promise<void> {
    await this.query("SELECT 1");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.runExclusive(async () => {
      if (!this.dbPromise) return;
      try {
        const db = await this.dbPromise;
        await db.close();
      } catch {
        /* ignore close failure */
      }
    });
  }
}

export function createSqlClient(databaseUrl: string): SqlClient {
  const url = databaseUrl.trim();
  if (/^pglite:/i.test(url)) {
    return new PgliteClient(url);
  }
  return new PgPoolClient(url);
}
