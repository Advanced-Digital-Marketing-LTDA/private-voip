import assert from "node:assert/strict";
import { createHmac, webcrypto } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import pg from "pg";
import { mediaHost } from "../src/mediaHost.js";
import { open } from "../src/sealed.js";
import { catchUp, mediaAad, messageAad, OVERLAP_MS, startCatchUp, syncMedia } from "../src/texts.js";
import { expectedSignature, MAX_MEDIA_BYTES, MAX_PAGES, type Fetch } from "../src/twilio.js";
import { env } from "./helpers/env.js";
import { recordPushes } from "./helpers/push.js";
import { serveApp } from "./helpers/server.js";
import { NO_TWILIO, TWILIO, twilioMedia, type FakeFile } from "./helpers/twilio.js";

const ORIGIN = "https://phone.example.com";
const URL_PATH = "/twilio/sms";
const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let server: Server;
let base: string;
let accountPrivateKey: Buffer;
/** What the app's own Twilio calls (media during a webhook) reach; set per test. */
let appTwilio: Fetch = NO_TWILIO;
/** The pushes the app was asked to send. */
const pushes = recordPushes();

const sid = (n: number, prefix = "SM") => `${prefix}${n.toString(16).padStart(32, "0")}`;

beforeAll(async () => {
  ({ server, base } = await serveApp(pool, (url, init) => appTwilio(url, init), mediaHost(), { push: pushes }));
});

afterAll(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

async function setAccountKey(): Promise<void> {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  accountPrivateKey = Buffer.from((await webcrypto.subtle.exportKey("jwk", pair.privateKey)).d ?? "", "base64url");
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("raw", pair.publicKey));
  await admin.query(
    "insert into app.account_key (public_key, recovery_wrap, recovery_verifier_hash) values ($1, '\\x00', '\\x00')",
    [publicKey],
  );
}

