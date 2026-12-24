import pg from "pg";
import { migrations } from "./migrations.ts";

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs several statements at once. No parameters. */
  exec(sql: string): Promise<void>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// Counters are bigint in SQL; they stay far below 2^53.
pg.types.setTypeParser(20, Number);

export function postgres(connectionString: string, options: pg.PoolConfig = {}): Db {
  const pool = new pg.Pool({ connectionString, max: 10, ...options });
  pool.on("error", (err) => console.error("idle database connection failed:", err.message));
  const wrap = (c: pg.Pool | pg.PoolClient): Queryable => ({
    query: async <T>(sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as T[],
    exec: async (sql) => void (await c.query(sql)),
  });
  return {
    ...wrap(pool),
    async tx(fn) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("begin");
        const result = await fn(wrap(client));
        await client.query("commit");
        return result;
      } catch (err) {
        // A connection that cannot roll back must not return to the pool.
        await client.query("rollback").catch((e: Error) => (broken = e));
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

/** Real Postgres compiled to WASM: runs the same SQL in-process for the demo and tests. */
export async function embedded(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = new PGlite({ parsers: { 20: Number } });
  type Runner = Pick<typeof lite, "query" | "exec">;
  const wrap = (c: Runner): Queryable => ({
    query: async <T>(sql: string, params: unknown[] = []) => (await c.query<T>(sql, params)).rows,
    exec: async (sql) => void (await c.exec(sql)),
  });
  return {
    ...wrap(lite),
    tx: (fn) => lite.transaction((t) => fn(wrap(t as unknown as Runner))) as ReturnType<typeof fn>,
    close: () => lite.close(),
  };
}

export async function migrate(db: Db): Promise<void> {
  await db.tx(async (q) => {
    // Several instances may boot together; only one migrates.
    await q.query("select pg_advisory_xact_lock(727274)");
    await q.exec("create table if not exists schema_migrations (version int primary key, applied_at timestamptz not null default now())");
    const [row] = await q.query<{ version: number }>("select coalesce(max(version), 0) as version from schema_migrations");
    for (let v = row!.version; v < migrations.length; v++) {
      await q.exec(migrations[v]!);
      await q.query("insert into schema_migrations (version) values ($1)", [v + 1]);
    }
  });
}
