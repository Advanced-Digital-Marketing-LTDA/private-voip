import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.js";

const valid = {
  PORT: "3000",
  PUBLIC_BASE_URL: "https://calls.example.com",
  DATA_DIR: "/data",
  TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_API_KEY_SID: `SK${"b".repeat(32)}`,
  TWILIO_API_KEY_SECRET: "secret",
  TWILIO_TWIML_APP_SID: `AP${"c".repeat(32)}`,
  TWILIO_WEBHOOK_SHARED_KEY_SID: "HKkey",
  TWILIO_WEBHOOK_SHARED_KEY_SECRET: "shared",
  TWILIO_NUMBER: "+14632989623",
  DEVICE_SECRET: "x".repeat(43),
  NTFY_BASE_URL: "https://ntfy.example.com",
  NTFY_PUBLISH_USER: "callserver",
  NTFY_PUBLISH_PASSWORD: "pw",
};

test("a complete environment loads", () => {
  const config = loadConfig(valid);
  assert.equal(config.port, 3000);
  assert.equal(config.publicBaseUrl, "https://calls.example.com");
});

test("any port from 1 to 65535 is accepted", () => {
  for (const port of [1, 9, 80, 65535]) {
    assert.equal(loadConfig({ ...valid, PORT: String(port) }).port, port);
  }
  for (const port of ["0", "65536"]) {
    assert.throws(() => loadConfig({ ...valid, PORT: port }), ConfigError, port);
  }
});

test("every variable is required", () => {
  for (const name of Object.keys(valid)) {
    const env: Record<string, string> = { ...valid };
    delete env[name];
    assert.throws(() => loadConfig(env), ConfigError, name);
  }
});

test("insecure or malformed values are refused", () => {
  const bad: Record<string, string>[] = [
    { PUBLIC_BASE_URL: "http://calls.example.com" },
    { PUBLIC_BASE_URL: "https://calls.example.com/path" },
    { NTFY_BASE_URL: "http://ntfy.example.com" },
    { DEVICE_SECRET: "short" },
    { TWILIO_NUMBER: "14632989623" },
    { TWILIO_API_KEY_SID: `AK${"b".repeat(32)}` },
    { PORT: "70000" },
  ];
  for (const override of bad) {
    assert.throws(() => loadConfig({ ...valid, ...override }), ConfigError, JSON.stringify(override));
  }
});