beforeEach(async () => {
  await admin.query("truncate app.messages, app.account_key cascade");
  // Receiving "started" long ago, so the catch-up tests' dated texts all count.
  await admin.query("update app.inbound_sync set started_at = '2026-01-01T00:00:00Z', synced_through = now()");
  await setAccountKey();
  appTwilio = NO_TWILIO;
  pushes.kinds.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function textParams(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    ToCountry: "US",
    SmsMessageSid: sid(1),
    NumMedia: "0",
    SmsSid: sid(1),
    SmsStatus: "received",
    Body: "running late, see you at 7",
    To: TWILIO.phoneNumber,
    NumSegments: "1",
    MessageSid: sid(1),
    AccountSid: TWILIO.accountSid,
    From: "+15551234567",
    ApiVersion: "2010-04-01",
    ...overrides,
  };
}

interface Signing {
  /** The URL the signature covers. */
  url?: string;
  /** Where the request goes; URL_PATH unless given. */
  path?: string;
  secret?: string;
  settings?: string | null;
  signature?: string | null;
  sent?: Record<string, string>;
}

/** Posts a webhook the way Twilio does, signed over `params` unless told otherwise. */
async function postText(params: Record<string, string>, signing: Signing = {}) {
  const form = new URLSearchParams(params);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" };
  const settings = signing.settings === undefined ? `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256` : signing.settings;
  if (settings !== null) headers["x-twilio-webhooks-signature-settings"] = settings;
  const signature =
    signing.signature === undefined
      ? expectedSignature(signing.secret ?? TWILIO.webhookKeySecret, signing.url ?? ORIGIN + URL_PATH, form)
      : signing.signature;
  if (signature !== null) headers["x-twilio-signature"] = signature;
  const body = new URLSearchParams(signing.sent ?? params).toString();
  const res = await fetch(base + (signing.path ?? URL_PATH), { method: "POST", headers, body });
  return { status: res.status, type: res.headers.get("content-type"), text: await res.text() };
}

async function rows() {
  const r = await admin.query<{ twilio_sid: string; direction: string; sealed: Buffer; arrived_at: Date; received_via: string }>(
    "select twilio_sid, direction, sealed, arrived_at, received_via from app.messages order by twilio_sid",
  );
  return r.rows;
}

function openText(row: { twilio_sid: string; sealed: Buffer }): Record<string, unknown> {
  return JSON.parse(open(accountPrivateKey, row.sealed, "message", messageAad(row.twilio_sid, "inbound")).toString("utf8"));
}

test("the signature matches the one the twilio package (6.4.0) computes for the same request", () => {
  const params = new URLSearchParams({
    MessageSid: `SM${"a".repeat(32)}`,
    AccountSid: `AC${"1".repeat(32)}`,
    From: "+15551234567",
    To: "+15005550006",
    Body: "héllo & 🙂=x",
    NumMedia: "0",
  });
  for (const v of ["b", "a", "b", "B"]) params.append("Multi", v);
  // Names that differ only by case: Twilio sorts by code unit, so "Zeta" comes before "alpha".
  params.append("zeta", "1");
  params.append("Zeta", "2");
  params.append("alpha", "3");
  // getExpectedTwilioSignature("test-shared-key-secret", url, params, "HMAC_SHA256") from the package.
  assert.equal(
    expectedSignature("test-shared-key-secret", "https://phone.example.com/twilio/sms?x=1", params),
    "comkNLYuiv5/suK/zi1pwGtESpttyluPo3iOj46nVos=",
  );
});

test("a signed text is stored once, sealed so only the account key opens it", async () => {
  const res = await postText(textParams());
  assert.equal(res.status, 200);
  assert.match(res.type ?? "", /^text\/xml/);
  assert.equal(res.text, '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  const stored = await rows();
  assert.equal(stored.length, 1);
  const [row] = stored;
  assert.ok(row);
  assert.equal(row.twilio_sid, sid(1));
  assert.equal(row.direction, "inbound");
  assert.equal(row.received_via, "webhook");
  assert.ok(Math.abs(row.arrived_at.getTime() - Date.now()) < 60_000);
  assert.deepEqual(openText(row), {
    v: 1,
    sid: sid(1),
    from: "+15551234567",
    to: TWILIO.phoneNumber,
    body: "running late, see you at 7",
    numMedia: 0,
  });
  // The box is bound to its own message id and direction.
  assert.throws(() => open(accountPrivateKey, row.sealed, "message", messageAad(sid(2), "inbound")));
  assert.throws(() => open(accountPrivateKey, row.sealed, "message", messageAad(sid(1), "outbound")));
});

// ---- picture messages ----

const mediaSid = (n: number) => `ME${n.toString(16).padStart(32, "0")}`;
const fakeFile = (n: number, contentType: string): FakeFile => ({ sid: mediaSid(n), contentType, data: Buffer.from(`made-up ${contentType} file ${n} ZQX-media-7731`) });

/** The webhook Twilio posts for a picture message with these files. */
const mmsParams = (messageSid: string, files: FakeFile[]) =>
  textParams({
    MessageSid: messageSid,
    SmsMessageSid: messageSid,
    SmsSid: messageSid,
    Body: "",
    NumMedia: String(files.length),
    ...Object.fromEntries(
      files.flatMap((f, i) => [
        [`MediaUrl${i}`, `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages/${messageSid}/Media/${f.sid}`],
        [`MediaContentType${i}`, f.contentType],
      ]),
    ),
  });

async function mediaRows(messageSid: string) {
  const r = await admin.query<{ n: number; twilio_media_sid: string | null; sealed: Buffer }>(
    "select n, twilio_media_sid, sealed from app.media where message_sid = $1 order by n",
    [messageSid],
  );
  return r.rows;
}

/** A stored file, opened with the account key: [content type, bytes]. */
function openFile(messageSid: string, row: { n: number; sealed: Buffer }): [string, Buffer] {
  const plain = open(accountPrivateKey, row.sealed, "media", mediaAad(messageSid, row.n));
  const length = plain[0] ?? 0;
  return [plain.subarray(1, 1 + length).toString("ascii"), plain.subarray(1 + length)];
}

const clearedAt = async (messageSid: string) =>
  (await admin.query<{ c: Date | null }>("select twilio_media_cleared_at as c from app.messages where twilio_sid = $1", [messageSid])).rows[0]?.c;

test("a picture message's files are fetched, sealed, stored, then deleted from Twilio", async () => {
  const mms = sid(3, "MM");
  const files = [fakeFile(1, "image/jpeg"), fakeFile(2, "video/mp4")];
  const twilio = twilioMedia({ files: { [mms]: [...files] } });
  appTwilio = twilio.fetch;
  assert.equal((await postText(mmsParams(mms, files))).status, 200);

  const [row] = await rows();
  assert.ok(row);
  assert.equal(openText(row).numMedia, 2);
  const stored = await mediaRows(mms);
  assert.deepEqual(stored.map((r) => [r.n, r.twilio_media_sid]), [[0, mediaSid(1)], [1, mediaSid(2)]]);
  assert.deepEqual(stored.map((r) => openFile(mms, r)), files.map((f) => [f.contentType, f.data]));
  // A box is bound to its text and its place in it.
  assert.throws(() => open(accountPrivateKey, stored[0]!.sealed, "media", mediaAad(mms, 1)));
  assert.throws(() => open(accountPrivateKey, stored[0]!.sealed, "message", mediaAad(mms, 0)));

  // Each file was read before it was deleted, all with the restricted key; Twilio keeps none.
  const media = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages/${mms}/Media`;
  assert.deepEqual(twilio.calls.map((c) => `${c.method} ${c.url}`), [
    `GET ${media}.json?PageSize=100`,
    `GET ${media}/${mediaSid(1)}`,
    `DELETE ${media}/${mediaSid(1)}.json`,
    `GET ${media}/${mediaSid(2)}`,
    `DELETE ${media}/${mediaSid(2)}.json`,
  ]);
  const auth = `Basic ${Buffer.from(`${TWILIO.apiKeySid}:${TWILIO.apiKeySecret}`).toString("base64")}`;
  for (const call of twilio.calls) assert.equal(call.authorization, auth);
  assert.ok(await clearedAt(mms));

  // The file bytes are nowhere in the database.
  const db = await everythingStored();
  for (const f of files) assert.ok(!db.includes(f.data.toString("hex")));
});

test("a text with no pictures never calls Twilio for media", async () => {
  assert.equal((await postText(textParams())).status, 200);
  assert.ok(await clearedAt(sid(1)));
  assert.deepEqual((await syncMedia(pool, TWILIO, mediaHost(), NO_TWILIO)), { cleared: 0, waiting: 0, failed: 0 });
});

test("a file that fails to download or delete is retried later, never stored twice, and the text is kept", async () => {
  const mms = sid(4, "MM");
  const files = [fakeFile(1, "image/png"), fakeFile(2, "image/gif"), fakeFile(3, "image/jpeg")];
  const twilioFiles = { [mms]: [...files] };
  let failing = true;
  let deleteFailures = 1;
  const fail = (method: string, url: string) => {
    if (!failing) return null;
    if (method === "GET" && url.endsWith(mediaSid(2))) return 500;
    if (method === "DELETE" && url.includes(mediaSid(1)) && deleteFailures-- > 0) return 503;
    return null;
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  appTwilio = twilioMedia({ files: twilioFiles, fail }).fetch;
  assert.equal((await postText(mmsParams(mms, files))).status, 200);
  assert.equal((await rows()).length, 1);
  // File 1 was stored but its delete failed, so the run stopped there.
  assert.deepEqual((await mediaRows(mms)).map((r) => r.twilio_media_sid), [mediaSid(1)]);
  assert.equal(await clearedAt(mms), null);

  // Next run: file 1 isn't stored again but its delete now goes through; file 2 still can't be fetched.
  const host = mediaHost();
  assert.deepEqual(await syncMedia(pool, TWILIO, host, twilioMedia({ files: twilioFiles, fail }).fetch), { cleared: 0, waiting: 0, failed: 1 });
  assert.deepEqual((await mediaRows(mms)).map((r) => r.twilio_media_sid), [mediaSid(1)]);
  assert.deepEqual(twilioFiles[mms]!.map((f) => f.sid), [mediaSid(2), mediaSid(3)]);

  failing = false;
  assert.deepEqual(await syncMedia(pool, TWILIO, host, twilioMedia({ files: twilioFiles }).fetch), { cleared: 1, waiting: 0, failed: 0 });
  const stored = await mediaRows(mms);
  assert.deepEqual(stored.map((r) => [r.n, r.twilio_media_sid]), [[0, mediaSid(1)], [1, mediaSid(2)], [2, mediaSid(3)]]);
  assert.deepEqual(stored.map((r) => openFile(mms, r)), files.map((f) => [f.contentType, f.data]));
  assert.deepEqual(twilioFiles[mms], []);
  assert.ok(await clearedAt(mms));
  // Done: the next run has nothing to do.
  assert.deepEqual(await syncMedia(pool, TWILIO, host, NO_TWILIO), { cleared: 0, waiting: 0, failed: 0 });
});

test("a file larger than the limit is refused while it downloads, even without a content-length", async () => {
  const mms = sid(8, "MM");
  await catchUp(pool, TWILIO, fakeTwilioList([{ messages: [twilioMessage({ sid: mms, media: "1" })] }]).fetch);
  const chunk = new Uint8Array(1024 * 1024);
  let pulled = 0;
  const list = twilioMedia({ files: { [mms]: [fakeFile(1, "image/png")] } });
  const fetchFn: Fetch = async (url, init) => {
    if (!url.endsWith(mediaSid(1))) return list.fetch(url, init);
    // A chunked answer, no content-length, far past the limit.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 2 * MAX_MEDIA_BYTES + 8 * chunk.length) return controller.close();
        pulled += chunk.length;
        controller.enqueue(chunk);
      },
    });
    return new Response(body, { status: 200 });
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  assert.deepEqual(await syncMedia(pool, TWILIO, mediaHost(), fetchFn), { cleared: 0, waiting: 0, failed: 1 });
  assert.ok(pulled <= MAX_MEDIA_BYTES + 4 * chunk.length, `read ${pulled} bytes`);
  assert.deepEqual(await mediaRows(mms), []);
  assert.equal(list.calls.some((c) => c.method === "DELETE"), false);
});

test("pictures in a text the catch-up found, or in one stored before this change, are sealed and deleted from Twilio too", async () => {
  const caught = sid(5, "MM");
  const older = sid(6, "MM");
  await catchUp(pool, TWILIO, fakeTwilioList([{ messages: [twilioMessage({ sid: caught, body: "", media: "1" })] }]).fetch);
  // A text from before this change: stored with no media mark, as migration 5 leaves it.
  await catchUp(pool, TWILIO, fakeTwilioList([{ messages: [twilioMessage({ sid: older, media: "0" })] }]).fetch);
  await admin.query("update app.messages set twilio_media_cleared_at = null where twilio_sid = $1", [older]);
  const picture = fakeFile(7, "image/jpeg");
  const voice = fakeFile(8, "audio/mpeg");
  const twilioFiles = { [caught]: [picture], [older]: [voice] };
  assert.deepEqual(await syncMedia(pool, TWILIO, mediaHost(), twilioMedia({ files: twilioFiles }).fetch), { cleared: 2, waiting: 0, failed: 0 });
  assert.deepEqual(openFile(caught, (await mediaRows(caught))[0]!), ["image/jpeg", picture.data]);
  assert.deepEqual(openFile(older, (await mediaRows(older))[0]!), ["audio/mpeg", voice.data]);
  assert.deepEqual(twilioFiles, { [caught]: [], [older]: [] });
});

test("without an account key no file is fetched, and the text waits", async () => {
  const mms = sid(7, "MM");
  await catchUp(pool, TWILIO, fakeTwilioList([{ messages: [twilioMessage({ sid: mms, media: "1" })] }]).fetch);
  await admin.query("truncate app.account_key cascade");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const twilio = twilioMedia({ files: { [mms]: [fakeFile(1, "image/png")] } });
  assert.deepEqual(await syncMedia(pool, TWILIO, mediaHost(), twilio.fetch), { cleared: 0, waiting: 0, failed: 1 });
  assert.deepEqual(twilio.calls, []);
  assert.equal(await clearedAt(mms), null);
});

test("a replayed MessageSid is answered 200 but never stored twice", async () => {
  assert.equal((await postText(textParams())).status, 200);
  const first = await rows();
  for (let i = 0; i < 3; i++) assert.equal((await postText(textParams())).status, 200);
  // Even a different body under the same id doesn't replace the first copy.
  assert.equal((await postText(textParams({ Body: "something else" }))).status, 200);
  assert.deepEqual(await rows(), first);
});

test("any change to the signed request, the signature, the key or the algorithm gets 403 and stores nothing", async () => {
  const params = textParams();
  const sha1 = createHmac("sha1", TWILIO.webhookKeySecret)
    .update(Object.keys(params).sort((a, b) => (a < b ? -1 : 1)).reduce((acc, k) => acc + k + params[k], ORIGIN + URL_PATH))
    .digest("base64");
  const good = expectedSignature(TWILIO.webhookKeySecret, ORIGIN + URL_PATH, new URLSearchParams(params));
  const flipped = (good[0] === "A" ? "B" : "A") + good.slice(1);
  const cases: [string, Signing][] = [
    ...Object.keys(params).map((name): [string, Signing] => [
      `changed ${name}`,
      { sent: { ...params, [name]: `${params[name]}x` } },
    ]),
    ...Object.keys(params).map((name): [string, Signing] => {
      const { [name]: _dropped, ...rest } = params;
      return [`dropped ${name}`, { sent: rest }];
    }),
    ["added a field", { sent: { ...params, Extra: "1" } }],
    ["signed for another path", { url: `${ORIGIN}/twilio/voice` }],
    ["signed for another host", { url: `https://evil.example.com${URL_PATH}` }],
    ["signed with a query string", { url: `${ORIGIN}${URL_PATH}?a=1` }],
    ["signed over http", { url: `http://phone.example.com${URL_PATH}` }],
    ["one character of the signature changed", { signature: flipped }],
    ["signature cut short", { signature: good.slice(0, -2) }],
    ["empty signature", { signature: "" }],
    ["no signature", { signature: null }],
    ["signed with another secret", { secret: "another-secret" }],
    ["another shared key named", { settings: "key=webhooks_sharedkey_OTHER,algorithm=HMAC_SHA256" }],
    ["no settings header (auth token signing)", { settings: null }],
    ["HMAC_SHA1 named and used", { settings: `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA1`, signature: sha1 }],
    ["algorithm left out", { settings: `key=${TWILIO.webhookKeyId}` }],
  ];
  for (const [name, signing] of cases) {
    const res = await postText(params, signing);
    assert.equal(res.status, 403, name);
  }
  assert.deepEqual(await rows(), []);
});

test("the signature covers the URL as called, query string included", async () => {
  const path = `${URL_PATH}?source=number`;
  assert.equal((await postText(textParams(), { path, url: ORIGIN + path })).status, 200);
  assert.equal((await postText(textParams({ MessageSid: sid(2) }), { path })).status, 403);
  assert.deepEqual((await rows()).map((r) => r.twilio_sid), [sid(1)]);
});

test("a signed request for another account or number is refused, and a malformed id is a bad request", async () => {
  assert.equal((await postText(textParams({ To: "+15550000000" }))).status, 403);
  assert.equal((await postText(textParams({ AccountSid: `AC${"9".repeat(32)}` }))).status, 403);
  for (const MessageSid of ["", "SM123", `XX${"0".repeat(32)}`, `${sid(1)}0`, `SM${"G".repeat(32)}`]) {
    assert.equal((await postText(textParams({ MessageSid }))).status, 400, MessageSid);
  }
  assert.deepEqual(await rows(), []);
});

test("a form body is required, and a webhook needs no session or Origin", async () => {
  const res = await fetch(base + URL_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-twilio-signature": "x" },
    body: "{}",
  });
  assert.equal(res.status, 415);
  // postText sends neither a cookie nor an Origin header.
  assert.equal((await postText(textParams())).status, 200);
});

