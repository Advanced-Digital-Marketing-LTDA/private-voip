import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import type { Server } from "node:http";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import pg from "pg";
import { KEYS_SCRIPT } from "../src/keysClient.js";
import { MESSAGES_SCRIPT } from "../src/messagesClient.js";
import { LINK_TTL_MS, mediaHost } from "../src/mediaHost.js";
import { MAX_FILES_BYTES, PAGE_LIMIT, storeInbound, syncMedia } from "../src/texts.js";
import type { Fetch } from "../src/twilio.js";
import { env } from "./helpers/env.js";
import { ORIGIN, serveApp } from "./helpers/server.js";
import { HttpFailure, memoryStore, rejectsWith, signedInApi } from "./helpers/session.js";
import { NO_TWILIO, TWILIO, twilioMedia } from "./helpers/twilio.js";

const SEND_URL = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json`;
const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let server: Server;
let base: string;
let host: ReturnType<typeof mediaHost>;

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
/** Twilio's media and status endpoints, for the media sync; sending goes to twilioAnswer. */
let twilioRest: Fetch = NO_TWILIO;
const fakeTwilio: Fetch = async (url, init) => {
  if (url !== SEND_URL) return twilioRest(url, init);
  twilioCalls.push({ url, method: init.method, headers: init.headers, form: new URLSearchParams(init.body ?? "") });
  return twilioAnswer();
};
const accepted = (n: number) => () => new Response(JSON.stringify({ sid: sid(n), status: "queued" }), { status: 201 });

beforeAll(async () => {
  ({ server, base, host } = await serveApp(pool, fakeTwilio));
});

afterAll(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.account_key, app.devices, app.messages cascade");
  twilioCalls = [];
  twilioAnswer = accepted(0xabc);
  twilioRest = NO_TWILIO;
});


const signedIn = () => signedInApi(admin, base);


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


const inbound = (n: number, from: string, body: string, at: string) =>
  storeInbound(pool, { sid: sid(n), from, to: TWILIO.phoneNumber, body, numMedia: 0 }, new Date(at), "webhook");
/** A time this many hours before now, so a text sent now is always the newest. */
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

test("a text sent from one device goes out through Twilio, is stored only sealed, and shows on both devices", async () => {
  const { a, b } = await twoApprovedDevices();
  const them = "+15551234567";
  await inbound(1, them, "are you coming tonight?", hoursAgo(1));
  await inbound(2, "+447700900123", "parcel at the door", hoursAgo(2));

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
  await inbound(1, "+15551234567", "hi", hoursAgo(1));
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

test("a text Twilio refuses gives its reason, says whether that's certain, and stores nothing", async () => {
  const { a } = await twoApprovedDevices();
  const refusals: [() => Response, RegExp, string?][] = [
    [() => new Response(JSON.stringify({ code: 21211, message: "Invalid 'To' Phone Number", status: 400 }), { status: 400 }), /Invalid 'To' Phone Number \(code 21211\)/, "not_sent"],
    [() => new Response(JSON.stringify({ code: 20003, message: "Authenticate", status: 401 }), { status: 401 }), /Authenticate \(code 20003\)/, "not_sent"],
    [() => new Response("", { status: 499 }), /Twilio answered 499/, "not_sent"],
    // Twilio may have taken these.
    [() => new Response("", { status: 500 }), /Twilio answered 500/],
    [() => new Response("<html>bad gateway</html>", { status: 502 }), /Twilio answered 502/],
    [() => new Response(JSON.stringify({ status: "queued" }), { status: 201 }), /no message SID/],
  ];
  for (const [answer, reason, code] of refusals) {
    twilioAnswer = answer;
    await assert.rejects(a.api.post("/api/messages/send", { to: "+15551234567", body: "hi" }), (err: unknown) => {
      return err instanceof HttpFailure && err.status === 502 && reason.test(err.message) && err.code === code;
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

// ---- picture messages ----

/** Made-up picture bytes; only their content type and size matter to the app. */
const picture = (contentType: string, size: number, fill: number) => ({ contentType, data: new Uint8Array(size).fill(fill) });
const mediaSid = (n: number) => `ME${n.toString(16).padStart(32, "0")}`;
/** The link Twilio was given, reached on the test server. */
const local = (link: string) => {
  assert.ok(link.startsWith(`${ORIGIN}/twilio/media?t=`), link);
  return base + link.slice(ORIGIN.length);
};

test("pictures sent from one device go out through short-lived links, are stored only sealed, and open on the other device", async () => {
  const { a, b } = await twoApprovedDevices();
  twilioAnswer = accepted(0x77);
  const files = [picture("image/png", 2000, 7), picture("image/gif", 300, 9)];
  const sent = await M.send(a.api, "+15551234567", "", files);
  assert.equal(sent.sid, sid(0x77));

  // One MediaUrl per file, no Body: a picture can go without words.
  const form = twilioCalls[0]!.form;
  assert.equal(form.has("Body"), false);
  const links = form.getAll("MediaUrl");
  assert.equal(links.length, 2);
  for (const [i, link] of links.entries()) {
    const got = await fetch(local(link));
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), files[i]!.contentType);
    assert.deepEqual(new Uint8Array(await got.arrayBuffer()), files[i]!.data);
    const head = await fetch(local(link), { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(files[i]!.data.length));
    assert.equal(head.headers.get("content-type"), files[i]!.contentType);
  }

  // Stored sealed: the rows hold no picture bytes, and only the account key opens them.
  const rows = (await admin.query("select n, twilio_media_sid, sealed from app.media where message_sid = $1 order by n", [sid(0x77)])).rows;
  assert.deepEqual(rows.map((r: { n: number; twilio_media_sid: string | null }) => [r.n, r.twilio_media_sid]), [[0, null], [1, null]]);
  for (const r of rows) assert.equal(r.sealed.includes(Buffer.alloc(300, 9)), false);

  for (const client of [a, b]) {
    const [text] = await history(client);
    assert.equal(text.numMedia, 2);
    assert.equal(text.body, "");
    for (const [n, file] of files.entries()) {
      const opened = await M.loadMedia(client.api, K, client.key, client.state, sid(0x77), n);
      assert.equal(opened.contentType, file.contentType);
      assert.deepEqual(new Uint8Array(opened.data), file.data);
    }
  }

  // While Twilio is still sending, its copy and the links stay.
  const twilioFiles = { [sid(0x77)]: [{ sid: mediaSid(1), contentType: "image/png", data: Buffer.from(files[0]!.data) }, { sid: mediaSid(2), contentType: "image/gif", data: Buffer.from(files[1]!.data) }] };
  const status: Record<string, string> = { [sid(0x77)]: "sending" };
  const sending = twilioMedia({ files: twilioFiles, status });
  twilioRest = sending.fetch;
  assert.deepEqual(await syncMedia(pool, TWILIO, host, sending.fetch), { cleared: 0, waiting: 1, failed: 0 });
  assert.deepEqual(sending.calls.map((c) => c.method), ["GET"]);
  assert.equal((await fetch(local(links[0]!))).status, 200);

  // Once Twilio is done with the text, its copy is deleted and the links stop working.
  status[sid(0x77)] = "delivered";
  const done = twilioMedia({ files: twilioFiles, status });
  assert.deepEqual(await syncMedia(pool, TWILIO, host, done.fetch), { cleared: 1, waiting: 0, failed: 0 });
  assert.deepEqual(done.calls.filter((c) => c.method === "DELETE").length, 2);
  assert.deepEqual(twilioFiles[sid(0x77)], []);
  for (const link of links) assert.equal((await fetch(local(link))).status, 404);
  // The sealed copies stay for every device.
  assert.equal((await M.loadMedia(b.api, K, b.key, b.state, sid(0x77), 1)).contentType, "image/gif");
});

test("a text without pictures sent from a device is never checked on Twilio for media", async () => {
  const { a } = await twoApprovedDevices();
  await M.send(a.api, "+15551234567", "just words");
  assert.deepEqual(await syncMedia(pool, TWILIO, host, NO_TWILIO), { cleared: 0, waiting: 0, failed: 0 });
});

test("pictures Twilio refuses to send are stored nowhere and their links stop at once", async () => {
  const { a } = await twoApprovedDevices();
  twilioAnswer = () => new Response(JSON.stringify({ code: 21620, message: "Invalid media URL(s)" }), { status: 400 });
  await rejectsWith(M.send(a.api, "+15551234567", "look", [picture("image/jpeg", 100, 1)]), 502);
  const [link] = twilioCalls[0]!.form.getAll("MediaUrl");
  assert.equal((await fetch(local(link!))).status, 404);
  assert.equal((await admin.query("select 1 from app.media")).rowCount, 0);
  assert.equal((await admin.query("select 1 from app.messages")).rowCount, 0);
});

test("a link to a file being sent works for 15 minutes at most", () => {
  let now = 1_000_000;
  const held = mediaHost(() => now);
  const [token] = held.add([{ contentType: "image/png", data: Buffer.from("x") }]);
  now += LINK_TTL_MS - 1;
  assert.ok(held.get(token!));
  now += 1;
  assert.equal(held.get(token!), undefined);
});

test("a held file is dropped at its expiry even if nothing else reaches the host", () => {
  const timers: { drop: () => void; ms: number; cleared: boolean }[] = [];
  const held = mediaHost(Date.now, (drop, ms) => {
    const t = { drop, ms, cleared: false };
    timers.push(t);
    return { clear: () => (t.cleared = true) };
  });
  const [kept, dropped] = held.add([
    { contentType: "image/png", data: Buffer.from("a") },
    { contentType: "image/png", data: Buffer.from("b") },
  ]);
  assert.deepEqual(timers.map((t) => t.ms), [LINK_TTL_MS, LINK_TTL_MS]);
  // A file released early clears its own timer.
  held.attach([kept!], sid(1));
  held.release(sid(1));
  assert.equal(timers[0]!.cleared, true);
  // The other one's timer fires on its own: the clock here never reaches the expiry.
  timers[1]!.drop();
  assert.equal(held.get(dropped!), undefined);
});

test("files that break Twilio's MMS limits are refused before Twilio, in the page and on the server", async () => {
  const { a } = await twoApprovedDevices();
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
  const png = picture("image/png", 10, 1);
  const bad: unknown[] = [
    Array.from({ length: 11 }, () => ({ contentType: "image/png", data: b64(png.data) })),
    [{ contentType: "image/svg+xml", data: b64(png.data) }],
    [{ contentType: "text/html", data: b64(png.data) }],
    [{ contentType: "image/png", data: "" }],
    [{ contentType: "image/png", data: "not base64!" }],
    [{ contentType: "image/png", data: `${b64(png.data)}AAA` }],
    [{ contentType: "image/png" }],
    [{ contentType: "image/png", data: b64(new Uint8Array(MAX_FILES_BYTES - 5)) }, { contentType: "image/gif", data: b64(new Uint8Array(6)) }],
    "a picture",
    { contentType: "image/png", data: b64(png.data) },
  ];
  for (const media of bad) await rejectsWith(a.api.post("/api/messages/send", { to: "+15551234567", body: "hi", media }), 400);
  for (const files of [
    Array.from({ length: 11 }, () => png),
    [picture("image/webp", 10, 1)],
    [picture("image/png", MAX_FILES_BYTES - 5, 1), picture("image/gif", 6, 1)],
  ]) {
    await assert.rejects(M.send(a.api, "+15551234567", "hi", files));
  }
  assert.equal(twilioCalls.length, 0);

  // Exactly at the limits is fine: 10 files, 5 MB in all.
  const atLimit = Array.from({ length: 10 }, (_, i) => picture(i % 2 ? "image/jpeg" : "image/gif", MAX_FILES_BYTES / 10, i));
  await M.send(a.api, "+15551234567", "", atLimit);
  assert.equal(twilioCalls[0]!.form.getAll("MediaUrl").length, 10);
});

test("only an approved device gets a sealed file, and the link route gives nothing without a held link", async () => {
  const { a } = await twoApprovedDevices();
  twilioAnswer = accepted(0x55);
  await M.send(a.api, "+15551234567", "", [picture("image/png", 50, 3)]);
  const pending = await newDevice("Stranger C");
  for (const api of [pending.api, await signedIn()]) await rejectsWith(api.get(`/api/media?sid=${sid(0x55)}&n=0`), 403);
  for (const query of ["sid=nope&n=0", `sid=${sid(0x55)}&n=-1`, `sid=${sid(0x55)}&n=x`, `sid=${sid(0x55)}`]) {
    await rejectsWith(a.api.get(`/api/media?${query}`), 400);
  }
  // A file not stored (yet) is a 404, which the page shows as still on its way.
  await rejectsWith(a.api.get(`/api/media?sid=${sid(0x55)}&n=1`), 404);
  assert.equal(await M.loadMedia(a.api, K, a.key, a.state, sid(0x55), 1), null);

  // Any other token, or none, is a 404, signed in or not.
  for (const query of ["", "?t=", `?t=${"A".repeat(43)}`, `?t=${"A".repeat(44)}`]) {
    assert.equal((await fetch(`${base}/twilio/media${query}`)).status, 404, query);
  }
});

test("the page shows only plain raster pictures inline; anything else is a download", () => {
  for (const type of ["image/jpeg", "image/png", "image/gif", "image/webp"]) assert.equal(M.showsInline(type), true, type);
  for (const type of ["image/svg+xml", "text/html", "application/pdf", "video/mp4", "text/vcard", ""]) assert.equal(M.showsInline(type), false, type);
});
