// Texts, sealed to the account public key the moment they arrive or are sent, so the
// database only ever holds ciphertext. Inbound ones come in two ways: Twilio's webhook,
// and a catch-up that lists from Twilio whatever arrived while this server was down.
// Outbound ones are sealed and stored once Twilio has accepted them.
//
// Pictures and other files (MMS) are sealed the same way, one box per file. Twilio keeps
// its own copy of every file, inbound and sent; syncMedia downloads and seals inbound
// files, then deletes every file from Twilio.
import type pg from "pg";
import type { TwilioConfig } from "./config.js";
import type { MediaHost } from "./mediaHost.js";
import type { Pusher } from "./push.js";
import { seal } from "./sealed.js";
import { deleteMedia, fetchMedia, listMedia, listMessagesTo, messageStatus, sendText, type Fetch } from "./twilio.js";

/** Holds plaintext: never log it. */
export interface InboundText {
  readonly sid: string;
  readonly from: string;
  readonly to: string;
  readonly body: string;
  readonly numMedia: number;
}

export type StoreResult = "stored" | "duplicate" | "no-account-key";

/** What a device opens: the sealed JSON, with "<sid>|inbound" as associated data. */
export const messageAad = (sid: string, direction: "inbound" | "outbound"): Buffer => Buffer.from(`${sid}|${direction}`);

/**
 * Seals and stores one text, once. A text Twilio sends twice (a webhook retry, or the
 * catch-up finding one the webhook already stored) keeps its first copy.
 * `arrivedAt` null means now, by the database clock.
 */
export async function storeInbound(db: pg.Pool, text: InboundText, arrivedAt: Date | null, via: "webhook" | "catch-up"): Promise<StoreResult> {
  const key = await db.query<{ public_key: Buffer }>("select public_key from app.account_key where id = 1");
  const publicKey = key.rows[0]?.public_key;
  if (publicKey === undefined) return "no-account-key";
  const plaintext = Buffer.from(
    JSON.stringify({ v: 1, sid: text.sid, from: text.from, to: text.to, body: text.body, numMedia: text.numMedia }),
    "utf8",
  );
  const sealed = seal(publicKey, plaintext, "message", messageAad(text.sid, "inbound"));
  const inserted = await db.query(
    `insert into app.messages (twilio_sid, direction, sealed, arrived_at, received_via, twilio_media_cleared_at)
     values ($1, 'inbound', $2, coalesce($3::timestamptz, now()), $4, case when $5 then now() end)
     on conflict (twilio_sid) do nothing`,
    [text.sid, sealed, arrivedAt, via, text.numMedia === 0],
  );
  return inserted.rowCount === 1 ? "stored" : "duplicate";
}

/** Longest text body accepted for sending, in characters; Twilio's own limit. */
export const MAX_BODY_CHARS = 1600;
export const E164 = /^\+[1-9]\d{6,14}$/;
/** Twilio's limits for MMS: at most 10 files, 5 MB in all, for these fully supported types. */
export const MAX_FILES = 10;
export const MAX_FILES_BYTES = 5 * 1024 * 1024;
export const SENDABLE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif"]);

/** Holds plaintext: never log it. */
export interface OutboundFile {
  readonly contentType: string;
  readonly data: Buffer;
}

/** What a device opens for file n of a text: the box of mediaPlaintext, with "<sid>|<n>" as associated data. */
export const mediaAad = (messageSid: string, n: number): Buffer => Buffer.from(`${messageSid}|${n}`);

/** One byte for the content type's length, the content type, then the file. */
export function mediaPlaintext(contentType: string, data: Buffer): Buffer {
  const type = Buffer.from(contentType, "ascii");
  if (type.length === 0 || type.length > 255) throw new Error("content type is empty or too long");
  return Buffer.concat([Buffer.from([type.length]), type, data]);
}

async function accountPublicKey(db: pg.Pool | pg.PoolClient): Promise<Buffer | undefined> {
  const key = await db.query<{ public_key: Buffer }>("select public_key from app.account_key where id = 1");
  return key.rows[0]?.public_key;
}

/**
 * Sends a text, with any files, through Twilio, then seals the sent copy and each file to
 * the account key and stores them as outbound. Nothing is stored if Twilio refuses it.
 * Throws "no-account-key" first, so nothing is sent that couldn't be kept. Files wait in
 * `host` for Twilio to fetch them from `appOrigin`.
 */
