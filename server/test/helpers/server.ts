import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type pg from "pg";
import { createApp, type App } from "../../src/app.js";
import { mediaHost, type MediaHost } from "../../src/mediaHost.js";
import { migrate } from "../../src/migrate.js";
import type { Pusher } from "../../src/push.js";
import type { Fetch } from "../../src/twilio.js";
import { env } from "./env.js";
import { recordPushes } from "./push.js";
import { TWILIO, VOICE } from "./twilio.js";

export const ORIGIN = "https://phone.example.com";
/** The certificate the Android app is signed with, as keytool prints its fingerprint; a made-up one. */
export const APP_CERT = "C8:C9:CA:CB:CC:CD:CE:CF:D0:D1:D2:D3:D4:D5:D6:D7:D8:D9:DA:DB:DC:DD:DE:DF:E0:E1:E2:E3:E4:E5:E6:E7";
/** How Android names the app signed with APP_CERT in the passkey answers it makes. Written out, so it checks the server's own encoding. */
export const ANDROID_ORIGIN = "android:apk-key-hash:yMnKy8zNzs_Q0dLT1NXW19jZ2tvc3d7f4OHi4-Tl5uc";
/** This server's ntfy, and its made-up password there. */
export const NTFY = { origin: "https://ntfy.example.com", password: randomBytes(16).toString("hex") };
export const RP = { appOrigin: ORIGIN, rpID: "phone.example.com", androidCert: APP_CERT, ntfyOrigin: NTFY.origin };

/** Brings the test database up to date and serves the app on a free local port. */
export async function serveApp(
  pool: pg.Pool,
  twilioFetch: Fetch,
  host: MediaHost = mediaHost(),
  { push = recordPushes(), copyPasskeys = async () => {} }: { push?: Pusher; copyPasskeys?: () => Promise<void> } = {},
): Promise<{ app: App; server: Server; base: string; host: MediaHost }> {
  await migrate(env("TEST_OWNER_URL"));
  const app = createApp(pool, RP, TWILIO, twilioFetch, host, push, { config: VOICE, sdk: "/* voice sdk */" }, copyPasskeys);
  const server = createServer((req, res) => app.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { app, server, base: `http://127.0.0.1:${address.port}`, host };
}
