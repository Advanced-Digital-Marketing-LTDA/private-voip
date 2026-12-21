import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, test, vi } from "vitest";
import { mediaHost } from "../src/mediaHost.js";
import { open } from "../src/sealed.js";
import {
  catchUp,
  listSealed,
  mediaPlaintext,
  messageAad,
  PAGE_LIMIT,
  sendAndStore,
  startCatchUp,
  storeInbound,
  syncMedia,
  syncMessageMedia,
} from "../src/texts.js";
import type { Fetch } from "../src/twilio.js";
import { env } from "./helpers/env.js";
import { recordPushes } from "./helpers/push.js";
import { NO_TWILIO, TWILIO, twilioMedia } from "./helpers/twilio.js";

const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
const ORIGIN = "https://phone.example.com";
const sid = (n: number, prefix = "SM") => `${prefix}${n.toString(16).padStart(32, "0")}`;
let accountPrivateKey: Buffer;

beforeEach(async () => {
  await admin.query("truncate app.messages, app.account_key cascade");
  await admin.query("update app.inbound_sync set started_at = '2026-01-01T00:00:00Z', synced_through = now()");
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  accountPrivateKey = ecdh.getPrivateKey();
  await admin.query("insert into app.account_key (public_key, recovery_wrap, recovery_verifier_hash) values ($1, '\\x00', '\\x00')", [publicKey]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

const text = (n: number) => ({ sid: sid(n), from: "+15551234567", to: TWILIO.phoneNumber, body: "hi", numMedia: 0 });
const sent = (status = 201) => async () => new Response(JSON.stringify({ sid: sid(900) }), { status });

test("a text stored twice keeps its first copy and says so", async () => {
  assert.equal(await storeInbound(pool, text(1), null, "webhook"), "stored");
  assert.equal(await storeInbound(pool, text(1), null, "catch-up"), "duplicate");
  const rows = await admin.query("select received_via from app.messages");
  assert.deepEqual(rows.rows, [{ received_via: "webhook" }]);
});

test("a file's content type is up to 255 ASCII bytes", () => {
  assert.equal(mediaPlaintext("a".repeat(255), Buffer.from("x"))[0], 255);
  assert.throws(() => mediaPlaintext("a".repeat(256), Buffer.alloc(0)), { message: "content type is empty or too long" });
  assert.throws(() => mediaPlaintext("", Buffer.alloc(0)), { message: "content type is empty or too long" });
  assert.deepEqual(mediaPlaintext("é".repeat(200), Buffer.alloc(0)).subarray(0, 1), Buffer.from([200]));
});

test("without an account key nothing is sent", async () => {
  await admin.query("truncate app.account_key cascade");
  await assert.rejects(sendAndStore(pool, TWILIO, mediaHost(), ORIGIN, { to: "+15551234567", body: "x", files: [] }, NO_TWILIO), {
    message: "no account key yet, so a sent text couldn't be sealed",
  });
});

test("a sent text whose file can't be sealed is stored not at all, and its links end", async () => {
  const host = mediaHost();
  const files = [
    { contentType: "image/png", data: Buffer.from("ok") },
    { contentType: "x".repeat(300), data: Buffer.from("bad") },
  ];
  const tokens: string[] = [];
  const add = host.add.bind(host);
  host.add = (f) => {
    const t = add(f);
    tokens.push(...t);
    return t;
  };
  await assert.rejects(sendAndStore(pool, TWILIO, host, ORIGIN, { to: "+15551234567", body: "x", files }, sent()), {
    message: "content type is empty or too long",
  });
  assert.equal((await admin.query("select 1 from app.messages")).rowCount, 0);
  assert.equal((await admin.query("select 1 from app.media")).rowCount, 0);
  assert.deepEqual(
    tokens.map((t) => host.get(t)),
    [undefined, undefined],
  );
});

test("a sent text is sealed with what was sent and stored as outbound", async () => {
  const out = await sendAndStore(pool, TWILIO, mediaHost(), ORIGIN, { to: "+15551234567", body: "héllo", files: [] }, sent());
  assert.equal(out.sid, sid(900));
  const row = await admin.query("select sealed, direction, received_via, arrived_at from app.messages");
  assert.deepEqual([row.rows[0].direction, row.rows[0].received_via, row.rows[0].arrived_at.getTime()], ["outbound", "sent", out.arrivedAt.getTime()]);
  const plain = JSON.parse(open(accountPrivateKey, row.rows[0].sealed, "message", messageAad(out.sid, "outbound")).toString("utf8"));
  assert.deepEqual(plain, { v: 1, sid: sid(900), from: TWILIO.phoneNumber, to: "+15551234567", body: "héllo", numMedia: 0 });
});

test("a sent text's files are deleted from Twilio, never downloaded or stored again", async () => {
  await admin.query("insert into app.messages (twilio_sid, direction, sealed, received_via, arrived_at) values ($1, 'outbound', '\\x00', 'sent', now())", [sid(5)]);
  const twilio = twilioMedia({ files: { [sid(5)]: [{ sid: sid(1, "ME"), contentType: "image/png", data: Buffer.from("p") }] } });
  assert.equal(await syncMessageMedia(pool, TWILIO, mediaHost(), { sid: sid(5), direction: "outbound" }, twilio.fetch), true);
  assert.deepEqual(
    twilio.calls.map((c) => c.method + " " + c.url.split("/Messages/")[1]),
    [`GET ${sid(5)}.json`, `GET ${sid(5)}/Media.json?PageSize=100`, `DELETE ${sid(5)}/Media/${sid(1, "ME")}.json`],
  );
  assert.equal((await admin.query("select 1 from app.media")).rowCount, 0);
});

test("a received text's media can't be synced without an account key", async () => {
  await admin.query("truncate app.account_key cascade");
  await assert.rejects(syncMessageMedia(pool, TWILIO, mediaHost(), { sid: sid(5), direction: "inbound" }, NO_TWILIO), {
    message: "no account key yet, so media can't be sealed",
  });
});

test("a text whose media sync fails is logged by its SID and counted as failed", async () => {
  await admin.query("insert into app.messages (twilio_sid, direction, sealed, received_via, arrived_at) values ($1, 'inbound', '\\x00', 'webhook', now())", [sid(6)]);
  const errors: unknown[] = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => errors.push(JSON.parse(line)));
  const failing: Fetch = async () => new Response("{}", { status: 500 });
  assert.deepEqual(await syncMedia(pool, TWILIO, mediaHost(), failing), { cleared: 0, waiting: 0, failed: 1 });
  assert.deepEqual(errors, [{ event: "media_sync_failed", sid: sid(6), message: "Twilio answered 500 to the media list" }]);
});

test("stored texts come a hundred at a time, newest first, and say when there are more", async () => {
  const values = Array.from({ length: PAGE_LIMIT + 1 }, (_, i) => `('${sid(i + 1)}', 'inbound', '\\x00', 'webhook', now() + interval '${i} seconds')`);
  await admin.query(`insert into app.messages (twilio_sid, direction, sealed, received_via, arrived_at) values ${values.join(",")}`);
  const first = await listSealed(pool, null);
  assert.ok(first);
  assert.equal(first.messages.length, PAGE_LIMIT);
  assert.equal(first.more, true);
  assert.equal(first.messages[0]!.sid, sid(PAGE_LIMIT + 1));
  const rest = await listSealed(pool, first.messages.at(-1)!.sid);
  assert.deepEqual(rest, { messages: [{ sid: sid(1), direction: "inbound", sealed: "AA", arrivedAt: rest!.messages[0]!.arrivedAt }], more: false });
  await admin.query("delete from app.messages where twilio_sid = $1", [sid(1)]);
  assert.equal((await listSealed(pool, null))!.more, false);
  assert.equal(await listSealed(pool, sid(999)), null);
});

const page = (messages: unknown[]) => async () => new Response(JSON.stringify({ messages, next_page_uri: null }), { status: 200 });
const listed = (n: number, date_sent: string | null) => ({
  sid: sid(n),
  from: "+15551234567",
  to: TWILIO.phoneNumber,
  body: "b",
  num_media: "0",
  direction: "inbound",
  status: "received",
  date_sent,
});

test("the catch-up stores a text with no sent date, and moves the mark to now by default", async () => {
  await admin.query("update app.inbound_sync set synced_through = now() - interval '2 hours'");
  const before = Date.now();
  assert.deepEqual(await catchUp(pool, TWILIO, page([listed(1, null)])), { checked: 1, stored: 1 });
  const mark = (await admin.query("select synced_through from app.inbound_sync")).rows[0].synced_through as Date;
  assert.ok(mark.getTime() >= before - 1000 && mark.getTime() <= Date.now() + 1000, mark.toISOString());
});

test("a text the catch-up finds already stored is skipped, even without an account key", async () => {
  await storeInbound(pool, text(1), null, "webhook");
  await admin.query("truncate app.account_key cascade");
  assert.deepEqual(await catchUp(pool, TWILIO, page([listed(1, "Mon, 21 Dec 2026 10:00:00 +0000")])), { checked: 1, stored: 0 });
});

test("the catch-up needs its mark row", async () => {
  await admin.query("delete from app.inbound_sync");
  try {
    await assert.rejects(catchUp(pool, TWILIO, page([])), { message: "app.inbound_sync has no row" });
  } finally {
    await admin.query("insert into app.inbound_sync (id, started_at, synced_through) values (1, '2026-01-01T00:00:00Z', now())");
  }
});

async function oneRun(fetchFn: Fetch) {
  const logs: unknown[] = [];
  const errors: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => logs.push(JSON.parse(line)));
  vi.spyOn(console, "error").mockImplementation((line: string) => errors.push(JSON.parse(line)));
  const scheduled = startCatchUp(pool, TWILIO, mediaHost(), fetchFn, recordPushes(), 3_600_000);
  scheduled.stop();
  return { logs, errors };
}

test("a scheduled run logs what the catch-up checked and stored, and logs media only when there was some", async () => {
  const mediaQuery = vi.spyOn(pool, "query") as unknown as { mock: { calls: unknown[][]; results: { value: Promise<{ rowCount: number }> }[] } };
  const run = await oneRun(page([listed(1, null)]));
  await vi.waitFor(() => assert.deepEqual(run.logs, [{ event: "catch_up_done", checked: 1, stored: 1 }]));
  // The media sync's one query found nothing; once it has answered and every step after it
  // has run, the run is over, and a media line would already be logged.
  await vi.waitFor(() => assert.ok(mediaQuery.mock.calls.some(([sql]) => String(sql).includes("twilio_media_cleared_at is null order by"))));
  const i = mediaQuery.mock.calls.findIndex(([sql]) => String(sql).includes("twilio_media_cleared_at is null order by"));
  assert.equal((await mediaQuery.mock.results[i]!.value).rowCount, 0);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(run.logs, [{ event: "catch_up_done", checked: 1, stored: 1 }]);
  assert.deepEqual(run.errors, []);
});

test("a scheduled run logs the media it cleared", async () => {
  await admin.query("insert into app.messages (twilio_sid, direction, sealed, received_via, arrived_at) values ($1, 'inbound', '\\x00', 'webhook', now())", [sid(7)]);
  const media = twilioMedia({ files: {} });
  const fetchFn: Fetch = (url, init) => (url.includes("/Messages.json?") ? page([])() : media.fetch(url, init));
  const run = await oneRun(fetchFn);
  await vi.waitFor(() =>
    assert.deepEqual(run.logs, [
      { event: "catch_up_done", checked: 0, stored: 0 },
      { event: "media_sync_done", cleared: 1, waiting: 0, failed: 0 },
    ]),
  );
});

test("a scheduled run whose catch-up fails logs it and still syncs media", async () => {
  await admin.query("insert into app.messages (twilio_sid, direction, sealed, received_via, arrived_at) values ($1, 'inbound', '\\x00', 'webhook', now())", [sid(8)]);
  const media = twilioMedia({ files: {} });
  const fetchFn: Fetch = (url, init) => (url.includes("/Messages.json?") ? Promise.resolve(new Response("{}", { status: 503 })) : media.fetch(url, init));
  const run = await oneRun(fetchFn);
  await vi.waitFor(() => assert.deepEqual(run.logs, [{ event: "media_sync_done", cleared: 1, waiting: 0, failed: 0 }]));
  assert.deepEqual(run.errors, [{ event: "catch_up_failed", message: "Twilio answered 503 to the Messages list" }]);
});

test("a scheduled run whose media sync can't start logs it", async () => {
  const run = await oneRun(page([]));
  await vi.waitFor(() => assert.equal(run.logs.length, 1));
  assert.deepEqual(run.errors, []);
  const broken = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 1 });
  let calls = 0;
  const realQuery = broken.query.bind(broken) as (...a: unknown[]) => Promise<unknown>;
  (broken as unknown as { query: unknown }).query = (...a: unknown[]) => {
    calls++;
    const sql = String(a[0]);
    if (sql.includes("twilio_media_cleared_at is null")) return Promise.reject(new Error("media query failed"));
    return realQuery(...a);
  };
  const errors: unknown[] = [];
  vi.mocked(console.error).mockImplementation((line: string) => errors.push(JSON.parse(line)));
  const scheduled = startCatchUp(broken, TWILIO, mediaHost(), page([]), recordPushes(), 3_600_000);
  scheduled.stop();
  try {
    await vi.waitFor(() => assert.deepEqual(errors, [{ event: "media_sync_failed", message: "media query failed" }]));
    assert.ok(calls > 0);
  } finally {
    await broken.end();
  }
});
