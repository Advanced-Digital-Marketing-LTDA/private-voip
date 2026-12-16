import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig, loadMigrationUrl, loadTwilioConfig } from "../src/config.js";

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

const twilioEnv = {
  TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_PHONE_NUMBER: "+14632989623",
  TWILIO_API_KEY_SID: `SK${"b".repeat(32)}`,
  TWILIO_API_KEY_SECRET_FILE: "/run/secrets/voip/api",
  TWILIO_WEBHOOK_KEY_ID: "webhooks_sharedkey_abc123",
  TWILIO_WEBHOOK_KEY_SECRET_FILE: "/run/secrets/voip/webhook",
};
const files: Record<string, string> = { "/run/secrets/voip/api": "api-secret\n", "/run/secrets/voip/webhook": "hook-secret" };
const readFile = (path: string): string => {
  const text = files[path];
  if (text === undefined) throw new Error("ENOENT");
  return text;
};

test("reads the Twilio settings, and the two secrets from their files without the trailing newline", () => {
  assert.deepEqual(loadTwilioConfig(twilioEnv, readFile), {
    accountSid: twilioEnv.TWILIO_ACCOUNT_SID,
    phoneNumber: "+14632989623",
    apiKeySid: twilioEnv.TWILIO_API_KEY_SID,
    apiKeySecret: "api-secret",
    webhookKeyId: "webhooks_sharedkey_abc123",
    webhookKeySecret: "hook-secret",
  });
});

test("refuses to start when a Twilio setting is missing or malformed", () => {
  const bad: Record<string, (string | undefined)[]> = {
    TWILIO_ACCOUNT_SID: [undefined, "", `AC${"a".repeat(31)}`, `SK${"a".repeat(32)}`, `AC${"A".repeat(32)}`],
    TWILIO_PHONE_NUMBER: [undefined, "4632989623", "+0463298962", "+1 463 298 9623"],
    TWILIO_API_KEY_SID: [undefined, `AC${"b".repeat(32)}`, `SK${"b".repeat(33)}`],
    TWILIO_WEBHOOK_KEY_ID: [undefined, "sharedkey_abc", "webhooks_sharedkey_", "webhooks_sharedkey_a-b"],
    TWILIO_API_KEY_SECRET_FILE: [undefined, "/missing"],
    TWILIO_WEBHOOK_KEY_SECRET_FILE: [undefined, "/missing"],
  };
  for (const [name, values] of Object.entries(bad)) {
    for (const value of values) {
      assert.throws(() => loadTwilioConfig({ ...twilioEnv, [name]: value }, readFile), ConfigError, `${name}=${String(value)}`);
    }
  }
});

test("refuses a secret file that is empty or holds more than one word", () => {
  for (const text of ["", "\n", "two words", "line\nline", " lead"]) {
    const read = (path: string) => (path === "/run/secrets/voip/webhook" ? text : readFile(path));
    assert.throws(() => loadTwilioConfig(twilioEnv, read), ConfigError, JSON.stringify(text));
  }
});