test("before encryption is set up a text is refused with 503 and nothing is stored", async () => {
  await admin.query("truncate app.account_key cascade");
  assert.equal((await postText(textParams())).status, 503);
  assert.deepEqual(await rows(), []);
});

/** Every value in every app table, as text, with byte columns in hex. */
async function everythingStored(): Promise<string> {
  const tables = await admin.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'app' and table_type = 'BASE TABLE'",
  );
  let all = "";
  for (const { table_name } of tables.rows) {
    const r = await admin.query(`select to_jsonb(t)::text as row from app.${table_name} t`);
    all += r.rows.map((x: { row: string }) => x.row).join("\n");
  }
  return all.toLowerCase();
}

test("plaintext never reaches the database or the logs", async () => {
  const marker = "ZQX-plaintext-marker-7731";
  const from = "+15559871234";
  const logged: string[] = [];
  for (const method of ["log", "error", "warn", "info"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => logged.push(args.map(String).join(" ")));
  }
  assert.equal((await postText(textParams({ Body: `door code ${marker}`, From: from }))).status, 200);
  const listed = twilioMessage({ sid: sid(9), body: `catch-up ${marker}`, from });
  await catchUp(pool, TWILIO, fakeTwilioList([{ messages: [listed] }]).fetch);
  assert.equal((await rows()).length, 2);

  const db = await everythingStored();
  const logs = logged.join("\n");
  for (const secret of [marker, from]) {
    assert.ok(!db.includes(secret.toLowerCase()), `${secret} in the database`);
    assert.ok(!db.includes(Buffer.from(secret).toString("hex")), `${secret} in the database as bytes`);
    assert.ok(!logs.includes(secret), `${secret} in the logs`);
  }
  assert.ok(logs.length > 0, "nothing was logged, so the check proves nothing");
});