export async function sendAndStore(
  db: pg.Pool,
  config: TwilioConfig,
  host: MediaHost,
  appOrigin: string,
  message: { to: string; body: string; files: readonly OutboundFile[] },
  fetchFn: Fetch,
): Promise<{ sid: string; arrivedAt: Date }> {
  const publicKey = await accountPublicKey(db);
  if (publicKey === undefined) throw new Error("no account key yet, so a sent text couldn't be sealed");
  const { to, body, files } = message;
  const tokens = host.add(files);
  let sid: string;
  try {
    sid = await sendText(config, to, body, tokens.map((t) => `${appOrigin}/twilio/media?t=${t}`), fetchFn);
  } catch (err) {
    host.drop(tokens);
    throw err;
  }
  host.attach(tokens, sid);
  const plaintext = Buffer.from(JSON.stringify({ v: 1, sid, from: config.phoneNumber, to, body, numMedia: files.length }), "utf8");
  const sealed = seal(publicKey, plaintext, "message", messageAad(sid, "outbound"));
  const client = await db.connect();
  try {
    await client.query("begin");
    const stored = await client.query<{ arrived_at: Date }>(
      `insert into app.messages (twilio_sid, direction, sealed, arrived_at, received_via, twilio_media_cleared_at)
       values ($1, 'outbound', $2, now(), 'sent', case when $3 then now() end)
       returning arrived_at`,
      [sid, sealed, files.length === 0],
    );
    for (const [n, file] of files.entries()) {
      const box = seal(publicKey, mediaPlaintext(file.contentType, file.data), "media", mediaAad(sid, n));
      await client.query("insert into app.media (message_sid, n, sealed) values ($1, $2, $3)", [sid, n, box]);
    }
    await client.query("commit");
    const arrivedAt = stored.rows[0]?.arrived_at;
    if (arrivedAt === undefined) throw new Error("the sent text wasn't stored");
    return { sid, arrivedAt };
  } catch (err) {
    await client.query("rollback").catch(() => {});
    // Not stored, so it can't be shown or synced: end the links now rather than at expiry.
    host.release(sid);
    throw err;
  } finally {
    client.release();
  }
}

/** One sealed file of a stored text, or null when it isn't stored (yet). */
export async function sealedMedia(db: pg.Pool, messageSid: string, n: number): Promise<Buffer | null> {
  const r = await db.query<{ sealed: Buffer }>("select sealed from app.media where message_sid = $1 and n = $2", [messageSid, n]);
  return r.rows[0]?.sealed ?? null;
}

/** Twilio is done with a sent text in these states, so its files can go. */
const FINISHED = new Set(["sent", "delivered", "undelivered", "failed", "read", "canceled"]);

/**
 * Makes Twilio hold no media for this text. Inbound: each file Twilio lists is downloaded,
 * sealed and stored (once, by its Twilio id), then deleted from Twilio. Sent: once Twilio
 * has finished with the text, its files are deleted from Twilio and the links serving
 * them end. Returns true once nothing is left on Twilio.
 */
export async function syncMessageMedia(
  db: pg.Pool,
  config: TwilioConfig,
  host: MediaHost,
  message: { sid: string; direction: "inbound" | "outbound" },
  fetchFn: Fetch,
): Promise<boolean> {
  const { sid, direction } = message;
  if (direction === "outbound") {
    if (!FINISHED.has(await messageStatus(config, sid, fetchFn))) return false;
    host.release(sid);
  }
  const publicKey = direction === "inbound" ? await accountPublicKey(db) : undefined;
  if (direction === "inbound" && publicKey === undefined) throw new Error("no account key yet, so media can't be sealed");
  for (const media of await listMedia(config, sid, fetchFn)) {
    if (publicKey !== undefined) {
      const known = await db.query("select 1 from app.media where twilio_media_sid = $1", [media.sid]);
      if (known.rowCount === 0) {
        const data = await fetchMedia(config, sid, media.sid, fetchFn);
        // The next free number. A second run racing for the same one is refused by the
        // primary key (or the Twilio id) and simply tries again next time.
        const next = await db.query<{ n: number }>("select coalesce(max(n) + 1, 0)::int as n from app.media where message_sid = $1", [sid]);
        const n = next.rows[0]?.n ?? 0;
        const box = seal(publicKey, mediaPlaintext(media.contentType, data), "media", mediaAad(sid, n));
        await db.query("insert into app.media (message_sid, n, twilio_media_sid, sealed) values ($1, $2, $3, $4)", [sid, n, media.sid, box]);
      }
    }
    await deleteMedia(config, sid, media.sid, fetchFn);
  }
  await db.query("update app.messages set twilio_media_cleared_at = now() where twilio_sid = $1", [sid]);
  return true;
}
/** One stored text as a device receives it: still sealed. */
export interface SealedMessage {
  readonly sid: string;
  readonly direction: "inbound" | "outbound";
  readonly sealed: string;
  readonly arrivedAt: string;
}

export const PAGE_LIMIT = 100;

/**
 * Stored texts, newest first, PAGE_LIMIT at a time. `before` is the SID of the last text
 * of the previous page; null when it isn't a stored text.
 */
export async function listSealed(db: pg.Pool, before: string | null): Promise<{ messages: SealedMessage[]; more: boolean } | null> {
  if (before !== null) {
    const known = await db.query("select 1 from app.messages where twilio_sid = $1", [before]);
    if (known.rowCount === 0) return null;
  }
  const rows = await db.query<{ twilio_sid: string; direction: "inbound" | "outbound"; sealed: Buffer; arrived_at: Date }>(
    `select twilio_sid, direction, sealed, arrived_at from app.messages
      where $1::text is null
         or (arrived_at, twilio_sid) < (select arrived_at, twilio_sid from app.messages where twilio_sid = $1)
      order by arrived_at desc, twilio_sid desc
      limit $2`,
    [before, PAGE_LIMIT + 1],
  );
  const messages = rows.rows.slice(0, PAGE_LIMIT).map((r) => ({
    sid: r.twilio_sid,
    direction: r.direction,
    sealed: r.sealed.toString("base64url"),
    arrivedAt: r.arrived_at.toISOString(),
  }));
  return { messages, more: rows.rows.length > PAGE_LIMIT };
}

