// Twilio, both ways: checking that a webhook really came from Twilio, listing the
// texts Twilio holds for the catch-up, and sending texts.
//
// Webhook signatures (Twilio "Sign webhooks with shared keys" and "Webhooks security",
// both updated Nov 18, 2026): Twilio names the key and algorithm in
// X-Twilio-Webhooks-Signature-Settings ("key=<id>,algorithm=<alg>") and puts the
// signature in X-Twilio-Signature. The signed string is the full webhook URL followed by
// every POST parameter, sorted by name, as name then value with nothing between. The
// signature is HMAC-SHA256 of that string with the shared key secret, in base64. This is
// the same construction as getExpectedTwilioSignature in the twilio npm package 6.4.0.
//
// Only this app's own shared key with HMAC_SHA256 is accepted. A request signed with the
// account auth token has no settings header and is refused: this server never holds the
// auth token.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { TwilioConfig } from "./config.js";

const ALGORITHM = "HMAC_SHA256";
const API = "https://api.twilio.com";
const PAGE_SIZE = 100;
/** A ceiling on pages per catch-up, so a bad next-page link can't loop forever. */
export const MAX_PAGES = 100;
export const MESSAGE_SID = /^(SM|MM)[0-9a-f]{32}$/;

/**
 * Twilio's libraries sort with JavaScript's default order: by UTF-16 code unit, not by
 * locale. A locale order would put "a" before "B" and break signatures on such names.
 */
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** The base64 signature Twilio sends for this URL and these parameters. */
export function expectedSignature(secret: string, url: string, params: URLSearchParams): string {
  const values = new Map<string, Set<string>>();
  for (const [name, value] of params) {
    const set = values.get(name) ?? new Set<string>();
    set.add(value);
    values.set(name, set);
  }
  let data = url;
  for (const name of [...values.keys()].sort(byCodeUnit)) {
    for (const value of [...(values.get(name) ?? [])].sort(byCodeUnit)) data += name + value;
  }
  return createHmac("sha256", secret).update(Buffer.from(data, "utf8")).digest("base64");
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? undefined : value;
}

function settings(value: string): Map<string, string> {
  const parts = new Map<string, string>();
  for (const part of value.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) parts.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return parts;
}

/** Null when the request is signed by this app's shared key; otherwise why not. */
export function signatureProblem(
  config: Pick<TwilioConfig, "webhookKeyId" | "webhookKeySecret">,
  url: string,
  params: URLSearchParams,
  headers: IncomingHttpHeaders,
): string | null {
  const settingsHeader = header(headers, "x-twilio-webhooks-signature-settings");
  if (settingsHeader === undefined) return "not signed with a shared key";
  const parts = settings(settingsHeader);
  if (parts.get("key") !== config.webhookKeyId) return "signed with another key";
  if (parts.get("algorithm") !== ALGORITHM) return "signed with another algorithm";
  const signature = header(headers, "x-twilio-signature");
  if (signature === undefined) return "no signature";
  const expected = Buffer.from(expectedSignature(config.webhookKeySecret, url, params));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "signature doesn't match";
  return null;
}

/** A text as Twilio lists it. Holds plaintext: never log it or store it as it is. */
export interface ListedMessage {
  readonly sid: string;
  readonly from: string;
  readonly to: string;
  readonly body: string;
  readonly numMedia: number;
  readonly direction: string;
  readonly status: string;
  readonly dateSent: Date | null;
}

export type Fetch = (
  url: string,
  init: { method?: "GET" | "POST"; headers: Record<string, string>; body?: string },
) => Promise<Response>;