// ---- catch-up ----

interface Page {
  messages: unknown[];
  next?: string;
  status?: number;
}

function twilioMessage(m: { sid: string; body?: string; from?: string; to?: string; direction?: string; status?: string; sent?: string; media?: string }) {
  return {
    sid: m.sid,
    account_sid: TWILIO.accountSid,
    from: m.from ?? "+15551234567",
    to: m.to ?? TWILIO.phoneNumber,
    body: m.body ?? "sent while you were down",
    num_media: m.media ?? "0",
    direction: m.direction ?? "inbound",
    status: m.status ?? "received",
    date_sent: m.sent ?? "Mon, 14 Dec 2026 10:20:30 +0000",
  };
}

/** Twilio's Messages list, page by page; records every URL and header it was asked for. */
function fakeTwilioList(pages: Page[]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const nextUri = (i: number) => `/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json?To=x&PageSize=100&Page=${i}&PageToken=PA${i}`;
  const fetchFn: Fetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const page = pages[calls.length - 1];
    assert.ok(page, `unexpected request ${calls.length}`);
    const next = page.next ?? (calls.length < pages.length ? nextUri(calls.length) : null);
    return new Response(JSON.stringify({ messages: page.messages, next_page_uri: next }), { status: page.status ?? 200 });
  };
  return { fetch: fetchFn, calls };
}

