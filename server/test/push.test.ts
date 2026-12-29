import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import * as fc from "fast-check";
import pg from "pg";
import {
  encryptPayload,
  isPushEndpoint,
  parseSubscription,
  SubscriptionError,
  pusher,
  vapidAuthorization,
  vapidKeyFromPem,
  type PushFetch,
  type VapidKey,
} from "../src/push.js";
import { env } from "./helpers/env.js";
import { NTFY, ORIGIN, serveApp } from "./helpers/server.js";
import { rejectsWith, signedInApi } from "./helpers/session.js";
import { NO_TWILIO } from "./helpers/twilio.js";

const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let server: Server;
let base: string;

beforeAll(async () => {
  ({ server, base } = await serveApp(pool, NO_TWILIO));
});

afterAll(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.devices, app.push_subscriptions cascade");
});

afterEach(() => {
  vi.restoreAllMocks();
});

const u = (s: string) => Buffer.from(s, "base64url");

/** A browser's side of a subscription: its key pair and auth secret. */
function browser() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { ecdh, p256dh: ecdh.getPublicKey(), auth: randomBytes(16) };
}

/** Opens an aes128gcm push message the way a browser does (RFC 8291, RFC 8188). */
function decrypt(body: Buffer, ecdh: ReturnType<typeof createECDH>, auth: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const idLen = body.readUInt8(20);
  const senderPublic = body.subarray(21, 21 + idLen);
  const ciphertext = body.subarray(21 + idLen);
  const shared = ecdh.computeSecret(senderPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), senderPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  assert.equal(padded.at(-1), 2, "the only record must be the last one");
  return padded.subarray(0, -1);
}

function newVapidKey(): VapidKey {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return vapidKeyFromPem(privateKey.export({ type: "sec1", format: "pem" }).toString());
}

const FCM = "https://fcm.googleapis.com/fcm/send/abc123";

