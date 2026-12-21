import assert from "node:assert/strict";
import { afterAll, test } from "vitest";
import pg from "pg";
import { findUnsafeDatabaseUser } from "../src/dbSafety.js";
import { migrate } from "../src/migrate.js";
import { MIGRATIONS } from "../src/migrations.js";
import { env } from "./helpers/env.js";

const ownerUrl = env("TEST_OWNER_URL");
const appUrl = env("TEST_APP_URL");
const app = new pg.Pool({ connectionString: appUrl });
afterAll(() => app.end());

test("migrations apply once; a second run changes nothing", async () => {
  await migrate(ownerUrl);
  assert.deepEqual(await migrate(ownerUrl), []);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const ids = await owner.query<{ id: number }>("select id from app.schema_migrations order by id");
    assert.deepEqual(ids.rows.map((r) => r.id), MIGRATIONS.map((m) => m.id));
  } finally {
    await owner.end();
  }
});

test("after migrating, the app's user can use the tables but owns none, so the startup check still passes", async () => {
  await migrate(ownerUrl);
  assert.deepEqual(await findUnsafeDatabaseUser(appUrl), []);
  await app.query("select count(*) from passkeys");
  await app.query("delete from auth_flows where false");
});

test("the app's user can't read or change the migration record", async () => {
  await migrate(ownerUrl);
  await assert.rejects(app.query("select * from schema_migrations"), { code: "42501" });
  await assert.rejects(app.query("delete from schema_migrations"), { code: "42501" });
});