const syncedThrough = async () =>
  (await admin.query<{ s: Date }>("select synced_through as s from app.inbound_sync")).rows[0]?.s;

test("the catch-up stores texts Twilio received while the server was down, once, and moves the mark", async () => {
  await admin.query("update app.inbound_sync set synced_through = '2026-12-14T23:30:00Z'");
  assert.equal((await postText(textParams({ MessageSid: sid(2) }))).status, 200);
  const twilio = fakeTwilioList([
    {
      messages: [
        twilioMessage({ sid: sid(1), body: "first", sent: "Mon, 14 Dec 2026 10:20:30 +0000" }),
        twilioMessage({ sid: sid(2), body: "the webhook already stored this" }),
        twilioMessage({ sid: sid(3), direction: "outbound-api" }),
        twilioMessage({ sid: sid(4), status: "receiving" }),
      ],
    },
    {
      messages: [
        twilioMessage({ sid: sid(5), to: "+15550000000" }),
        twilioMessage({ sid: sid(6, "MM"), body: "", media: "1", sent: "Tue, 15 Dec 2026 01:02:03 +0000" }),
      ],
    },
  ]);
  const now = new Date("2026-12-15T12:00:00Z");
  assert.deepEqual(await catchUp(pool, TWILIO, twilio.fetch, () => now), { checked: 6, stored: 2 });

  const first = new URL(twilio.calls[0]?.url ?? "");
  assert.equal(first.origin + first.pathname, `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json`);
  assert.equal(first.searchParams.get("To"), TWILIO.phoneNumber);
  // The mark less a day, as a date: 2026-12-14T23:30Z - 24 h = 2026-12-13.
  assert.equal(first.searchParams.get("DateSent>"), "2026-12-13");
  assert.equal(twilio.calls[1]?.url, `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json?To=x&PageSize=100&Page=1&PageToken=PA1`);
  const auth = `Basic ${Buffer.from(`${TWILIO.apiKeySid}:${TWILIO.apiKeySecret}`).toString("base64")}`;
  for (const call of twilio.calls) assert.equal(call.headers.authorization, auth);

  const stored = await rows();
  // Ordered by id, so the picture message (MM...) comes first.
  assert.deepEqual(stored.map((r) => [r.twilio_sid, r.received_via]), [
    [sid(6, "MM"), "catch-up"],
    [sid(1), "catch-up"],
    [sid(2), "webhook"],
  ]);
  assert.equal(stored[0]?.arrived_at.toISOString(), "2026-12-15T01:02:03.000Z");
  assert.equal(stored[1]?.arrived_at.toISOString(), "2026-12-14T10:20:30.000Z");
  assert.equal(openText(stored[0]!).numMedia, 1);
  assert.deepEqual(openText(stored[1]!), { v: 1, sid: sid(1), from: "+15551234567", to: TWILIO.phoneNumber, body: "first", numMedia: 0 });
  assert.equal(openText(stored[2]!).body, "running late, see you at 7");
  assert.equal((await syncedThrough())?.toISOString(), now.toISOString());

  // Running again finds the same texts and changes nothing.
  const again = fakeTwilioList([{ messages: [twilioMessage({ sid: sid(1), body: "first" }), twilioMessage({ sid: sid(6, "MM") })] }]);
  assert.deepEqual(await catchUp(pool, TWILIO, again.fetch, () => new Date("2026-12-15T12:05:00Z")), { checked: 2, stored: 0 });
  assert.deepEqual(await rows(), stored);
  assert.equal(new URL(again.calls[0]?.url ?? "").searchParams.get("DateSent>"), "2026-12-14");
});

