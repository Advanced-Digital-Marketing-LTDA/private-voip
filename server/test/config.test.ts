import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig, loadMigrationUrl } from "../src/config.js";

const ok = {
  PORT: "3000",
  DATABASE_URL: "postgres://voip_app:secret@postgres:5432/voip",
  APP_ORIGIN: "https://phone.example.com",
};

test("accepts a postgres URL with a user and a password, and takes the passkey site from APP_ORIGIN", () => {
  assert.deepEqual(loadConfig(ok), {
    port: 3000,
    databaseUrl: ok.DATABASE_URL,
    appOrigin: "https://phone.example.com",
    rpID: "phone.example.com",
  });
});

test("refuses a database URL without a password", () => {
  assert.throws(() => loadConfig({ ...ok, DATABASE_URL: "postgres://voip_app@postgres:5432/voip" }), ConfigError);
});

test("refuses a database URL that isn't postgres", () => {
  assert.throws(() => loadConfig({ ...ok, DATABASE_URL: "mysql://voip_app:secret@db/voip" }), ConfigError);
});

test("refuses a missing or out-of-range port", () => {
  assert.throws(() => loadConfig({ DATABASE_URL: ok.DATABASE_URL, APP_ORIGIN: ok.APP_ORIGIN }), ConfigError);
  assert.throws(() => loadConfig({ ...ok, PORT: "70000" }), ConfigError);
});

test("accepts a trailing slash on APP_ORIGIN and http only on localhost", () => {
  assert.equal(loadConfig({ ...ok, APP_ORIGIN: "https://phone.example.com/" }).appOrigin, "https://phone.example.com");
  assert.equal(loadConfig({ ...ok, APP_ORIGIN: "http://localhost:3000" }).rpID, "localhost");
});

test("refuses an APP_ORIGIN that is missing, plain http, or more than an origin", () => {
  for (const APP_ORIGIN of [
    undefined,
    "phone.example.com",
    "http://phone.example.com",
    "https://phone.example.com/app",
    "https://phone.example.com?x=1",
    "https://user@phone.example.com",
  ]) {
    assert.throws(() => loadConfig({ ...ok, APP_ORIGIN }), ConfigError, String(APP_ORIGIN));
  }
});

test("the migration URL must be a postgres URL with a password", () => {
  assert.equal(loadMigrationUrl({ MIGRATION_DATABASE_URL: "postgres://voip_owner:pw@postgres/voip" }), "postgres://voip_owner:pw@postgres/voip");
  assert.throws(() => loadMigrationUrl({}), ConfigError);
  assert.throws(() => loadMigrationUrl({ MIGRATION_DATABASE_URL: "postgres://voip_owner@postgres/voip" }), ConfigError);
});
