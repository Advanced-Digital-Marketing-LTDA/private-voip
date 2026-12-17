import assert from "node:assert/strict";
import { randomBytes, webcrypto } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { runInNewContext } from "node:vm";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";
import { createApp, SESSION_COOKIE } from "../src/app.js";
import { hashToken, newToken } from "../src/auth.js";
import { KEYS_SCRIPT } from "../src/keysClient.js";
import { MESSAGES_SCRIPT } from "../src/messagesClient.js";
import { migrate } from "../src/migrate.js";
import { PAGE_LIMIT, storeInbound } from "../src/texts.js";
import type { Fetch } from "../src/twilio.js";
import { env } from "./helpers/env.js";
import { TWILIO } from "./helpers/twilio.js";

const ORIGIN = "https://phone.example.com";
const SEND_URL = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json`;
const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let server: Server;
let base: string;

/** The two page scripts, run in one fresh context like a browser tab. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const context: Record<string, any> = { crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob };
runInNewContext(KEYS_SCRIPT, context);
runInNewContext(MESSAGES_SCRIPT, context);
const K = context.PrivateVoipKeys;
const M = context.PrivateVoipMessages;

/** Values made in the page's context, as plain values of this one, so deepEqual compares content. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const sid = (n: number) => `SM${n.toString(16).padStart(32, "0")}`;

interface TwilioCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly form: URLSearchParams;
}
let twilioCalls: TwilioCall[] = [];
let twilioAnswer: () => Response;
const fakeTwilio: Fetch = async (url, init) => {
  twilioCalls.push({ url, method: init.method, headers: init.headers, form: new URLSearchParams(init.body ?? "") });
  return twilioAnswer();
};
const accepted = (n: number) => () => new Response(JSON.stringify({ sid: sid(n), status: "queued" }), { status: 201 });

before(async () => {
  await migrate(env("TEST_OWNER_URL"));
  const app = createApp(pool, { appOrigin: ORIGIN, rpID: "phone.example.com" }, TWILIO, fakeTwilio);
  server = createServer((req, res) => app.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.account_key, app.devices, app.messages cascade");
  twilioCalls = [];
  twilioAnswer = accepted(0xabc);
});

class HttpFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function signedIn() {
  const token = newToken();
  const passkey = randomBytes(16).toString("base64url");
  await admin.query("insert into app.passkeys (id, public_key, label) values ($1, '\\x00', 'test')", [passkey]);
  await admin.query("insert into app.sessions (token_hash, passkey_id, expires_at) values ($1, $2, now() + interval '1 hour')", [
    hashToken(token),
    passkey,
  ]);
  async function call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { cookie: `${SESSION_COOKIE}=${token}` };
    if (method === "POST") Object.assign(headers, { origin: ORIGIN, "content-type": "application/json" });
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new HttpFailure(res.status, String(data.error));
    return data;
  }
  return { get: (path: string) => call("GET", path), post: (path: string, body: unknown = {}) => call("POST", path, body) };
}

function memoryStore() {
  let saved: unknown;
  return { get: async () => saved, put: async (d: unknown) => void (saved = d) };
}

async function newDevice(label: string) {
  const api = await signedIn();
  const store = memoryStore();
  const load = () => K.loadDevice(api, store, label);
  return { api, load, ...(await load()) };
}

/** Phone A sets up encryption and approves Laptop B: two clients that can read history. */
async function twoApprovedDevices() {
  const a = await newDevice("Phone A");
  const started = await K.startSetup(a.device);
  await K.finishSetup(a.api, started, started.recoveryText, "Phone A");
  const aState = (await a.load()).state;
  const b = await newDevice("Laptop B");
  await K.approve(a.api, a.device, aState, { id: b.state.device.id, publicKey: b.state.device.publicKey });
  const bState = (await b.load()).state;
  return {
    a: { ...a, state: aState, key: await K.accountKey(a.device, aState) },
    b: { ...b, state: bState, key: await K.accountKey(b.device, bState) },
  };
}

type Client = Awaited<ReturnType<typeof twoApprovedDevices>>["a"];
const history = (c: Client) => M.loadHistory(c.api, K, c.key, c.state);

const rejectsWith = (p: Promise<unknown>, status: number) =>
  assert.rejects(p, (err: unknown) => err instanceof HttpFailure && err.status === status);

const inbound = (n: number, from: string, body: string, at: string) =>
  storeInbound(pool, { sid: sid(n), from, to: TWILIO.phoneNumber, body, numMedia: 0 }, new Date(at), "webhook");

test("a text sent from one device goes out through Twilio, is stored only sealed, and shows on both devices", async () => {
  const { a, b } = await twoApprovedDevices();
  const them = "+15551234567";
  await inbound(1, them, "are you coming tonight?", "2026-12-17T10:00:00Z");
  await inbound(2, "+447700900123", "parcel at the door", "2026-12-17T09:00:00Z");

  twilioAnswer = accepted(0x99);
  const body = "yes, there at 8 ✅";
  const sent = await M.send(a.api, "+1 (555) 123-4567", body);
  assert.equal(sent.sid, sid(0x99));

  // Twilio got exactly one create request from this app's number, with the restricted key.
  assert.equal(twilioCalls.length, 1);
  const call = twilioCalls[0]!;
  assert.equal(call.url, SEND_URL);
  assert.equal(call.method, "POST");
  assert.equal(call.headers.authorization, `Basic ${Buffer.from(`${TWILIO.apiKeySid}:${TWILIO.apiKeySecret}`).toString("base64")}`);
  assert.deepEqual([...call.form].sort(), [["Body", body], ["From", TWILIO.phoneNumber], ["To", them]]);

  // The database row holds neither the body nor the number.
  const row = (await admin.query("select direction, received_via, sealed from app.messages where twilio_sid = $1", [sid(0x99)])).rows[0];
  assert.equal(row.direction, "outbound");
  assert.equal(row.received_via, "sent");
  assert.equal(row.sealed.includes(Buffer.from(body)), false);
  assert.equal(row.sealed.includes(Buffer.from(them)), false);

  for (const client of [a, b]) {
    const texts = await history(client);
    assert.deepEqual(plain(texts.map((t: { sid: string }) => t.sid)), [sid(0x99), sid(1), sid(2)]);
    const convos = M.conversations(texts);
    assert.deepEqual(plain(convos.map((c: { number: string }) => c.number)), [them, "+447700900123"]);
    assert.deepEqual(
      plain(convos[0].texts.map((t: { direction: string; body: string; from: string; to: string }) => [t.direction, t.from, t.to, t.body])),
      [
        ["inbound", them, TWILIO.phoneNumber, "are you coming tonight?"],
        ["outbound", TWILIO.phoneNumber, them, body],
      ],
    );
  }
});

test("only an approved device reads history or sends; nothing reaches Twilio otherwise", async () => {
  const { a } = await twoApprovedDevices();
  await inbound(1, "+15551234567", "hi", "2026-12-17T10:00:00Z");
  const pending = await newDevice("Stranger C");
  assert.equal(pending.state.device.status, "pending");
  const noDevice = await signedIn();
  for (const api of [pending.api, noDevice]) {
    await rejectsWith(api.get("/api/messages"), 403);
    await rejectsWith(api.post("/api/messages/send", { to: "+15551234567", body: "hello" }), 403);
  }
  // A pending device holds no account key, so it couldn't open the texts anyway.
  await assert.rejects(K.accountKey(pending.device, pending.state));
  assert.equal(twilioCalls.length, 0);
  assert.equal((await history(a)).length, 1);
});

test("a send with a bad number or body is refused before Twilio; 1600 characters is the most", async () => {
  const { a } = await twoApprovedDevices();
  const bad: [unknown, unknown][] = [
    ["15551234567", "hi"],
    ["+0551234567", "hi"],
    ["+1555", "hi"],
    ["+1555123456789012", "hi"],
    ["+1 555 123 4567", "hi"],
    [TWILIO.phoneNumber, "hi"],
    [15551234567, "hi"],
    ["+15551234567", ""],
    ["+15551234567", "   \n"],
    ["+15551234567", "x".repeat(1601)],
    ["+15551234567", "😀".repeat(1601)],
    ["+15551234567", 42],
  ];
  for (const [to, body] of bad) {
    await rejectsWith(a.api.post("/api/messages/send", { to, body }), 400);
  }
  assert.equal(twilioCalls.length, 0);

  await a.api.post("/api/messages/send", { to: "+15551234567", body: "😀".repeat(1600) });
  assert.equal(twilioCalls.length, 1);

  for (const typed of ["555-123-4567", "+1 555 abc 4567", ""]) assert.throws(() => M.normalizeNumber(typed));
  for (const typed of ["+1 (555) 123-4567", "+1.555.123.4567", " +15551234567 "]) assert.equal(M.normalizeNumber(typed), "+15551234567");
});

test("a text Twilio refuses gives its reason and stores nothing", async () => {
  const { a } = await twoApprovedDevices();
  const refusals: [() => Response, RegExp][] = [
    [() => new Response(JSON.stringify({ code: 21211, message: "Invalid 'To' Phone Number", status: 400 }), { status: 400 }), /Invalid 'To' Phone Number \(code 21211\)/],
    [() => new Response(JSON.stringify({ code: 20003, message: "Authenticate", status: 401 }), { status: 401 }), /Authenticate \(code 20003\)/],
    [() => new Response("<html>bad gateway</html>", { status: 502 }), /Twilio answered 502/],
    [() => new Response(JSON.stringify({ status: "queued" }), { status: 201 }), /no message SID/],
  ];
  for (const [answer, reason] of refusals) {
    twilioAnswer = answer;
    await assert.rejects(a.api.post("/api/messages/send", { to: "+15551234567", body: "hi" }), (err: unknown) => {
      return err instanceof HttpFailure && err.status === 502 && reason.test(err.message);
    });
  }
  assert.equal(twilioCalls.length, refusals.length);
  assert.equal((await admin.query("select 1 from app.messages")).rowCount, 0);
});

test("history pages through every text once, newest first, even when texts share a time", async () => {
  const { a } = await twoApprovedDevices();
  const total = PAGE_LIMIT * 2 + 37;
  const expected: { sid: string; at: number }[] = [];
  for (let n = 1; n <= total; n++) {
    // Groups of three share a timestamp, so paging must also order by SID.
    const at = Date.parse("2026-12-01T00:00:00Z") + Math.floor(n / 3) * 1000 + 0.25;
    await inbound(n, "+15551234567", `text ${n}`, new Date(at).toISOString());
    expected.push({ sid: sid(n), at: Math.floor(n / 3) });
  }
  expected.sort((x, y) => y.at - x.at || (x.sid < y.sid ? 1 : -1));
  const texts = await history(a);
  assert.deepEqual(plain(texts.map((t: { sid: string }) => t.sid)), expected.map((e) => e.sid));
  const convo = M.conversations(texts)[0];
  assert.equal(convo.texts.length, total);
  assert.equal(convo.texts.at(-1).body, `text ${total}`);

  await rejectsWith(a.api.get(`/api/messages?before=${sid(total + 1)}`), 400);
  await rejectsWith(a.api.get("/api/messages?before=not-a-sid"), 400);
});

test("the database refuses an outbound text that wasn't sent, and a sent one that isn't outbound", async () => {
  const box = Buffer.alloc(100, 1);
  await assert.rejects(
    admin.query("insert into app.messages (twilio_sid, direction, sealed, arrived_at, received_via) values ($1, 'outbound', $2, now(), 'webhook')", [sid(1), box]),
  );
  await assert.rejects(
    admin.query("insert into app.messages (twilio_sid, direction, sealed, arrived_at, received_via) values ($1, 'inbound', $2, now(), 'sent')", [sid(2), box]),
  );
});
