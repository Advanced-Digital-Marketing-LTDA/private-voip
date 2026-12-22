import assert from "node:assert/strict";
import { test } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { ConfigError, loadConfig, loadMigrationUrl, loadNtfyPassword, loadTwilioConfig, loadVapidPem, loadVoiceConfig } from "../src/config.js";
import { vapidKeyFromPem } from "../src/push.js";

const ok = {
  PORT: "3000",
  DATABASE_URL: "postgres://voip_app:secret@postgres:5432/voip",
  APP_ORIGIN: "https://phone.example.com",
  ANDROID_CERT_SHA256: Array(32).fill("A1").join(":"),
  NTFY_BASE_URL: "https://ntfy.example.com",
};

test("accepts a postgres URL with a user and a password, and takes the passkey site from APP_ORIGIN", () => {
  assert.deepEqual(loadConfig(ok), {
    port: 3000,
    databaseUrl: ok.DATABASE_URL,
    appOrigin: "https://phone.example.com",
    rpID: "phone.example.com",
    androidCert: ok.ANDROID_CERT_SHA256,
    ntfyOrigin: "https://ntfy.example.com",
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

const ORIGINS = [["APP_ORIGIN", "appOrigin"], ["NTFY_BASE_URL", "ntfyOrigin"]] as const;

test("accepts a trailing slash on APP_ORIGIN and NTFY_BASE_URL, and http only on localhost", () => {
  for (const [name, field] of ORIGINS) {
    assert.equal(loadConfig({ ...ok, [name]: "https://site.example.com/" })[field], "https://site.example.com");
    assert.equal(loadConfig({ ...ok, [name]: "http://localhost:3000" })[field], "http://localhost:3000");
  }
  assert.equal(loadConfig({ ...ok, APP_ORIGIN: "http://localhost:3000" }).rpID, "localhost");
});

test("refuses an APP_ORIGIN or NTFY_BASE_URL that is missing, plain http, or more than an origin, and names it", () => {
  for (const [name] of ORIGINS) {
    for (const value of [
      undefined,
      "phone.example.com",
      "http://phone.example.com",
      "https://phone.example.com/app",
      "https://phone.example.com?x=1",
      "https://user@phone.example.com",
    ]) {
      assert.throws(() => loadConfig({ ...ok, [name]: value }), (err) => err instanceof ConfigError && err.message.startsWith(name), `${name} ${value}`);
    }
  }
});

test("reads the server's ntfy password from its file, and refuses a missing, empty or broken one", () => {
  const env = { NTFY_SERVER_PASSWORD_FILE: "/run/secrets/voip/ntfy-server-password" };
  const holding = (text: string) => (path: string) => {
    assert.equal(path, env.NTFY_SERVER_PASSWORD_FILE);
    return text;
  };
  assert.equal(loadNtfyPassword(env, holding("a1b2c3\n")), "a1b2c3");
  assert.throws(() => loadNtfyPassword({}, holding("a1b2c3\n")), ConfigError);
  for (const text of ["", "\n", "a1 b2\n", "a1\nb2\n"]) assert.throws(() => loadNtfyPassword(env, holding(text)), ConfigError, JSON.stringify(text));
});

test("refuses a signing certificate fingerprint that isn't one as keytool prints it", () => {
  const cert = ok.ANDROID_CERT_SHA256;
  for (const bad of [undefined, "", cert.toLowerCase(), cert.replaceAll(":", ""), cert.slice(3), `${cert}:A1`, `${cert}:`, `SHA256: ${cert}`]) {
    assert.throws(() => loadConfig({ ...ok, ANDROID_CERT_SHA256: bad }), ConfigError, String(bad));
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

test("reads the VAPID key from its file, as openssl writes it, and refuses a missing or non-PEM file", () => {
  const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" }).toString();
  const env = { VAPID_PRIVATE_KEY_FILE: "/run/secrets/voip/vapid-private-key" };
  const read = (path: string) => {
    assert.equal(path, env.VAPID_PRIVATE_KEY_FILE);
    return pem;
  };
  assert.equal(vapidKeyFromPem(loadVapidPem(env, read)).publicKey.length, 65);
  assert.throws(() => loadVapidPem({}, read), ConfigError);
  assert.throws(() => loadVapidPem(env, () => { throw new Error("ENOENT"); }), /can't read/);
  assert.throws(() => loadVapidPem(env, () => "a1b2c3\n"), /PEM private key/);
});

test("reads the calling settings and the voice key's secret from its file, and refuses malformed ones", () => {
  const env = {
    TWILIO_VOICE_KEY_SID: `SK${"a".repeat(32)}`,
    TWILIO_VOICE_KEY_SECRET_FILE: "/run/secrets/voip/twilio-voice-key-secret",
    TWILIO_TWIML_APP_SID: `AP${"b".repeat(32)}`,
  };
  const read = (path: string) => {
    assert.equal(path, env.TWILIO_VOICE_KEY_SECRET_FILE);
    return "voice-secret\n";
  };
  assert.deepEqual(loadVoiceConfig(env, read), { keySid: env.TWILIO_VOICE_KEY_SID, keySecret: "voice-secret", twimlAppSid: env.TWILIO_TWIML_APP_SID });
  for (const [name, value] of [
    ["TWILIO_VOICE_KEY_SID", undefined],
    ["TWILIO_VOICE_KEY_SID", `AP${"a".repeat(32)}`],
    ["TWILIO_VOICE_KEY_SID", `SK${"A".repeat(32)}`],
    ["TWILIO_TWIML_APP_SID", undefined],
    ["TWILIO_TWIML_APP_SID", `SK${"b".repeat(32)}`],
    ["TWILIO_VOICE_KEY_SECRET_FILE", undefined],
  ] as const) {
    assert.throws(() => loadVoiceConfig({ ...env, [name]: value }, read), ConfigError, `${name}=${String(value)}`);
  }
  assert.throws(() => loadVoiceConfig(env, () => "two words"), ConfigError);
});

/** The error a setting is refused with: each names the variable, so a bad deploy says which one to fix. */
function refusal(load: () => unknown): string {
  try {
    load();
  } catch (err) {
    assert.ok(err instanceof ConfigError, String(err));
    return err.message;
  }
  assert.fail("the setting was accepted");
}

test("a setting of only spaces is missing, and spaces around one are dropped", () => {
  assert.equal(refusal(() => loadConfig({ ...ok, PORT: "  " })), "PORT is required");
  assert.equal(loadConfig({ ...ok, PORT: " 3000 " }).port, 3000);
  assert.equal(loadConfig({ ...ok, DATABASE_URL: ` ${ok.DATABASE_URL} ` }).databaseUrl, ok.DATABASE_URL);
});

test("the port is 1 to 65535 in digits only", () => {
  for (const PORT of ["1", "65535", "00080"]) assert.equal(loadConfig({ ...ok, PORT }).port, Number(PORT), PORT);
  for (const PORT of ["0", "65536", "99999", "123456", "80a", "a80", "-1", "8.5"]) {
    assert.equal(refusal(() => loadConfig({ ...ok, PORT })), "PORT must be a port number between 1 and 65535", PORT);
  }
});

test("a database URL may say postgres or postgresql, and needs a user name and a password", () => {
  const url = "postgresql://voip_app:secret@postgres/voip";
  assert.equal(loadConfig({ ...ok, DATABASE_URL: url }).databaseUrl, url);
  for (const DATABASE_URL of ["not a url", "mysql://a:b@db/voip", "http://a:b@db/voip"]) {
    assert.equal(refusal(() => loadConfig({ ...ok, DATABASE_URL })), "DATABASE_URL must be a postgres:// URL", DATABASE_URL);
  }
  for (const DATABASE_URL of ["postgres://:secret@db/voip", "postgres://voip_app@db/voip", "postgres://db/voip"]) {
    assert.equal(refusal(() => loadConfig({ ...ok, DATABASE_URL })), "DATABASE_URL must include a user name and a password", DATABASE_URL);
  }
});

test("plain http is refused for any host but localhost", () => {
  for (const APP_ORIGIN of ["http://phone.example.com", "http://127.0.0.1:3000", "ftp://localhost"]) {
    assert.equal(
      refusal(() => loadConfig({ ...ok, APP_ORIGIN })),
      "APP_ORIGIN must be an https:// origin with no path, such as https://phone.example.com",
      APP_ORIGIN,
    );
  }
});

test("each Twilio and calling setting must match its whole shape, and a refusal names the setting and the shape", () => {
  const voiceEnv = { TWILIO_VOICE_KEY_SID: `SK${"c".repeat(32)}`, TWILIO_VOICE_KEY_SECRET_FILE: "/run/secrets/voip/api", TWILIO_TWIML_APP_SID: `AP${"d".repeat(32)}` };
  const shapes: [string, string, string, boolean][] = [
    ["TWILIO_ACCOUNT_SID", `AC${"a".repeat(32)}`, "an Account SID (AC and 32 hex characters)", false],
    ["TWILIO_PHONE_NUMBER", "+14632989623", "a number in E.164 form, such as +14632989623", false],
    ["TWILIO_API_KEY_SID", `SK${"b".repeat(32)}`, "an API key SID (SK and 32 hex characters)", false],
    ["TWILIO_WEBHOOK_KEY_ID", "webhooks_sharedkey_abc123", "a shared key id (webhooks_sharedkey_...)", false],
    ["TWILIO_VOICE_KEY_SID", `SK${"c".repeat(32)}`, "an API key SID (SK and 32 hex characters)", true],
    ["TWILIO_TWIML_APP_SID", `AP${"d".repeat(32)}`, "a TwiML App SID (AP and 32 hex characters)", true],
  ];
  for (const [name, good, shape, voice] of shapes) {
    const load = (value: string) =>
      voice ? loadVoiceConfig({ ...voiceEnv, [name]: value }, readFile) : loadTwilioConfig({ ...twilioEnv, [name]: value }, readFile);
    load(good);
    for (const bad of [`x${good}`, `${good}!`, `${good} ${good}`]) {
      assert.equal(refusal(() => load(bad)), `${name} must be ${shape}`, `${name}=${bad}`);
    }
  }
});