test("a catch-up that fails part way keeps the mark where it was, and the next run finishes the job", async () => {
  const mark = new Date("2026-12-15T09:00:00Z");
  await admin.query("update app.inbound_sync set synced_through = $1", [mark]);
  const failing = fakeTwilioList([{ messages: [twilioMessage({ sid: sid(1) })] }, { messages: [], status: 500 }]);
  await assert.rejects(catchUp(pool, TWILIO, failing.fetch), /answered 500/);
  assert.equal((await syncedThrough())?.toISOString(), mark.toISOString());

  const working = fakeTwilioList([{ messages: [twilioMessage({ sid: sid(1) })] }, { messages: [twilioMessage({ sid: sid(2) })] }]);
  const now = new Date("2026-12-15T10:00:00Z");
  assert.deepEqual(await catchUp(pool, TWILIO, working.fetch, () => now), { checked: 2, stored: 1 });
  assert.deepEqual((await rows()).map((r) => r.twilio_sid), [sid(1), sid(2)]);
  assert.equal((await syncedThrough())?.toISOString(), now.toISOString());
});

test("the first catch-up skips texts from before the app started receiving texts", async () => {
  await admin.query("update app.inbound_sync set started_at = '2026-12-15T10:00:00Z', synced_through = '2026-12-15T10:00:00Z'");
  const twilio = fakeTwilioList([
    {
      messages: [
        twilioMessage({ sid: sid(1), sent: "Tue, 15 Dec 2026 09:59:59 +0000" }),
        twilioMessage({ sid: sid(2), sent: "Tue, 15 Dec 2026 10:00:00 +0000" }),
      ],
    },
  ]);
  assert.deepEqual(await catchUp(pool, TWILIO, twilio.fetch), { checked: 2, stored: 1 });
  assert.deepEqual((await rows()).map((r) => r.twilio_sid), [sid(2)]);
});

