import assert from "node:assert/strict";
import { randomBytes, webcrypto } from "node:crypto";
import type { Server } from "node:http";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import pg from "pg";
import { FLOW_COOKIE, SESSION_COOKIE } from "../src/app.js";
import { FLOW_TTL_MS, hashToken, newToken } from "../src/auth.js";
import { KEYS_SCRIPT } from "../src/keysClient.js";
import type { MediaHost } from "../src/mediaHost.js";
import { env } from "./helpers/env.js";
import { ORIGIN, serveApp } from "./helpers/server.js";
import { memoryStore } from "./helpers/session.js";
import { NO_TWILIO } from "./helpers/twilio.js";

// How the app reads requests: bodies, cookies, query values and its answers to them.

const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let server: Server;
let base: string;
let host: MediaHost;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const context: Record<string, any> = { crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob };
runInNewContext(KEYS_SCRIPT, context);
const K = context.PrivateVoipKeys;

beforeAll(async () => {
  ({ server, base, host } = await serveApp(pool, NO_TWILIO));
});

afterAll(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.account_key, app.devices, app.messages cascade");
});

/** A session row for a new passkey; its token goes in the session cookie. */
async function sessionToken(): Promise<string> {
  const token = newToken();
  const passkey = randomBytes(16).toString("base64url");
  await admin.query("insert into app.passkeys (id, public_key, label) values ($1, $2, 'test')", [passkey, Buffer.of(0)]);
  await admin.query("insert into app.sessions (token_hash, passkey_id, expires_at) values ($1, $2, now() + interval '1 hour')", [
    hashToken(token),
    passkey,
  ]);
  return token;
}

function request(path: string, init: { method?: string; cookie?: string; type?: string; body?: string; origin?: string } = {}) {
  const headers: Record<string, string> = {};
  if (init.cookie !== undefined) headers.cookie = init.cookie;
  if (init.type !== undefined) headers["content-type"] = init.type;
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  if (method === "POST") headers.origin = init.origin ?? ORIGIN;
  return fetch(base + path, { method, headers, ...(init.body === undefined ? {} : { body: init.body }) });
}

