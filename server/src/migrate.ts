import pg from "pg";
import { MIGRATIONS } from "./migrations.js";

// Any fixed number: keeps two migration runs from overlapping.
const LOCK_ID = 7_120_315;

/** Applies every migration not applied yet, each in its own transaction. Returns their ids. */
export async function migrate(ownerUrl: string): Promise<number[]> {
  const client = new pg.Client({ connectionString: ownerUrl, connectionTimeoutMillis: 10_000 });
  await client.connect();
  const applied: number[] = [];
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`
      create table if not exists app.schema_migrations (
        id         integer primary key,
        name       text not null,
        applied_at timestamptz not null default now()
      )`);
    // The default privileges would let voip_app edit this table; it only needs nothing.
    await client.query("revoke all on app.schema_migrations from voip_app");
    const done = await client.query<{ id: number }>("select id from app.schema_migrations");
    const doneIds = new Set(done.rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (doneIds.has(m.id)) continue;
      await client.query("begin");
      try {
        await client.query(m.sql);
        await client.query("insert into app.schema_migrations (id, name) values ($1, $2)", [m.id, m.name]);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback");
        throw err;
      }
      applied.push(m.id);
    }
  } finally {
    await client.end();
  }
  return applied;
}