test("the mark never moves back", async () => {
  const mark = new Date("2026-12-15T09:00:00Z");
  await admin.query("update app.inbound_sync set synced_through = $1", [mark]);
  await catchUp(pool, TWILIO, fakeTwilioList([{ messages: [] }]).fetch, () => new Date("2026-12-15T08:00:00Z"));
  assert.equal((await syncedThrough())?.toISOString(), mark.toISOString());
});

test("the catch-up refuses to follow a next-page link anywhere but this account's Messages list", async () => {
  const mark = await syncedThrough();
  for (const next of [
    "https://evil.example.com/2010-04-01/Accounts/x/Messages.json?Page=1",
    `//evil.example.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json?Page=1`,
    `/2010-04-01/Accounts/AC${"9".repeat(32)}/Messages.json?Page=1`,
    `/2010-04-01/Accounts/${TWILIO.accountSid}/Calls.json?Page=1`,
  ]) {
    const twilio = fakeTwilioList([{ messages: [], next }, { messages: [] }]);
    await assert.rejects(catchUp(pool, TWILIO, twilio.fetch), /next page/, next);
    assert.equal(twilio.calls.length, 1, next);
  }
  assert.equal((await syncedThrough())?.toISOString(), mark?.toISOString());
});

test("the catch-up stops after the page limit instead of following links forever", async () => {
  const pages = Array.from({ length: MAX_PAGES + 1 }, () => ({ messages: [] as unknown[] }));
  const twilio = fakeTwilioList(pages);
  await assert.rejects(catchUp(pool, TWILIO, twilio.fetch), /more than/);
  assert.equal(twilio.calls.length, MAX_PAGES);
});

