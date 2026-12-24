// Twilio, both ways: checking that a webhook really came from Twilio, listing the
// texts Twilio holds for the catch-up, sending texts, and fetching and deleting the
// media Twilio keeps for a message.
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
export const CALL_SID = /^CA[0-9a-f]{32}$/;
export const MEDIA_SID = /^ME[0-9a-f]{32}$/;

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
  init: { method?: "GET" | "POST" | "DELETE"; headers: Record<string, string>; body?: string; signal?: AbortSignal },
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
 * Messages create permission. Each media URL is one file Twilio fetches and sends as MMS. Twilio answers 201 with the new message's SID; anything
 * else is a SendError.
 */
export async function sendText(config: TwilioConfig, to: string, body: string, mediaUrls: readonly string[], fetchFn: Fetch): Promise<string> {
  const form = new URLSearchParams({ From: config.phoneNumber, To: to });
  if (body !== "") form.set("Body", body);
  for (const url of mediaUrls) form.append("MediaUrl", url);
  const res = await fetchFn(`${API}/2010-04-01/Accounts/${config.accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${basic(config)}`,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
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

/** Posts to the Calls API with the restricted API key, which needs the Calls create and update permissions. */
const CALLS_TIMEOUT_MS = 10_000;

async function postCalls(config: TwilioConfig, path: string, form: Record<string, string>, fetchFn: Fetch): Promise<Response> {
  return fetchFn(`${API}/2010-04-01/Accounts/${config.accountSid}/Calls${path}.json`, {
    method: "POST",
    headers: { authorization: `Basic ${basic(config)}`, accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    // Someone waits on the line for this.
    signal: AbortSignal.timeout(CALLS_TIMEOUT_MS),
  });
}

/** What an error says when Twilio's refusal holds no code, or nothing that can be read. */
const NO_CODE = ", with no error code";

/** Twilio's own code and message, if its refusal holds them. */
async function refusal(res: Response): Promise<{ code: number | null; message: string }> {
  const { code, message } = (await res.json().catch(() => ({}))) as { code?: unknown; message?: unknown };
  return { code: typeof code === "number" ? code : null, message: typeof message === "string" ? message : "" };
}

/** Calls `to` from this app's number for `seconds`; Twilio asks `url` what to do once it's answered. Answers with the call's SID. */
export async function startCall(config: TwilioConfig, call: { to: string; url: string; seconds: number }, fetchFn: Fetch): Promise<string> {
  const form = { To: call.to, From: config.phoneNumber, Url: call.url, Method: "POST", Timeout: String(call.seconds) };
  const res = await postCalls(config, "", form, fetchFn);
  // Twilio's words can repeat `to`, which holds the caller's number; its code can't.
  if (res.status !== 201) {
    const { code } = await refusal(res);
    throw new Error(`Twilio answered ${res.status} to starting a call` + (code === null ? NO_CODE : `: error ${code}`));
  }
  const { sid } = (await res.json()) as { sid?: unknown };
  if (typeof sid !== "string" || !CALL_SID.test(sid)) throw new Error("Twilio started a call but gave no call SID");
  return sid;
}

/** Twilio's error for a call that isn't going on any more. */
const CALL_NOT_IN_PROGRESS = 21220;

/** Hangs up. A call that is already over is what was asked for. */
export async function endCall(config: TwilioConfig, sid: string, fetchFn: Fetch): Promise<void> {
  const res = await postCalls(config, `/${sid}`, { Status: "completed" }, fetchFn);
  if (res.status === 200) return;
  const { code, message } = await refusal(res);
  if (code !== CALL_NOT_IN_PROGRESS) throw new Error(`Twilio answered ${res.status} to hanging up` + (code === null ? NO_CODE : `: ${code} ${message}`));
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

const messagePath = (config: TwilioConfig, messageSid: string) => `${API}/2010-04-01/Accounts/${config.accountSid}/Messages/${messageSid}`;

/** A message's status, such as "queued" or "delivered". Needs the Messages read permission. */
export async function messageStatus(config: TwilioConfig, messageSid: string, fetchFn: Fetch): Promise<string> {
  const res = await fetchFn(`${messagePath(config, messageSid)}.json`, { headers: { authorization: `Basic ${basic(config)}`, accept: "application/json" } });
  if (res.status !== 200) throw new Error(`Twilio answered ${res.status} to the message status`);
  const data = (await res.json()) as { status?: unknown };
  if (typeof data.status !== "string") throw new Error("Twilio's message had no status");
  return data.status;
}

/** One file Twilio keeps for a message. */
export interface ListedMedia {
  readonly sid: string;
  readonly contentType: string;
}

/** Twilio allows at most 10 files on a message; one page of 100 holds them all. */
const MEDIA_PAGE_SIZE = 100;

/** The files Twilio still keeps for a message. Needs the Messages media list permission. */
export async function listMedia(config: TwilioConfig, messageSid: string, fetchFn: Fetch): Promise<ListedMedia[]> {
  const res = await fetchFn(`${messagePath(config, messageSid)}/Media.json?PageSize=${MEDIA_PAGE_SIZE}`, {
    headers: { authorization: `Basic ${basic(config)}`, accept: "application/json" },
  });
  if (res.status !== 200) throw new Error(`Twilio answered ${res.status} to the media list`);
  const data = (await res.json()) as { media_list?: unknown; next_page_uri?: unknown };
  if (!Array.isArray(data.media_list)) throw new Error("Twilio's media list had no media_list array");
  if (typeof data.next_page_uri === "string" && data.next_page_uri !== "") throw new Error("Twilio listed more media than one page holds");
  return data.media_list.map((raw: unknown) => {
    const m = (raw ?? {}) as Record<string, unknown>;
    if (typeof m.sid !== "string" || !MEDIA_SID.test(m.sid) || typeof m.content_type !== "string" || !CONTENT_TYPE.test(m.content_type)) {
      throw new Error("Twilio's media list held a file this app can't read");
    }
    return { sid: m.sid, contentType: m.content_type.toLowerCase() };
  });
}

/** type/subtype, as a content type is written; parameters such as charset aren't kept. */
export const CONTENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;

/** Twilio takes at most 5 MB per message; anything far past that isn't a real file. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

/** One file's bytes. Holds plaintext: never log it or store it as it is. Needs the Messages media read permission. */
export async function fetchMedia(config: TwilioConfig, messageSid: string, mediaSid: string, fetchFn: Fetch): Promise<Buffer> {
  // Twilio may answer with a redirect to where it stores the file; fetch follows it and
  // drops the Authorization header when the redirect leaves api.twilio.com.
  const res = await fetchFn(`${messagePath(config, messageSid)}/Media/${mediaSid}`, { headers: { authorization: `Basic ${basic(config)}` } });
  if (res.status !== 200) throw new Error(`Twilio answered ${res.status} to the media file`);
  const tooLarge = "Twilio's media file is larger than this app accepts";
  if (Number(res.headers.get("content-length") ?? "0") > MAX_MEDIA_BYTES) {
    await res.body?.cancel();
    throw new Error(tooLarge);
  }
  // Read chunk by chunk and stop at the limit, whatever content-length said (or didn't).
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (reader === undefined) throw new Error("Twilio's media file had no body");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_MEDIA_BYTES) {
      await reader.cancel();
      throw new Error(tooLarge);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Deletes one file from Twilio; one that's already gone counts as deleted. Needs the Messages media delete permission. */
export async function deleteMedia(config: TwilioConfig, messageSid: string, mediaSid: string, fetchFn: Fetch): Promise<void> {
  const res = await fetchFn(`${messagePath(config, messageSid)}/Media/${mediaSid}.json`, {
    method: "DELETE",
    headers: { authorization: `Basic ${basic(config)}`, accept: "application/json" },
  });
  if (res.status !== 204 && res.status !== 404) throw new Error(`Twilio answered ${res.status} to deleting a media file`);
}