test("encryption matches the example in RFC 8291 appendix A", () => {
  const body = encryptPayload(Buffer.from("When I grow up, I want to be a watermelon"), u("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"), u("BTBZMqHH6r4Tts7J_aSIgg"), {
    senderPrivateKey: u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    salt: u("DGv6ra1nlYgDCS1FRnbzlw"),
  });
  assert.equal(
    body.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

test("any payload a browser decrypts is exactly what was encrypted, with fresh keys each time", async () => {
  await fc.assert(
    fc.property(fc.uint8Array({ maxLength: 3000 }), (bytes) => {
      const b = browser();
      const plaintext = Buffer.from(bytes);
      const first = encryptPayload(plaintext, b.p256dh, b.auth);
      assert.deepEqual(decrypt(first, b.ecdh, b.auth), plaintext);
      assert.notDeepEqual(encryptPayload(plaintext, b.p256dh, b.auth).subarray(0, 86), first.subarray(0, 86));
    }),
    { numRuns: 50 },
  );
});

const PUSH_HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", "wns2-par02p.notify.windows.com"];
// Paths of any length up to past the 2048-character limit on an endpoint.
const path = fc.oneof(fc.webPath(), fc.string({ minLength: 1990, maxLength: 2060, unit: fc.constantFrom("a", "/", "-", "_") }).map((p) => `/${p}`));

test("any https address on a known push host is a push endpoint, up to the length limit", async () => {
  await fc.assert(
    fc.property(fc.constantFrom(...PUSH_HOSTS), path, (host, p) => {
      const value = `https://${host}${p}`;
      assert.equal(isPushEndpoint(value, NTFY.origin), value.length <= 2048);
    }),
  );
});

/** A host that isn't a push host, and that no push host becomes by having it appended. */
const notPushHost = (d: string) => !PUSH_HOSTS.includes(d) && d !== "notify.windows.com" && !d.endsWith(".notify.windows.com");

test("the other hosts the next property draws exclude every Windows push host, the bare domain included", () => {
  for (const d of ["notify.windows.com", "wns2-par02p.notify.windows.com", "fcm.googleapis.com"]) assert.equal(notPushHost(d), false, d);
  assert.equal(notPushHost("example.com"), true);
});

test("an address on any other host, scheme, port or with credentials is never a push endpoint", async () => {
  const other = fc.domain().filter(notPushHost);
  // A lone ":" is an empty name and password, which a URL drops: the same address as without it.
  const credentials = fc.webSegment({ size: "small" }).filter((x) => x !== "" && x !== ":");
  await fc.assert(
    fc.property(
      fc.oneof(
        fc.tuple(other, path).map(([h, p]) => `https://${h}${p}`),
        fc.tuple(fc.constantFrom(...PUSH_HOSTS), path).map(([h, p]) => `http://${h}${p}`),
        fc.tuple(fc.constantFrom(...PUSH_HOSTS), fc.integer({ min: 1, max: 65535 }).filter((n) => n !== 443), path).map(([h, n, p]) => `https://${h}:${n}${p}`),
        fc.tuple(fc.constantFrom(...PUSH_HOSTS), credentials, path).map(([h, c, p]) => `https://${c}@${h}${p}`),
        fc.tuple(fc.constantFrom(...PUSH_HOSTS), other).map(([h, o]) => `https://${h}.${o}/`),
      ),
      (value) => assert.equal(isPushEndpoint(value, NTFY.origin), false),
    ),
    { examples: [["https://a:@fcm.googleapis.com/x"], ["https://:a@fcm.googleapis.com/x"]] },
  );
});

test("a subscription is accepted only with a 65-byte P-256 key and a 16-byte base64url secret, and keeps them exactly", async () => {
  const b = browser();
  // 65 bytes in the uncompressed-point form, but not on the curve.
  const offCurve = Buffer.concat([Buffer.of(4), Buffer.alloc(64, 1)]);
  const key = fc.oneof(
    fc.constant({ text: b.p256dh.toString("base64url"), valid: true }),
    fc.constant({ text: offCurve.toString("base64url"), valid: false }),
    // Random bytes are a point on the curve about once in 2^256 tries.
    fc.uint8Array({ maxLength: 80 }).map((x) => ({ text: Buffer.from(x).toString("base64url"), valid: false })),
  );
  const secret = fc.oneof(
    fc.uint8Array({ minLength: 16, maxLength: 16 }).map((x) => ({ text: Buffer.from(x).toString("base64url"), valid: true })),
    fc.uint8Array({ maxLength: 40 }).filter((x) => x.length !== 16).map((x) => ({ text: Buffer.from(x).toString("base64url"), valid: false })),
    fc.uint8Array({ minLength: 16, maxLength: 16 }).map((x) => ({ text: Buffer.from(x).toString("base64"), valid: false })).filter((x) => /[+/=]/.test(x.text)),
  );
  await fc.assert(
    fc.property(key, secret, (k, a) => {
      const input = { endpoint: FCM, keys: { p256dh: k.text, auth: a.text } };
      if (k.valid && a.valid) {
        const sub = parseSubscription(input, NTFY.origin);
        assert.deepEqual([sub.endpoint, sub.p256dh, sub.auth], [FCM, Buffer.from(k.text, "base64url"), Buffer.from(a.text, "base64url")]);
      } else {
        assert.throws(() => parseSubscription(input, NTFY.origin), SubscriptionError);
      }
    }),
  );
});

test("the VAPID header is a JWT for the push service's origin, signed with the key it names", () => {
  const key = newVapidKey();
  const now = new Date("2026-12-17T12:00:00Z");
  const header = vapidAuthorization(key, FCM, ORIGIN, now);
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(match);
  const [, h, c, sig, k] = match as unknown as [string, string, string, string, string];
  assert.deepEqual(u(k), key.publicKey);
  assert.deepEqual(JSON.parse(u(h).toString()), { typ: "JWT", alg: "ES256" });
  assert.deepEqual(JSON.parse(u(c).toString()), { aud: "https://fcm.googleapis.com", exp: now.getTime() / 1000 + 12 * 3600, sub: ORIGIN });
  const publicKey = createPublicKey({
    key: { kty: "EC", crv: "P-256", x: u(k).subarray(1, 33).toString("base64url"), y: u(k).subarray(33).toString("base64url") },
    format: "jwk",
  });
  assert.ok(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, u(sig)));
});

test("only a P-256 private key is accepted as the VAPID key", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  assert.throws(() => vapidKeyFromPem(privateKey.export({ type: "sec1", format: "pem" }).toString()), /P-256/);
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  assert.throws(() => vapidKeyFromPem(rsa.export({ type: "pkcs8", format: "pem" }).toString()), /P-256/);
});

test("pushes go only to https addresses of the known push services", () => {
  for (const ok of [
    FCM,
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://web.push.apple.com/QGsj",
    "https://wns2-par02p.notify.windows.com/w/?token=AQ",
  ]) {
    assert.ok(isPushEndpoint(ok, NTFY.origin), ok);
  }
  for (const bad of [
    "http://fcm.googleapis.com/fcm/send/x",
    "https://fcm.googleapis.com:8443/fcm/send/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://fcm.googleapis.com.evil.example/x",
    "https://evilnotify.windows.com/x",
    "https://127.0.0.1/x",
    "https://postgres/x",
    "not a url",
    `${FCM}/${"a".repeat(2048)}`,
  ]) {
    assert.ok(!isPushEndpoint(bad, NTFY.origin), bad);
  }
});

const topic = fc.string({ minLength: 12, maxLength: 12, unit: fc.constantFrom(..."abcXYZ0189") }).map((id) => `up${id}`);
/** A UnifiedPush address as the ntfy app makes it. */
const PHONE = `${NTFY.origin}/upAbCdEf012345?up=1`;

test("on this server's ntfy, only a UnifiedPush address is a push endpoint", async () => {
  await fc.assert(
    fc.property(topic, fc.string({ minLength: 1, maxLength: 5 }), fc.domain().filter((d) => d !== "ntfy.example.com" && notPushHost(d)), (t, extra, host) => {
      const good = `${NTFY.origin}/${t}?up=1`;
      assert.equal(isPushEndpoint(good, NTFY.origin), true);
      for (const bad of [
        good + extra,
        `${NTFY.origin}/${t}`,
        `${NTFY.origin}/${t}${"a"}?up=1`,
        `${NTFY.origin}/${t.slice(0, -1)}?up=1`,
        `${NTFY.origin}/x/${t}?up=1`,
        `${NTFY.origin}/unlock?up=1`,
        `${NTFY.origin}/xx${t.slice(2)}?up=1`,
        `${NTFY.origin}:8443/${t}?up=1`,
        `https://a:b@ntfy.example.com/${t}?up=1`,
        `http://ntfy.example.com/${t}?up=1`,
        `https://${host}/${t}?up=1`,
      ]) {
        assert.equal(isPushEndpoint(bad, NTFY.origin), false, bad);
      }
    }),
  );
});

/** A signed-in session whose device is approved, or pending. */
async function deviceSession(approved = true, at = base) {
  const api = await signedInApi(admin, at);
  const id = randomBytes(16).toString("base64url").slice(0, 22);
  await admin.query(
    approved
      ? "insert into app.devices (id, public_key, label, wrapped_account_key, approved_via, approved_at) values ($1, $2, 'd', '\\x00', 'setup', now())"
      : "insert into app.devices (id, public_key, label) values ($1, $2, 'd')",
    [id, randomBytes(65)],
  );
  await admin.query("update app.sessions set device_id = $1 where device_id is null", [id]);
  return { api, id };
}

const subscriptionJson = (endpoint = FCM, b = browser()) => ({
  endpoint,
  expirationTime: null,
  keys: { p256dh: b.p256dh.toString("base64url"), auth: b.auth.toString("base64url") },
});

const stored = async () =>
  (await admin.query<{ endpoint: string; device_id: string }>("select endpoint, device_id from app.push_subscriptions order by endpoint")).rows;

test("an approved device subscribes, replaces its subscription, and unsubscribes", async () => {
  const a = await deviceSession();
  const b = await deviceSession();
  await a.api.post("/api/push/subscribe", subscriptionJson(`${FCM}/a1`));
  await b.api.post("/api/push/subscribe", subscriptionJson(`${FCM}/b1`));
  await a.api.post("/api/push/subscribe", subscriptionJson(`${FCM}/a2`));
  assert.deepEqual(await stored(), [
    { endpoint: `${FCM}/a2`, device_id: a.id },
    { endpoint: `${FCM}/b1`, device_id: b.id },
  ]);
  await a.api.post("/api/push/unsubscribe");
  assert.deepEqual(await stored(), [{ endpoint: `${FCM}/b1`, device_id: b.id }]);
  // Removing a device removes its subscription.
  await admin.query("delete from app.devices where id = $1", [b.id]);
  assert.deepEqual(await stored(), []);
});

test("the phone subscribes with its address on this server's ntfy; one on another ntfy is refused by name", async () => {
  const { api, id } = await deviceSession();
  await api.post("/api/push/subscribe", subscriptionJson(PHONE));
  assert.deepEqual(await stored(), [{ endpoint: PHONE, device_id: id }]);
  await assert.rejects(api.post("/api/push/subscribe", subscriptionJson(PHONE.replace("ntfy.example.com", "ntfy.sh"))), /https:\/\/ntfy\.example\.com/);
  assert.deepEqual(await stored(), [{ endpoint: PHONE, device_id: id }]);
});

test("the phone is told at once when this server can't push to it through ntfy, and what it had stays", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let answer: number | Error = 200;
  const asked: unknown[] = [];
  const push = pusher(pool, newVapidKey(), ORIGIN, NTFY, async (url, { method, headers, redirect }) => {
    asked.push({ url, method, headers, redirect });
    if (answer instanceof Error) throw answer;
    return new Response(null, { status: answer });
  });
  const real = await serveApp(pool, NO_TWILIO, undefined, { push });
  try {
    const { api, id } = await deviceSession(true, real.base);
    const before = [{ endpoint: PHONE, device_id: id }];
    await api.post("/api/push/subscribe", subscriptionJson(PHONE));
    assert.deepEqual(await stored(), before);
    const login = `Basic ${Buffer.from(`server:${NTFY.password}`).toString("base64")}`;
    assert.deepEqual(asked, [{ url: `${NTFY.origin}/v1/account`, method: "GET", headers: { authorization: login }, redirect: "error" }]);
    const newer = subscriptionJson(PHONE.replace("AbC", "XyZ"));
    for (const [failure, message] of [
      [401, "ntfy refused this server's password. The file ntfy-server-password and NTFY_SERVER_HASH must be for the same one."],
      [503, "ntfy answered this server with an error (503)."],
      [new Error("connection reset"), "This server can't reach ntfy: connection reset"],
    ] as const) {
      answer = failure;
      errors.mockClear();
      await assert.rejects(api.post("/api/push/subscribe", newer), { status: 502, message });
      assert.deepEqual(JSON.parse(errors.mock.calls[0]?.[0]), { event: "ntfy_unusable", message });
      assert.deepEqual(await stored(), before);
    }
    // A browser's push service has nothing to do with ntfy, and never sees its password.
    asked.length = 0;
    await api.post("/api/push/subscribe", subscriptionJson(`${FCM}/browser`));
    assert.deepEqual(asked, []);
    assert.deepEqual(await stored(), [{ endpoint: `${FCM}/browser`, device_id: id }]);
  } finally {
    real.server.close();
  }
});