function listed(raw: unknown): ListedMessage | null {
  if (raw === null || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const { sid, from, to, body, direction, status } = m;
  if (typeof sid !== "string" || !MESSAGE_SID.test(sid)) return null;
  if (typeof from !== "string" || typeof to !== "string" || typeof direction !== "string" || typeof status !== "string") return null;
  const numMedia = Number(m.num_media ?? 0);
  const sent = typeof m.date_sent === "string" ? new Date(m.date_sent) : null;
  return {
    sid,
    from,
    to,
    body: typeof body === "string" ? body : "",
    numMedia: Number.isInteger(numMedia) && numMedia >= 0 ? numMedia : 0,
    direction,
    status,
    dateSent: sent !== null && !Number.isNaN(sent.getTime()) ? sent : null,
  };
}

/** YYYY-MM-DD in UTC; Twilio's DateSent filter works by whole days. */
const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Every text sent to this app's number on or after `since`'s day, page by page, using the
 * restricted API key. Throws on any answer but 200, so a catch-up that didn't see
 * everything never counts as done.
 */
export async function* listMessagesTo(config: TwilioConfig, since: Date, fetchFn: Fetch): AsyncGenerator<ListedMessage> {
  const listPath = `/2010-04-01/Accounts/${config.accountSid}/Messages.json?`;
  const query = new URLSearchParams({ To: config.phoneNumber, "DateSent>": day(since), PageSize: String(PAGE_SIZE) });
  const credentials = basic(config);
  let path: string | null = listPath + query.toString();
  let pages = 0;
  while (path !== null) {
    if (pages === MAX_PAGES) throw new Error(`Twilio listed more than ${MAX_PAGES} pages`);
    pages++;
    // The next-page link comes from Twilio's answer; only ever follow it on Twilio's own
    // host and this account's Messages list, so the key is never sent anywhere else.
    if (!path.startsWith(listPath)) throw new Error("Twilio's next page link points somewhere unexpected");
    const page = await fetchPage(fetchFn, API + path, `Basic ${credentials}`);
    yield* page.messages;
    path = page.next;
  }
}

function basic(config: TwilioConfig): string {
  return Buffer.from(`${config.apiKeySid}:${config.apiKeySecret}`).toString("base64");
}

/** Twilio didn't accept a text. Its code and message say why; they never hold the body. */
export class SendError extends Error {
  constructor(
    readonly twilioStatus: number,
    readonly code: number | null,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Sends one text from this app's number with the restricted API key, which needs the
 * Messages create permission. Twilio answers 201 with the new message's SID; anything
 * else is a SendError.
 */
export async function sendText(config: TwilioConfig, to: string, body: string, fetchFn: Fetch): Promise<string> {
  const res = await fetchFn(`${API}/2010-04-01/Accounts/${config.accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${basic(config)}`,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ From: config.phoneNumber, To: to, Body: body }).toString(),
  });
  const data = (await res.json().catch(() => ({}))) as { sid?: unknown; code?: unknown; message?: unknown };
  if (res.status !== 201) {
    const code = typeof data.code === "number" ? data.code : null;
    const message = typeof data.message === "string" ? data.message : `Twilio answered ${res.status}`;
    throw new SendError(res.status, code, message);
  }
  if (typeof data.sid !== "string" || !MESSAGE_SID.test(data.sid)) {
    throw new SendError(res.status, null, "Twilio accepted the text but gave no message SID");
  }
  return data.sid;
}

async function fetchPage(fetchFn: Fetch, url: string, authorization: string): Promise<{ messages: ListedMessage[]; next: string | null }> {
  const res = await fetchFn(url, { headers: { authorization, accept: "application/json" } });
  if (res.status !== 200) throw new Error(`Twilio answered ${res.status} to the Messages list`);
  const data = (await res.json()) as { messages?: unknown; next_page_uri?: unknown };
  if (!Array.isArray(data.messages)) throw new Error("Twilio's Messages list had no messages array");
  const messages = data.messages.map((raw) => {
    const m = listed(raw);
    if (m === null) throw new Error("Twilio's Messages list held a message this app can't read");
    return m;
  });
  const next = typeof data.next_page_uri === "string" && data.next_page_uri !== "" ? data.next_page_uri : null;
  return { messages, next };
}