/** How far back before the last finished catch-up to look again, for texts Twilio was still receiving. */
/**
 * Every stored text whose media may still be on Twilio, oldest first. One that fails is
 * logged and tried again on the next run; it never holds up the others.
 */
export async function syncMedia(db: pg.Pool, config: TwilioConfig, host: MediaHost, fetchFn: Fetch): Promise<{ cleared: number; waiting: number; failed: number }> {
  const pending = await db.query<{ twilio_sid: string; direction: "inbound" | "outbound" }>(
    "select twilio_sid, direction from app.messages where twilio_media_cleared_at is null order by arrived_at, twilio_sid",
  );
  const counts = { cleared: 0, waiting: 0, failed: 0 };
  for (const row of pending.rows) {
    try {
      const done = await syncMessageMedia(db, config, host, { sid: row.twilio_sid, direction: row.direction }, fetchFn);
      counts[done ? "cleared" : "waiting"]++;
    } catch (err) {
      counts.failed++;
      console.error(JSON.stringify({ event: "media_sync_failed", sid: row.twilio_sid, message: err instanceof Error ? err.message : String(err) }));
    }
  }
  return counts;
}

export const OVERLAP_MS = 24 * 60 * 60 * 1000;
export const CATCH_UP_EVERY_MS = 5 * 60 * 1000;

/**
 * Lists the texts Twilio received for this number since the last finished catch-up
 * (less an overlap, but never from before the app started receiving texts) and stores
 * any that aren't here yet. The mark only moves once every
 * page was read and every text stored, so a run that fails part way is simply redone.
 */
export async function catchUp(
  db: pg.Pool,
  config: TwilioConfig,
  fetchFn: Fetch,
  now: () => Date = () => new Date(),
): Promise<{ checked: number; stored: number }> {
  const startedAt = now();
  const mark = await db.query<{ started_at: Date; synced_through: Date }>(
    "select started_at, synced_through from app.inbound_sync where id = 1",
  );
  const row = mark.rows[0];
  if (row === undefined) throw new Error("app.inbound_sync has no row");
  const { started_at: receivingSince, synced_through: syncedThrough } = row;
  let checked = 0;
  let stored = 0;
  for await (const m of listMessagesTo(config, new Date(syncedThrough.getTime() - OVERLAP_MS), fetchFn)) {
    checked++;
    if (m.direction !== "inbound" || m.status !== "received" || m.to !== config.phoneNumber) continue;
    // Texts from before this app received any are not "missed while down".
    if (m.dateSent !== null && m.dateSent < receivingSince) continue;
    const known = await db.query("select 1 from app.messages where twilio_sid = $1", [m.sid]);
    if (known.rowCount !== 0) continue;
    const result = await storeInbound(db, m, m.dateSent, "catch-up");
    if (result === "no-account-key") throw new Error("no account key yet, so texts can't be sealed");
    if (result === "stored") stored++;
  }
  await db.query("update app.inbound_sync set synced_through = greatest(synced_through, $1) where id = 1", [startedAt]);
  return { checked, stored };
}

/**
 * Runs the catch-up, then the media sync, now and every few minutes; a run never starts
 * while one is going. A run that stores texts sends one "text" push, even if it fails later.
 */
export function startCatchUp(
  db: pg.Pool,
  config: TwilioConfig,
  host: MediaHost,
  fetchFn: Fetch,
  push: Pick<Pusher, "notify">,
  everyMs = CATCH_UP_EVERY_MS,
): { stop(): void } {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      // Database time, so the check below compares like with like.
      const since = (await db.query<{ t: Date }>("select now() as t")).rows[0]?.t;
      try {
        const { checked, stored } = await catchUp(db, config, fetchFn);
        console.log(JSON.stringify({ event: "catch_up_done", checked, stored }));
      } finally {
        // Texts stored before a run fails part way are kept and won't count as new next time,
        // so the push goes out for whatever this run stored, finished or not.
        const fresh = await db.query("select 1 from app.messages where received_via = 'catch-up' and created_at >= $1 limit 1", [since]);
        if (fresh.rowCount === 1) void push.notify("text");
      }
    } catch (err) {
      console.error(JSON.stringify({ event: "catch_up_failed", message: err instanceof Error ? err.message : String(err) }));
    }
    try {
      const counts = await syncMedia(db, config, host, fetchFn);
      if (counts.cleared + counts.waiting + counts.failed > 0) console.log(JSON.stringify({ event: "media_sync_done", ...counts }));
    } catch (err) {
      console.error(JSON.stringify({ event: "media_sync_failed", message: err instanceof Error ? err.message : String(err) }));
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), everyMs);
  return { stop: () => clearInterval(timer) };
}
