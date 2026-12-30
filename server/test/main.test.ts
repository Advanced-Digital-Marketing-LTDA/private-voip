import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";
import pg from "pg";
import { readPasskeyCopy } from "../src/passkeyCopy.js";
import { APP_CERT, NTFY } from "./helpers/server.js";
import { TWILIO, VOICE } from "./helpers/twilio.js";

// Runs against the same Postgres server as dbSafety.test.ts (see .github/workflows/infra.yml).
function env(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} must be set to run the database tests`);
  return value;
}

const adminUrl = env("TEST_ADMIN_URL");
const appUrl = env("TEST_APP_URL");
const mainPath = fileURLToPath(new URL("../dist/src/main.js", import.meta.url));

async function freePort(): Promise<number> {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const address = s.address();
  assert.ok(address !== null && typeof address === "object");
  s.close();
  await once(s, "close");
  return address.port;
}

const secrets = mkdtempSync(join(tmpdir(), "voip-secrets-"));
writeFileSync(join(secrets, "api"), `${TWILIO.apiKeySecret}\n`);
writeFileSync(join(secrets, "webhook"), `${TWILIO.webhookKeySecret}\n`);
writeFileSync(join(secrets, "voice"), `${VOICE.keySecret}\n`);
writeFileSync(join(secrets, "ntfy"), `${NTFY.password}\n`);
writeFileSync(
  join(secrets, "vapid"),
  generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" }),
);

async function startApp(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [mainPath], {
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: appUrl,
      APP_ORIGIN: "https://phone.example.com",
      ANDROID_CERT_SHA256: APP_CERT,
      NTFY_BASE_URL: NTFY.origin,
      NTFY_SERVER_PASSWORD_FILE: join(secrets, "ntfy"),
      TWILIO_ACCOUNT_SID: TWILIO.accountSid,
      TWILIO_PHONE_NUMBER: TWILIO.phoneNumber,
      TWILIO_API_KEY_SID: TWILIO.apiKeySid,
      TWILIO_API_KEY_SECRET_FILE: join(secrets, "api"),
      TWILIO_WEBHOOK_KEY_ID: TWILIO.webhookKeyId,
      TWILIO_WEBHOOK_KEY_SECRET_FILE: join(secrets, "webhook"),
      VAPID_PRIVATE_KEY_FILE: join(secrets, "vapid"),
      TWILIO_VOICE_KEY_SID: VOICE.keySid,
      TWILIO_VOICE_KEY_SECRET_FILE: join(secrets, "voice"),
      TWILIO_TWIML_APP_SID: VOICE.twimlAppSid,
      UNLOCK_PASSKEYS_FILE: join(secrets, "passkeys.json"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('"event":"listening"')) resolve();
    });
    child.once("exit", (code) => reject(new Error(`app exited with ${code} before listening`)));
  });
  return child;
}

let app: ChildProcess | undefined;
afterAll(() => {
  app?.kill("SIGKILL");
  rmSync(secrets, { recursive: true, force: true });
});

test("the app copies the saved passkeys when it starts, keeps running and recovers when the database drops an idle connection", async () => {
  // Added before this version of the app ran, so only its start can copy it for the unlock service.
  const passkey = { id: `start-${Date.now()}`, publicKey: new Uint8Array([1, 2, 3]), counter: 7, transports: ["internal"] };
  const saved = new pg.Client({ connectionString: adminUrl });
  await saved.connect();
  await saved.query("insert into app.passkeys (id, public_key, counter, transports, label) values ($1, $2, $3, $4, 'old')", [passkey.id, Buffer.from(passkey.publicKey), passkey.counter, passkey.transports]);
  await saved.end();
  const port = await freePort();
  app = await startApp(port);
  assert.deepEqual((await readPasskeyCopy(join(secrets, "passkeys.json"))).find((p) => p.id === passkey.id), passkey);
  const health = `http://127.0.0.1:${port}/healthz`;
  assert.equal((await fetch(health)).status, 200);

  // The health query's connection now sits idle in the pool; end it from the server side.
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const ended = await admin.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where usename = 'voip_app'",
    );
    assert.ok(ended.rows.length > 0);
  } finally {
    await admin.end();
  }
  await new Promise((r) => setTimeout(r, 500));

  assert.equal(app.exitCode, null, "the app exited after the dropped connection");
  assert.equal((await fetch(health)).status, 200);
});
