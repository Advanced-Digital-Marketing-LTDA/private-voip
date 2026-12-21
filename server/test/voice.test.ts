import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import pg from "pg";
import { expectedSignature } from "../src/twilio.js";
import { accessToken, loadVoiceSdk, TOKEN_TTL_SECONDS } from "../src/voice.js";
import { env } from "./helpers/env.js";
import { recordPushes } from "./helpers/push.js";
import { ORIGIN, serveApp } from "./helpers/server.js";
import { rejectsWith, signedInApi } from "./helpers/session.js";
import { NO_TWILIO, TWILIO, VOICE } from "./helpers/twilio.js";

const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
const pushes = recordPushes();
let server: Server;
let base: string;

beforeAll(async () => {
  ({ server, base } = await serveApp(pool, NO_TWILIO, undefined, pushes));
});

afterAll(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.devices cascade");
  pushes.kinds.length = 0;
});

const CALL = `CA${"5".repeat(32)}`;
const CALLEE = "+15551230000";

/** Splits a JWT and checks its HS256 signature with `secret`. */
function verified(token: string, secret: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const [h, p, s] = token.split(".");
  assert.ok(h !== undefined && p !== undefined && s !== undefined && token.split(".").length === 3);
  assert.equal(createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url"), s);
  return { header: JSON.parse(Buffer.from(h, "base64url").toString()), payload: JSON.parse(Buffer.from(p, "base64url").toString()) };
}

test("an Access Token is signed by the voice key and allows exactly calls through the TwiML App and incoming calls", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const iat = now.getTime() / 1000;
  const { header, payload } = verified(accessToken(TWILIO, VOICE, now), VOICE.keySecret);
  assert.deepEqual(header, { alg: "HS256", typ: "JWT", cty: "twilio-fpa;v=1" });
  assert.match(String(payload.jti), new RegExp(`^${VOICE.keySid}-[0-9a-f]{32}$`));
  assert.deepEqual({ ...payload, jti: undefined }, {
    jti: undefined,
    iss: VOICE.keySid,
    sub: TWILIO.accountSid,
    iat,
    exp: iat + TOKEN_TTL_SECONDS,
    grants: { identity: "phone", voice: { incoming: { allow: true }, outgoing: { application_sid: VOICE.twimlAppSid } } },
  });
  assert.throws(() => verified(accessToken(TWILIO, VOICE, now), "another secret"));
  assert.notEqual(accessToken(TWILIO, VOICE, now), accessToken(TWILIO, VOICE, now));
});

test("the served SDK bundle defines Twilio.Device", () => {
  assert.match(loadVoiceSdk(), /Twilio\.Device=Twilio\.Device\|\|Voice\.Device/);
});

/** A signed-in session whose device is approved, or pending. */
async function deviceSession(approved: boolean) {
  const api = await signedInApi(admin, base);
  const id = randomBytes(16).toString("base64url").slice(0, 22);
  await admin.query(
    approved
      ? "insert into app.devices (id, public_key, label, wrapped_account_key, approved_via, approved_at) values ($1, $2, 'd', '\\x00', 'setup', now())"
      : "insert into app.devices (id, public_key, label) values ($1, $2, 'd')",
    [id, randomBytes(65)],
  );
  await admin.query("update app.sessions set device_id = $1 where device_id is null", [id]);
  return api;
}

test("only an approved device gets a calling pass", async () => {
  const { token } = (await (await deviceSession(true)).get("/api/voice/token")) as { token: string };
  assert.equal((verified(token, VOICE.keySecret).payload.grants as { identity: string }).identity, "phone");
  await rejectsWith((await deviceSession(false)).get("/api/voice/token"), 403);
  await rejectsWith((await signedInApi(admin, base)).get("/api/voice/token"), 403);
  const res = await fetch(base + "/api/voice/token");
  assert.equal(res.status, 401);
});

/** Posts a voice webhook the way Twilio does, signed with `secret` over the URL it went to. */
async function postVoice(path: string, params: Record<string, string>, secret = TWILIO.webhookKeySecret) {
  const form = new URLSearchParams(params);
  const res = await fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      "x-twilio-webhooks-signature-settings": `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256`,
      "x-twilio-signature": expectedSignature(secret, ORIGIN + path, form),
    },
    body: form.toString(),
  });
  return { status: res.status, text: await res.text() };
}

const outbound = (overrides: Record<string, string> = {}) => ({
  AccountSid: TWILIO.accountSid,
  ApplicationSid: VOICE.twimlAppSid,
  CallSid: CALL,
  From: "client:phone",
  To: CALLEE,
  ...overrides,
});

test("a browser's call is connected to the number it dialled, with this app's number as caller ID", async () => {
  const res = await postVoice("/twilio/voice/outbound", outbound());
  assert.equal(res.status, 200);
  assert.equal(
    res.text,
    `<?xml version="1.0" encoding="UTF-8"?><Response><Dial callerId="${TWILIO.phoneNumber}" answerOnBridge="true"><Number>${CALLEE}</Number></Dial></Response>`,
  );
  assert.deepEqual(pushes.kinds, []);
});

test("an outgoing call is refused unless Twilio signed it and it comes from this app's browsers to another full number", async () => {
  assert.equal((await postVoice("/twilio/voice/outbound", outbound(), "wrong-secret")).status, 403);
  for (const bad of [
    { AccountSid: `AC${"9".repeat(32)}` },
    { ApplicationSid: `AP${"9".repeat(32)}` },
    { From: "client:someone" },
    { From: "+15551239999" },
  ]) {
    assert.equal((await postVoice("/twilio/voice/outbound", outbound(bad))).status, 403, JSON.stringify(bad));
  }
  for (const bad of [{ To: "5551230000" }, { To: "+1555<x>" }, { To: TWILIO.phoneNumber }, { CallSid: "CA1" }]) {
    assert.equal((await postVoice("/twilio/voice/outbound", outbound(bad))).status, 400, JSON.stringify(bad));
  }
});

const inbound = (overrides: Record<string, string> = {}) => ({
  AccountSid: TWILIO.accountSid,
  CallSid: CALL,
  From: CALLEE,
  To: TWILIO.phoneNumber,
  ...overrides,
});

test("an incoming call rings every browser for 30 seconds and sends one call notification", async () => {
  const res = await postVoice("/twilio/voice/inbound", inbound());
  assert.equal(res.status, 200);
  assert.equal(
    res.text,
    '<?xml version="1.0" encoding="UTF-8"?><Response><Dial answerOnBridge="true" timeout="30"><Client><Identity>phone</Identity></Client></Dial></Response>',
  );
  assert.deepEqual(pushes.kinds, ["call"]);
});

test("an incoming call is refused, with no notification, unless Twilio signed it for this account and number", async () => {
  assert.equal((await postVoice("/twilio/voice/inbound", inbound(), "wrong-secret")).status, 403);
  assert.equal((await postVoice("/twilio/voice/inbound", inbound({ AccountSid: `AC${"9".repeat(32)}` }))).status, 403);
  assert.equal((await postVoice("/twilio/voice/inbound", inbound({ To: "+15551239999" }))).status, 403);
  assert.equal((await postVoice("/twilio/voice/inbound", inbound({ CallSid: "nope" }))).status, 400);
  assert.deepEqual(pushes.kinds, []);
});
