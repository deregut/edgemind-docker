/**
 * node-postgres backed Database (TCP pool) for long-lived Node processes: the dev server and the Node / Docker
 * platform when DATABASE_URL points at a regular Postgres instead of Neon. Never imported by serverless bundles.
 */
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { scrubNul, schema, type AppDb, type Database } from "./client";

const cache = new Map<string, Database>();

export function createPgDatabase(url: string, opts: { max?: number } = {}): Database {
  const hit = cache.get(url);
  if (hit) return hit;
  const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 10 });
  pool.on("error", (e) => console.error("[edgemind] postgres pool error", e.message));
  // Same NUL scrubbing as the Neon client (tool output can contain NUL / \u0000, which Postgres rejects).
  const raw = pool.query.bind(pool) as (...a: any[]) => any;
  (pool as any).query = (cfg: any, values?: any, cb?: any) => {
    if (cfg && typeof cfg === "object" && Array.isArray(cfg.values)) cfg = { ...cfg, values: cfg.values.map(scrubNul) };
    if (Array.isArray(values)) values = values.map(scrubNul);
    return raw(cfg, values, cb);
  };
  const database: Database = {
    db: drizzle({ client: pool, schema }) as unknown as AppDb,
    async execTransaction(statements) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        for (const s of statements) await c.query(s);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    },
    async query<T>(text: string, params: unknown[] = []) {
      return (await pool.query(text, params.map(scrubNul))).rows as T[];
    },
  };
  cache.set(url, database);
  return database;
}