test("the catch-up refuses a list it can't read, and without an account key stores nothing and keeps the mark", async () => {
  const mark = await syncedThrough();
  for (const bad of [{ sid: "nope" }, { ...twilioMessage({ sid: sid(1) }), from: 5 }, null]) {
    await assert.rejects(catchUp(pool, TWILIO, fakeTwilioList([{ messages: [bad] }]).fetch), /can't read/);
  }
  await assert.rejects(
    catchUp(pool, TWILIO, async () => new Response(JSON.stringify({ next_page_uri: null }), { status: 200 })),
    /no messages array/,
  );
  await admin.query("truncate app.account_key cascade");
  await assert.rejects(catchUp(pool, TWILIO, fakeTwilioList([{ messages: [twilioMessage({ sid: sid(1) })] }]).fetch), /no account key/);
  assert.deepEqual(await rows(), []);
  assert.equal((await syncedThrough())?.toISOString(), mark?.toISOString());
});

test("the scheduled catch-up runs at once and never starts a run while one is still going", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const fetchFn: Fetch = async () => {
    calls++;
    await blocked;
    return new Response(JSON.stringify({ messages: [], next_page_uri: null }), { status: 200 });
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
  const scheduled = startCatchUp(pool, TWILIO, mediaHost(), fetchFn, recordPushes(), 20);
  try {
    await vi.waitFor(() => assert.equal(calls, 1), 5000);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(calls, 1);
    release();
    await vi.waitFor(() => assert.ok(calls > 1, "the next run didn't start once the first had finished"), 5000);
  } finally {
    release();
    scheduled.stop();
  }
  const stopped = calls;
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(calls - stopped <= 1, "runs kept starting after stop");
});

test("a newly stored text pushes once; a replay, a forged webhook or a text that can't be stored pushes nothing", async () => {
  assert.equal((await postText(textParams())).status, 200);
  assert.deepEqual(pushes.kinds, ["text"]);
  assert.equal((await postText(textParams())).status, 200);
  assert.equal((await postText(textParams({ MessageSid: sid(2) }), { secret: "wrong" })).status, 403);
  await admin.query("truncate app.account_key cascade");
  vi.spyOn(console, "error").mockImplementation(() => {});
  assert.equal((await postText(textParams({ MessageSid: sid(3) }))).status, 503);
  assert.deepEqual(pushes.kinds, ["text"]);
});

test("a scheduled catch-up that stores texts pushes once, and one that stores none pushes nothing", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const run = async (messages: ReturnType<typeof twilioMessage>[]) => {
    const recorded = recordPushes();
    const scheduled = startCatchUp(pool, TWILIO, mediaHost(), fakeTwilioList([{ messages }]).fetch, recorded, 60_000);
    await new Promise((r) => setTimeout(r, 300));
    scheduled.stop();
    return recorded.kinds;
  };
  assert.deepEqual(await run([twilioMessage({ sid: sid(1) }), twilioMessage({ sid: sid(2) })]), ["text"]);
  assert.deepEqual(await run([twilioMessage({ sid: sid(1) })]), []);
});

test("a scheduled catch-up that stores a text and then fails still pushes, and the next run doesn't push it again", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const run = async (pages: Parameters<typeof fakeTwilioList>[0]) => {
    const recorded = recordPushes();
    const scheduled = startCatchUp(pool, TWILIO, mediaHost(), fakeTwilioList(pages).fetch, recorded, 60_000);
    await new Promise((r) => setTimeout(r, 300));
    scheduled.stop();
    return recorded.kinds;
  };
  assert.deepEqual(await run([{ messages: [twilioMessage({ sid: sid(1) })] }, { messages: [], status: 500 }]), ["text"]);
  assert.deepEqual((await rows()).map((r) => r.twilio_sid), [sid(1)]);
  assert.deepEqual(await run([{ messages: [twilioMessage({ sid: sid(1) })] }]), []);
});