test("the database itself refuses a push address that isn't https", async () => {
  await assert.rejects(subscribeDirect(PHONE.replace("https:", "http:")), /push_subscriptions_endpoint_check/);
  assert.deepEqual(await stored(), []);
});

test("subscribes racing from one device leave exactly one subscription and never fail", async () => {
  const { api, id } = await deviceSession();
  await Promise.all(Array.from({ length: 8 }, (_, i) => api.post("/api/push/subscribe", subscriptionJson(`${FCM}/race${i}`))));
  const rows = await stored();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.device_id, id);
});

test("a pending device or a session with no device can't subscribe or read the key, and nothing is stored", async () => {
  const pending = await deviceSession(false);
  await rejectsWith(pending.api.post("/api/push/subscribe", subscriptionJson()), 403);
  await rejectsWith(pending.api.get("/api/push/key"), 403);
  const noDevice = await signedInApi(admin, base);
  await rejectsWith(noDevice.post("/api/push/subscribe", subscriptionJson()), 403);
  await rejectsWith(noDevice.post("/api/push/unsubscribe"), 403);
  assert.deepEqual(await stored(), []);
  const res = await fetch(`${base}/api/push/subscribe`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(subscriptionJson()),
  });
  assert.equal(res.status, 401);
});

test("a subscription to another host, or with bad keys, is refused", async () => {
  const { api } = await deviceSession();
  const good = subscriptionJson();
  for (const bad of [
    subscriptionJson("https://attacker.example/push"),
    { ...good, keys: { ...good.keys, p256dh: randomBytes(65).toString("base64url") } },
    { ...good, keys: { ...good.keys, auth: randomBytes(15).toString("base64url") } },
    { ...good, keys: undefined },
    { endpoint: 42 },
  ]) {
    await rejectsWith(api.post("/api/push/subscribe", bad), 400);
  }
  assert.deepEqual(await stored(), []);
});