const status = async (res: Promise<Response>) => (await res).status;
const answer = async (res: Promise<Response>) => {
  const r = await res;
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

/** The first device on the account, set up through the page's own steps, so it is approved. */
async function approvedSession(): Promise<string> {
  const token = await sessionToken();
  const api = {
    get: async (path: string) => (await answer(request(path, { cookie: `${SESSION_COOKIE}=${token}` }))).body,
    post: async (path: string, body: unknown) => {
      const r = await answer(request(path, { cookie: `${SESSION_COOKIE}=${token}`, type: "application/json", body: JSON.stringify(body) }));
      assert.equal(r.status, 200, String(r.body.error));
      return r.body;
    },
  };
  const { device } = await K.loadDevice(api, memoryStore(), "first");
  const started = await K.startSetup(device);
  await K.finishSetup(api, started, started.recoveryText, "first");
  return token;
}

test("a JSON route takes only an application/json body that is a JSON object", async () => {
  const cookie = `${SESSION_COOKIE}=${await sessionToken()}`;
  const post = (type: string | undefined, body: string) => answer(request("/api/devices/reject", { cookie, ...(type === undefined ? {} : { type }), body }));
  assert.equal((await post(undefined, "{}")).status, 415);
  assert.equal((await post("text/plain", "{}")).status, 415);
  assert.equal((await post("text/application/json", "{}")).status, 415);
  assert.equal((await post("application/jsonx", "{}")).status, 415);
  for (const body of ["null", "[]", "[{}]", "3", '"x"', "true"]) {
    assert.deepEqual(await post("application/json", body), { status: 400, body: { error: "body must be a JSON object" } }, body);
  }
  assert.deepEqual(await post("application/json", "{"), { status: 400, body: { error: "body is not valid JSON" } });
  // An object gets past the body checks to the route's own: here, that this session has no approved device.
  for (const type of ["application/json", "Application/JSON; charset=utf-8"]) {
    assert.equal((await post(type, "{}")).status, 403, type);
  }
});

test("a body of up to 64 KiB is read, and one byte more is refused", async () => {
  const cookie = `${SESSION_COOKIE}=${await sessionToken()}`;
  const sized = (bytes: number) => {
    const shell = '{"x":""}';
    return `{"x":"${"a".repeat(bytes - shell.length)}"}`;
  };
  const post = (body: string) => answer(request("/api/devices/reject", { cookie, type: "application/json", body }));
  assert.equal((await post(sized(64 * 1024))).status, 403);
  assert.deepEqual(await post(sized(64 * 1024 + 1)), { status: 413, body: { error: "request body too large" } });
});

test("the session cookie is found among other cookies, with spaces around it, and not in a cookie without a value", async () => {
  const token = await sessionToken();
  for (const cookie of [
    `${SESSION_COOKIE}=${token}`,
    `a=1; ${SESSION_COOKIE}=${token}; b=2`,
    `a=1;  ${SESSION_COOKIE} = ${token} `,
    `${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}x`,
    `=junk; ${SESSION_COOKIE}=${token}`,
  ]) {
    assert.equal(await status(request("/api/session", { cookie })), 200, cookie);
  }
  for (const cookie of [`${SESSION_COOKIE}`, `${SESSION_COOKIE}x=${token}`, `x${SESSION_COOKIE}=${token}`]) {
    assert.equal(await status(request("/api/session", { cookie })), 401, cookie);
  }
});

test("a sign-in flow cookie lasts as long as the flow, and signing out clears the session cookie and ends the session", async () => {
  const res = await request("/api/auth/login/options", { type: "application/json", body: "{}" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie") ?? "", new RegExp(`^${FLOW_COOKIE}=[^;]+; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${FLOW_TTL_MS / 1000}$`));

  const cookie = `${SESSION_COOKIE}=${await sessionToken()}`;
  const out = await request("/api/auth/logout", { cookie, type: "application/json", body: "{}" });
  assert.deepEqual([out.status, await out.json(), out.headers.get("set-cookie")], [200, { ok: true }, `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`]);
  assert.equal(await status(request("/api/session", { cookie })), 401);
});

test("a Twilio webhook takes only a form body", async () => {
  for (const type of ["application/json", "text/application/x-www-form-urlencoded", "application/x-www-form-urlencodedx"]) {
    assert.equal(await status(request("/twilio/sms", { type, body: "a=1" })), 415, type);
  }
  // A form gets past the type check to the signature check.
  for (const type of ["application/x-www-form-urlencoded", "application/x-www-form-urlencoded; charset=UTF-8"]) {
    assert.equal(await status(request("/twilio/sms", { type, body: "a=1" })), 403, type);
  }
});

test("the history pages only by a stored text's SID", async () => {
  const cookie = `${SESSION_COOKIE}=${await approvedSession()}`;
  assert.deepEqual(await answer(request("/api/messages?before=SM1", { cookie })), { status: 400, body: { error: "before must be a message SID" } });
  assert.deepEqual(await answer(request(`/api/messages?before=SM${"0".repeat(32)}`, { cookie })), {
    status: 400,
    body: { error: "before isn't a stored text" },
  });
  assert.equal(await status(request("/api/messages", { cookie })), 200);
});

test("a file of a text is asked for by its SID and a number of 1 to 4 digits", async () => {
  const cookie = `${SESSION_COOKIE}=${await approvedSession()}`;
  const sid = `SM${"1".repeat(32)}`;
  for (const n of ["", "x", "-1", "1.5", "12345", "1 "]) {
    assert.equal(await status(request(`/api/media?sid=${sid}&n=${encodeURIComponent(n)}`, { cookie })), 400, n);
  }
  for (const n of ["0", "12", "9999"]) {
    // The code tells the Android app this 404 from any other.
    assert.deepEqual(await answer(request(`/api/media?sid=${sid}&n=${n}`, { cookie })), {
      status: 404,
      body: { error: "This file isn't stored yet", code: "not_stored_yet" },
    });
  }
  assert.equal(await status(request(`/api/media?sid=SM1&n=0`, { cookie })), 400);
});

test("a text to send needs a number in E.164 form as text, and pictures of a sendable type that aren't empty", async () => {
  const cookie = `${SESSION_COOKIE}=${await approvedSession()}`;
  const send = (body: unknown) => answer(request("/api/messages/send", { cookie, type: "application/json", body: JSON.stringify(body) }));
  for (const to of [15551234567, ["+15551234567"], null, "15551234567"]) {
    assert.deepEqual((await send({ to, body: "hi" })).status, 400, JSON.stringify(to));
  }
  const picture = (contentType: unknown, data: string) => send({ to: "+15551234567", body: "", media: [{ contentType, data }] });
  assert.deepEqual(await picture("image/webp", "AAAA"), { status: 400, body: { error: "Only JPEG, PNG and GIF pictures can be sent" } });
  assert.deepEqual(await picture(7, "AAAA"), { status: 400, body: { error: "Only JPEG, PNG and GIF pictures can be sent" } });
  assert.deepEqual(await picture("image/png", ""), { status: 400, body: { error: "A file's data must be base64url" } });
  assert.deepEqual(await picture("image/png", "AA=="), { status: 400, body: { error: "A file's data must be base64url" } });
});

test("a file being sent is served by its link with its type and length, and HEAD sends no body", async () => {
  const data = randomBytes(300);
  const [token] = host.add([{ contentType: "image/png", data }]);
  const get = await request(`/twilio/media?t=${token}`);
  assert.deepEqual([get.status, get.headers.get("content-type"), get.headers.get("content-length")], [200, "image/png", "300"]);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), data);
  const head = await request(`/twilio/media?t=${token}`, { method: "HEAD" });
  assert.deepEqual([head.status, head.headers.get("content-length"), (await head.arrayBuffer()).byteLength], [200, "300", 0]);
  assert.equal(await status(request(`/twilio/media?t=${token}x`)), 404);
});

test("turning notifications on and off answers ok", async () => {
  const cookie = `${SESSION_COOKIE}=${await approvedSession()}`;
  const ecdh = webcrypto.subtle;
  const pair = await ecdh.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const p256dh = Buffer.from(await ecdh.exportKey("raw", pair.publicKey)).toString("base64url");
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh, auth: randomBytes(16).toString("base64url") } };
  assert.deepEqual(await answer(request("/api/push/subscribe", { cookie, type: "application/json", body: JSON.stringify(sub) })), { status: 200, body: { ok: true } });
  assert.deepEqual(await answer(request("/api/push/unsubscribe", { cookie, type: "application/json", body: "{}" })), { status: 200, body: { ok: true } });
});

test("with the database down, the health check answers 503 and other routes 500, without the error's detail", async () => {
  const down = new pg.Pool({ connectionString: "postgres://voip_app:x@127.0.0.1:1/voip", max: 1, connectionTimeoutMillis: 2000 });
  const app = await serveApp(down, NO_TWILIO);
  try {
    const health = await fetch(`${app.base}/healthz`);
    assert.deepEqual([health.status, await health.text()], [503, "database unavailable"]);
    const session = await fetch(`${app.base}/api/session`, { headers: { cookie: `${SESSION_COOKIE}=${newToken()}` } });
    assert.deepEqual([session.status, await session.json()], [500, { error: "server error" }]);
  } finally {
    app.server.close();
    await down.end();
  }
});
