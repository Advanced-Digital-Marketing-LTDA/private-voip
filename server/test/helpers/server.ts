import assert from "node:assert/strict";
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
export const APP_CERT = Array.from({ length: 32 }, (_, i) => (i + 200).toString(16).toUpperCase().padStart(2, "0")).join(":");
/** How Android names an app signed with a certificate, in the passkey answers it makes. */
export const appOriginOf = (cert: string) => `android:apk-key-hash:${Buffer.from(cert.replaceAll(":", ""), "hex").toString("base64url")}`;
export const RP = { appOrigin: ORIGIN, rpID: "phone.example.com", androidCert: APP_CERT };

/** Brings the test database up to date and serves the app on a free local port. */
export async function serveApp(
  pool: pg.Pool,
  twilioFetch: Fetch,
  host: MediaHost = mediaHost(),
  push: Pusher = recordPushes(),
): Promise<{ app: App; server: Server; base: string; host: MediaHost }> {
  await migrate(env("TEST_OWNER_URL"));
  const app = createApp(pool, RP, TWILIO, twilioFetch, host, push, { config: VOICE, sdk: "/* voice sdk */" });
  const server = createServer((req, res) => app.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { app, server, base: `http://127.0.0.1:${address.port}`, host };
}