test("the service worker is served without a session; the key needs an approved device", async () => {
  const sw = await fetch(`${base}/sw.js`);
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get("content-type") ?? "", /^text\/javascript/);
  const { api } = await deviceSession();
  assert.equal(typeof (await api.get("/api/push/key")).publicKey, "string");
});

interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

function fakePushService(answer: (url: string) => number | Error) {
  const sent: Sent[] = [];
  const fetchFn: PushFetch = async (url, init) => {
    sent.push({ url, headers: init.headers, body: Buffer.from(init.body!) });
    const a = answer(url);
    if (a instanceof Error) throw a;
    return new Response(null, { status: a });
  };
  return { fetchFn, sent };
}

async function subscribeDirect(endpoint: string) {
  const id = randomBytes(16).toString("base64url").slice(0, 22);
  await admin.query(
    "insert into app.devices (id, public_key, label, wrapped_account_key, approved_via, approved_at) values ($1, $2, 'd', '\\x00', 'setup', now())",
    [id, randomBytes(65)],
  );
  const b = browser();
  await admin.query("insert into app.push_subscriptions (endpoint, p256dh, auth, device_id) values ($1, $2, $3, $4)", [endpoint, b.p256dh, b.auth, id]);
  return b;
}

test("a push reaches every browser and holds only its kind, never a sender, number or body", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const key = newVapidKey();
  const browsers = new Map([
    [`${FCM}/one`, await subscribeDirect(`${FCM}/one`)],
    ["https://updates.push.services.mozilla.com/wpush/v2/two", await subscribeDirect("https://updates.push.services.mozilla.com/wpush/v2/two")],
  ]);
  const service = fakePushService(() => 201);
  const push = pusher(pool, key, ORIGIN, NTFY, service.fetchFn);
  await push.notify("text");
  await push.notify("call", "call-1");
  assert.equal(service.sent.length, 4);
  for (const s of service.sent) {
    const b = browsers.get(s.url);
    assert.ok(b);
    const payload = JSON.parse(decrypt(s.body, b.ecdh, b.auth).toString());
    assert.deepEqual(Object.keys(payload), ["kind"]);
    assert.equal(s.headers["content-encoding"], "aes128gcm");
    assert.equal(s.headers.topic, payload.kind);
    assert.deepEqual(
      [s.headers.ttl, s.headers.urgency],
      payload.kind === "call" ? ["30", "high"] : ["86400", "normal"],
    );
    assert.match(s.headers.authorization ?? "", /^vapid t=/);
  }
  assert.deepEqual(service.sent.map((s) => JSON.parse(decrypt(s.body, browsers.get(s.url)!.ecdh, browsers.get(s.url)!.auth).toString()).kind), ["text", "text", "call", "call"]);
});

