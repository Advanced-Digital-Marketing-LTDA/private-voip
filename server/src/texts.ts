// Texts, sealed to the account public key the moment they arrive or are sent, so the
// database only ever holds ciphertext. Inbound ones come in two ways: Twilio's webhook,
// and a catch-up that lists from Twilio whatever arrived while this server was down.
// Outbound ones are sealed and stored once Twilio has accepted them.
import type pg from "pg";
import type { TwilioConfig } from "./config.js";
import { seal } from "./sealed.js";
import { listMessagesTo, sendText, type Fetch } from "./twilio.js";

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
    `insert into app.messages (twilio_sid, direction, sealed, arrived_at, received_via)
     values ($1, 'inbound', $2, coalesce($3::timestamptz, now()), $4)
     on conflict (twilio_sid) do nothing`,
    [text.sid, sealed, arrivedAt, via],
  );
  return inserted.rowCount === 1 ? "stored" : "duplicate";
}

/** Longest text body accepted for sending, in characters; Twilio's own limit. */
export const MAX_BODY_CHARS = 1600;
export const E164 = /^\+[1-9]\d{6,14}$/;

/**
 * Sends a text through Twilio, then seals the sent copy to the account key and stores it
 * as outbound. Nothing is stored if Twilio refuses it. Throws "no-account-key" first, so
 * nothing is sent that couldn't be kept.
 */
export async function sendAndStore(db: pg.Pool, config: TwilioConfig, to: string, body: string, fetchFn: Fetch): Promise<{ sid: string; arrivedAt: Date }> {
  const key = await db.query<{ public_key: Buffer }>("select public_key from app.account_key where id = 1");
  const publicKey = key.rows[0]?.public_key;
  if (publicKey === undefined) throw new Error("no account key yet, so a sent text couldn't be sealed");
  const sid = await sendText(config, to, body, fetchFn);
  const plaintext = Buffer.from(JSON.stringify({ v: 1, sid, from: config.phoneNumber, to, body, numMedia: 0 }), "utf8");
  const sealed = seal(publicKey, plaintext, "message", messageAad(sid, "outbound"));
  const stored = await db.query<{ arrived_at: Date }>(
    `insert into app.messages (twilio_sid, direction, sealed, arrived_at, received_via)
     values ($1, 'outbound', $2, now(), 'sent')
     returning arrived_at`,
    [sid, sealed],
  );
  const arrivedAt = stored.rows[0]?.arrived_at;
  if (arrivedAt === undefined) throw new Error("the sent text wasn't stored");
  return { sid, arrivedAt };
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

/** Runs the catch-up now and every few minutes; a run never starts while one is going. */
export function startCatchUp(db: pg.Pool, config: TwilioConfig, fetchFn: Fetch, everyMs = CATCH_UP_EVERY_MS): { stop(): void } {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const { checked, stored } = await catchUp(db, config, fetchFn);
      console.log(JSON.stringify({ event: "catch_up_done", checked, stored }));
    } catch (err) {
      console.error(JSON.stringify({ event: "catch_up_failed", message: err instanceof Error ? err.message : String(err) }));
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), everyMs);
  return { stop: () => clearInterval(timer) };
}
