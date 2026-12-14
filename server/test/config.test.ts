import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.js";

const ok = { PORT: "3000", DATABASE_URL: "postgres://voip_app:secret@postgres:5432/voip" };

test("accepts a postgres URL with a user and a password", () => {
  assert.deepEqual(loadConfig(ok), { port: 3000, databaseUrl: ok.DATABASE_URL });
});

test("refuses a database URL without a password", () => {
  assert.throws(() => loadConfig({ ...ok, DATABASE_URL: "postgres://voip_app@postgres:5432/voip" }), ConfigError);
});

test("refuses a database URL that isn't postgres", () => {
  assert.throws(() => loadConfig({ ...ok, DATABASE_URL: "mysql://voip_app:secret@db/voip" }), ConfigError);
});

test("refuses a missing or out-of-range port", () => {
  assert.throws(() => loadConfig({ DATABASE_URL: ok.DATABASE_URL }), ConfigError);
  assert.throws(() => loadConfig({ ...ok, PORT: "70000" }), ConfigError);
});