test("a subscription the push service says is gone is deleted; other failures keep it and never throw", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await subscribeDirect(`${FCM}/gone404`);
  await subscribeDirect(`${FCM}/gone410`);
  await subscribeDirect(`${FCM}/busy`);
  await subscribeDirect(`${FCM}/down`);
  const service = fakePushService((url) =>
    url.endsWith("404") ? 404 : url.endsWith("410") ? 410 : url.endsWith("busy") ? 503 : new Error("connection reset"),
  );
  await pusher(pool, newVapidKey(), ORIGIN, NTFY, service.fetchFn).notify("text");
  assert.deepEqual((await stored()).map((r) => r.endpoint), [`${FCM}/busy`, `${FCM}/down`]);
  assert.equal(errors.mock.calls.length, 2);
});

test("the phone's push goes to ntfy signed in as its server user, and ntfy keeps a text but not a call", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const phone = await subscribeDirect(PHONE);
  await subscribeDirect(`${FCM}/one`);
  const service = fakePushService(() => 200);
  const push = pusher(pool, newVapidKey(), ORIGIN, NTFY, service.fetchFn);
  await push.notify("text");
  await push.notify("call", "call-1");
  // Only a phone rings by push, so only a phone hears that a call is over.
  await push.notify("call-over", "call-1");
  assert.deepEqual([service.sent.at(-1)?.url, service.sent.at(-1)?.headers.ttl, service.sent.at(-1)?.headers.urgency], [PHONE, "30", "high"]);
  const toPhone = service.sent.filter((s) => s.url === PHONE);
  assert.deepEqual(
    toPhone.map((s) => [JSON.parse(decrypt(s.body, phone.ecdh, phone.auth).toString()), s.headers.cache]),
    [[{ kind: "text" }, undefined], [{ kind: "call", call: "call-1" }, "no"], [{ kind: "call-over", call: "call-1" }, "no"]],
  );
  for (const s of toPhone) assert.equal(s.headers.authorization, `Basic ${Buffer.from(`server:${NTFY.password}`).toString("base64")}`);
  // Only ntfy ever sees its password.
  const others = service.sent.filter((s) => s.url !== PHONE);
  assert.equal(others.length, 2);
  for (const s of others) {
    assert.match(s.headers.authorization ?? "", /^vapid t=/);
    assert.equal(s.headers.cache, undefined);
  }
});

test("the phone stays subscribed when ntfy's address answers 404, as the proxy does while ntfy restarts, and goes on 410", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await subscribeDirect(PHONE);
  let status = 404;
  const push = pusher(pool, newVapidKey(), ORIGIN, NTFY, fakePushService(() => status).fetchFn);
  await push.notify("text");
  assert.equal((await stored()).length, 1);
  assert.deepEqual(errors.mock.calls.map(([line]) => JSON.parse(line)), [{ event: "push_refused", kind: "text", status: 404 }]);
  status = 410;
  await push.notify("text");
  assert.deepEqual(await stored(), []);
});
