import type { IncomingMessage, ServerResponse } from "node:http";
import type pg from "pg";
import {
  assetLinks,
  endSession,
  finishLogin,
  finishRegistration,
  findSession,
  FLOW_TTL_MS,
  SESSION_TTL_MS,
  startLogin,
  startRegistration,
  type RelyingParty,
  type Session,
} from "./auth.js";
import { approve, DeviceError, hello, keyState, listDevices, prove, recover, reject, requireApprovedDevice, setUpAccount } from "./devices.js";
import { CallBook, isRingSeconds, MAX_RING_SECONDS, MIN_RING_SECONDS, ringbackWav, ringSeconds, saveRingSeconds } from "./calls.js";
import type { Config, TwilioConfig, VoiceConfig } from "./config.js";
import { KEYS_SCRIPT } from "./keysClient.js";
import { MESSAGES_SCRIPT } from "./messagesClient.js";
import { AUTH_SCRIPT, ENROLL_PAGE, homePage, LOGIN_PAGE, UNAUTHORIZED_PAGE } from "./pages.js";
import { TOKEN, type MediaHost } from "./mediaHost.js";
import { deleteSubscriptions, parseSubscription, ReachError, saveSubscription, SubscriptionError, type Pusher } from "./push.js";
import { PUSH_SCRIPT, SERVICE_WORKER_SCRIPT } from "./pushClient.js";
import {
  E164,
  listSealed,
  MAX_BODY_CHARS,
  MAX_FILES,
  MAX_FILES_BYTES,
  sealedMedia,
  sendAndStore,
  SENDABLE_TYPES,
  storeInbound,
  syncMessageMedia,
  type OutboundFile,
} from "./texts.js";
import { CALL_SID, endCall, MESSAGE_SID, SendError, signatureProblem, startCall, type Fetch } from "./twilio.js";
import { accessToken, answerTwiml, browsersOf, callerTwiml, CLIENT_FROM, HANG_UP, outboundTwiml, waitTwiml } from "./voice.js";
import { VOICE_SCRIPT } from "./voiceClient.js";

/** The statuses Twilio gives a call that is over. */
const CALL_ENDED = new Set(["completed", "busy", "no-answer", "failed", "canceled"]);

export const SESSION_COOKIE = "__Host-session";
export const FLOW_COOKIE = "__Host-auth-flow";
const BODY_LIMIT = 64 * 1024;
/** A text with files: 5 MB of files as base64url, plus the text and the JSON around it. */
const SEND_BODY_LIMIT = Math.ceil((MAX_FILES_BYTES * 4) / 3) + 64 * 1024;

/**
 * public: anyone may call it (health check and the sign-in ceremony itself).
 * session: needs a passkey session; without one the answer is 401.
 * twilio: Twilio's webhooks; no session, but the request must carry this app's Twilio
 *   signature, checked before anything else happens (403 otherwise).
 * link: files being sent, for Twilio to fetch; no session, only a random link that
 *   src/mediaHost.ts holds for a short time (404 otherwise).
 */
export type Access = "public" | "session" | "twilio" | "link";

interface Context {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly cookies: ReadonlyMap<string, string>;
  /** Set on every route whose access is "session". */
  readonly session: Session | null;
  /** The JSON body; `limit` bytes at most (64 KiB unless the route says otherwise). */
  body(limit?: number): Promise<Record<string, unknown>>;
}

export interface Route {
  readonly method: "GET" | "HEAD" | "POST";
  readonly path: string;
  readonly access: Access;
  handle(ctx: Context): Promise<void>;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Names the reason for a client that has to act on it; the message is for people. */
    readonly code?: string,
  ) {
    super(message);
  }
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return cookies;
}

export function cookie(name: string, value: string, maxAgeMs: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

export function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string | string[]> = {}): void {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    ...extra,
  });
  res.end(body);
}

export function json(res: ServerResponse, status: number, value: unknown, extra: Record<string, string | string[]> = {}): void {
  send(res, status, "application/json", JSON.stringify(value), extra);
}

const html = (res: ServerResponse, body: string): void => send(res, 200, "text/html; charset=utf-8", body);

async function readBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJson(req: IncomingMessage, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "content-type must be application/json");
  }
  const text = await readBody(req, limit);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function unauthorized(req: IncomingMessage, res: ServerResponse): void {
  if ((req.headers.accept ?? "").includes("text/html")) {
    send(res, 401, "text/html; charset=utf-8", UNAUTHORIZED_PAGE);
  } else {
    json(res, 401, { error: "Sign in needed" });
  }
}

export interface App {
  readonly routes: readonly Route[];
  handle(req: IncomingMessage, res: ServerResponse): void;
}

/** Twilio's webhooks post form fields. */
async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "content-type must be application/x-www-form-urlencoded");
  }
  return new URLSearchParams(await readBody(req));
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The files of a send request, checked against Twilio's MMS limits. */
function outboundFiles(media: unknown): OutboundFile[] {
  if (media === undefined) return [];
  if (!Array.isArray(media) || media.length > MAX_FILES) throw new HttpError(400, `Attach at most ${MAX_FILES} files`);
  let total = 0;
  const files = media.map((raw: unknown): OutboundFile => {
    const { contentType, data } = (raw ?? {}) as Record<string, unknown>;
    if (typeof contentType !== "string" || !SENDABLE_TYPES.has(contentType)) {
      throw new HttpError(400, "Only JPEG, PNG and GIF pictures can be sent");
    }
    // A length of 1 more than a multiple of 4 can't be base64url; Node would silently drop the last character.
    if (typeof data !== "string" || !BASE64URL.test(data) || data.length % 4 === 1) throw new HttpError(400, "A file's data must be base64url");
    const bytes = Buffer.from(data, "base64url");
    if (bytes.length === 0) throw new HttpError(400, "A file is empty");
    total += bytes.length;
    return { contentType, data: bytes };
  });
  if (total > MAX_FILES_BYTES) throw new HttpError(400, "Files may be 5 MB in all");
  return files;
}

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

/**
 * `fetchFn` is how the app reaches Twilio's API; `host` holds files being sent until Twilio
 * fetches them; `push` tells subscribed devices that something arrived. `voice` holds the
 * key that signs the browsers' calling passes and the Twilio Voice SDK's browser bundle.
 * `copyPasskeys` brings the unlock service's copy of the passkeys up to date.
 */
export function createApp(
  db: pg.Pool,
  rp: RelyingParty & Pick<Config, "ntfyOrigin">,
  twilio: TwilioConfig,
  fetchFn: Fetch,
  host: MediaHost,
  push: Pusher,
  voice: { readonly config: VoiceConfig; readonly sdk: string },
  copyPasskeys: () => Promise<void>,
): App {
  /** Twilio signs the URL as configured; the app's origin plus the path and query it was called with is that URL. */
  const signedForm = async (req: IncomingMessage): Promise<URLSearchParams> => {
    const params = await readForm(req);
    const problem = signatureProblem(twilio, rp.appOrigin + (req.url ?? ""), params, req.headers);
    if (problem !== null) {
      console.error(JSON.stringify({ event: "twilio_signature_rejected", reason: problem }));
      throw new HttpError(403, "not signed by Twilio");
    }
    return params;
  };

  const origin = rp.appOrigin;
  const ringback = ringbackWav();
  const calls = new CallBook({
    notify: (kind, call) => push.notify(kind, call),
    ringBrowsers: (id, from, seconds) => startCall(twilio, { to: browsersOf(id, from), url: `${origin}/twilio/voice/answer?call=${id}`, seconds }, fetchFn),
    end: (sid) => endCall(twilio, sid, fetchFn),
  });

  const callSid = (params: URLSearchParams): string => {
    const sid = params.get("CallSid") ?? "";
    if (!CALL_SID.test(sid)) throw new HttpError(400, "CallSid is missing or malformed");
    return sid;
  };

  /** Puts the leg that asks through to the caller, if it's the first to answer. */
  const answer = (res: ServerResponse, id: string, sid: string): void =>
    send(res, 200, "text/xml", calls.join(id, sid) ? answerTwiml(id, origin) : HANG_UP);

  const signedIn = (res: ServerResponse, sessionToken: string): void => {
    json(res, 200, { ok: true }, {
      "set-cookie": [cookie(SESSION_COOKIE, sessionToken, SESSION_TTL_MS), cookie(FLOW_COOKIE, "", 0)],
    });
  };

  const routes: Route[] = [
    {
      method: "GET",
      path: "/healthz",
      access: "public",
      async handle({ res }) {
        try {
          await db.query("select 1");
          send(res, 200, "text/plain", "ok");
        } catch (err) {
          console.error(JSON.stringify({ event: "healthz_db_error", message: String(err) }));
          send(res, 503, "text/plain", "database unavailable");
        }
      },
    },
    { method: "GET", path: "/.well-known/assetlinks.json", access: "public", handle: async ({ res }) => json(res, 200, assetLinks(rp)) },
    { method: "GET", path: "/login", access: "public", handle: async ({ res }) => html(res, LOGIN_PAGE) },
    { method: "GET", path: "/enroll", access: "public", handle: async ({ res }) => html(res, ENROLL_PAGE) },
    {
      method: "GET",
      path: "/auth.js",
      access: "public",
      handle: async ({ res }) => send(res, 200, "text/javascript; charset=utf-8", AUTH_SCRIPT),
    },
    {
      method: "POST",
      path: "/api/auth/register/options",
      access: "public",
      async handle({ res, body }) {
        const started = await startRegistration(db, rp, (await body()).token);
        if (!started.ok) {
          throw started.reason === "busy"
            ? new HttpError(429, "Too many passkey additions in progress for this link; try again in a few minutes")
            : new HttpError(403, "This enrollment link is invalid, used or expired");
        }
        json(res, 200, started.options, { "set-cookie": cookie(FLOW_COOKIE, started.flowToken, FLOW_TTL_MS) });
      },
    },
    {
      method: "POST",
      path: "/api/auth/register/verify",
      access: "public",
      async handle({ res, cookies, body }) {
        const { response, label } = await body();
        const done = await finishRegistration(db, rp, cookies.get(FLOW_COOKIE), response, label);
        if (done === null) throw new HttpError(400, "The passkey couldn't be added; open a new enrollment link");
        try {
          await copyPasskeys();
        } catch (err) {
          console.error(JSON.stringify({ event: "passkey_copy_failed", message: String(err) }));
          throw new HttpError(500, "The passkey was added and can sign in, but it can't unlock the server until the app has restarted", "passkey_not_copied");
        }
        signedIn(res, done.sessionToken);
      },
    },
    {
      method: "POST",
      path: "/api/auth/login/options",
      access: "public",
      async handle({ res }) {
        const started = await startLogin(db, rp);
        json(res, 200, started.options, { "set-cookie": cookie(FLOW_COOKIE, started.flowToken, FLOW_TTL_MS) });
      },
    },
    {
      method: "POST",
      path: "/api/auth/login/verify",
      access: "public",
      async handle({ res, cookies, body }) {
        const done = await finishLogin(db, rp, cookies.get(FLOW_COOKIE), (await body()).response);
        if (done === null) throw new HttpError(400, "Sign-in failed; try again");
        signedIn(res, done.sessionToken);
      },
    },
    {
      method: "POST",
      path: "/api/auth/logout",
      access: "session",
      async handle({ res, cookies }) {
        await endSession(db, cookies.get(SESSION_COOKIE));
        json(res, 200, { ok: true }, { "set-cookie": cookie(SESSION_COOKIE, "", 0) });
      },
    },
    {
      method: "GET",
      path: "/api/session",
      access: "session",
      handle: async ({ res, session }) => json(res, 200, { passkey: session?.label }),
    },
    {
      method: "GET",
      path: "/keys.js",
      access: "session",
      handle: async ({ res }) => send(res, 200, "text/javascript; charset=utf-8", KEYS_SCRIPT),
    },
    { method: "GET", path: "/api/keys", access: "session", handle: async ({ res, session }) => json(res, 200, await keyState(db, session!)) },
    { method: "GET", path: "/api/devices", access: "session", handle: async ({ res, session }) => json(res, 200, await listDevices(db, session!)) },
    ...(
      [
        ["/api/keys/setup", setUpAccount],
        ["/api/devices/hello", hello],
        ["/api/devices/prove", prove],
        ["/api/devices/approve", approve],
        ["/api/devices/recover", recover],
        ["/api/devices/reject", reject],
      ] as const
    ).map(
      ([path, step]): Route => ({
        method: "POST",
        path,
        access: "session",
        async handle({ res, session, body }) {
          json(res, 200, (await step(db, session!, await body())) ?? { ok: true });
        },
      }),
    ),
    {
      method: "GET",
      path: "/messages.js",
      access: "session",
      handle: async ({ res }) => send(res, 200, "text/javascript; charset=utf-8", MESSAGES_SCRIPT),
    },
    {
      // Stored texts, still sealed, newest first; ?before=<sid> for the next page.
      method: "GET",
      path: "/api/messages",
      access: "session",
      async handle({ req, res, session }) {
        await requireApprovedDevice(db, session!);
        const before = new URL(req.url ?? "/", "http://local").searchParams.get("before");
        if (before !== null && !MESSAGE_SID.test(before)) throw new HttpError(400, "before must be a message SID");
        const page = await listSealed(db, before);
        if (page === null) throw new HttpError(400, "before isn't a stored text");
        json(res, 200, page);
      },
    },
    {
      method: "POST",
      path: "/api/messages/send",
      access: "session",
      async handle({ res, session, body }) {
        await requireApprovedDevice(db, session!);
        const { to, body: text, media } = await body(SEND_BODY_LIMIT);
        if (typeof to !== "string" || !E164.test(to)) throw new HttpError(400, "to must be a number in E.164 form, such as +15551234567");
        if (to === twilio.phoneNumber) throw new HttpError(400, "That's this app's own number");
        const files = outboundFiles(media);
        // A picture may go without words; a text without pictures needs some.
        if (typeof text !== "string" || [...text].length > MAX_BODY_CHARS || (files.length === 0 && text.trim() === "")) {
          throw new HttpError(400, `The message must have 1 to ${MAX_BODY_CHARS} characters, or a picture`);
        }
        try {
          const sent = await sendAndStore(db, twilio, host, rp.appOrigin, { to, body: text, files }, fetchFn);
          console.log(JSON.stringify({ event: "twilio_text_sent", sid: sent.sid }));
          json(res, 200, { sid: sent.sid, arrivedAt: sent.arrivedAt.toISOString() });
        } catch (err) {
          if (!(err instanceof SendError)) throw err;
          console.error(JSON.stringify({ event: "twilio_text_refused", status: err.twilioStatus, code: err.code }));
          const code = err.code === null ? "" : ` (code ${err.code})`;
          // Only a 4xx is a refusal; after anything else, Twilio may have taken the text.
          if (err.twilioStatus >= 400 && err.twilioStatus < 500) {
            throw new HttpError(502, `Twilio didn't send it: ${err.message}${code}`, "not_sent");
          }
          throw new HttpError(502, `Twilio may or may not have sent it: ${err.message}${code}`);
        }
      },
    },
    {
      // One file of a stored text, still sealed: ?sid=<message sid>&n=<0-based number>.
      method: "GET",
      path: "/api/media",
      access: "session",
      async handle({ req, res, session }) {
        await requireApprovedDevice(db, session!);
        const query = new URL(req.url ?? "/", "http://local").searchParams;
        const sid = query.get("sid") ?? "";
        const n = query.get("n") ?? "";
        if (!MESSAGE_SID.test(sid) || !/^\d{1,4}$/.test(n)) throw new HttpError(400, "sid must be a message SID and n a file number");
        const sealed = await sealedMedia(db, sid, Number(n));
        if (sealed === null) throw new HttpError(404, "This file isn't stored yet", "not_stored_yet");
        json(res, 200, { sealed: sealed.toString("base64url") });
      },
    },
    ...(["GET", "HEAD"] as const).map(
      (method): Route => ({
        // A file being sent, for Twilio to fetch: the only plaintext this app ever serves,
        // reachable only by its random link and only while src/mediaHost.ts holds it.
        method,
        path: "/twilio/media",
        access: "link",
        async handle({ req, res }) {
          const token = new URL(req.url ?? "/", "http://local").searchParams.get("t") ?? "";
          const file = TOKEN.test(token) ? host.get(token) : undefined;
          if (file === undefined) {
            json(res, 404, { error: "not found" });
            return;
          }
          res.writeHead(200, {
            "content-type": file.contentType,
            "content-length": String(file.data.length),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          });
          res.end(method === "HEAD" ? undefined : file.data);
        },
      }),
    ),
    { method: "GET", path: "/", access: "session", handle: async ({ res, session }) => html(res, homePage(session?.label ?? "")) },
    {
      // The service worker that shows pushes. Public: browsers refetch it in the background,
      // when the session may have ended; it holds no data.
      method: "GET",
      path: "/sw.js",
      access: "public",
      handle: async ({ res }) => send(res, 200, "text/javascript; charset=utf-8", SERVICE_WORKER_SCRIPT),
    },
    {
      method: "GET",
      path: "/push.js",
      access: "session",
      handle: async ({ res }) => send(res, 200, "text/javascript; charset=utf-8", PUSH_SCRIPT),
    },
    {
      method: "GET",
      path: "/api/push/key",
      access: "session",
      async handle({ res, session }) {
        await requireApprovedDevice(db, session!);
        json(res, 200, { publicKey: push.publicKey });
      },
    },
    {
      // A PushSubscription's JSON; replaces this device's earlier one.
      method: "POST",
      path: "/api/push/subscribe",
      access: "session",
      async handle({ res, session, body }) {
        const device = await requireApprovedDevice(db, session!);
        let sub;
        try {
          sub = parseSubscription(await body(), rp.ntfyOrigin);
        } catch (err) {
          if (err instanceof SubscriptionError) throw new HttpError(400, err.message);
          throw err;
        }
        try {
          await push.checkReach(sub.endpoint);
        } catch (err) {
          if (!(err instanceof ReachError)) throw err;
          console.error(JSON.stringify({ event: "ntfy_unusable", message: err.message }));
          throw new HttpError(502, err.message);
        }
        await saveSubscription(db, device, sub);
        json(res, 200, { ok: true });
      },
    },
    {
      method: "POST",
      path: "/api/push/unsubscribe",
      access: "session",
      async handle({ res, session }) {
        await deleteSubscriptions(db, await requireApprovedDevice(db, session!));
        json(res, 200, { ok: true });
      },
    },
    {
      // Twilio's "A message comes in" webhook for this app's number.
      method: "POST",
      path: "/twilio/sms",
      access: "twilio",
      async handle({ req, res }) {
        const params = await signedForm(req);
        const sid = params.get("MessageSid") ?? "";
        if (params.get("AccountSid") !== twilio.accountSid || params.get("To") !== twilio.phoneNumber) {
          console.error(JSON.stringify({ event: "twilio_text_refused", reason: "not for this account and number" }));
          throw new HttpError(403, "not for this number");
        }
        if (!MESSAGE_SID.test(sid)) throw new HttpError(400, "MessageSid is missing or malformed");
        const numMedia = Number(params.get("NumMedia") ?? "0");
        const result = await storeInbound(
          db,
          {
            sid,
            from: params.get("From") ?? "",
            to: twilio.phoneNumber,
            body: params.get("Body") ?? "",
            numMedia: Number.isInteger(numMedia) && numMedia >= 0 ? numMedia : 0,
          },
          null,
          "webhook",
        );
        if (result === "no-account-key") {
          // Nothing can be sealed before encryption is set up; the catch-up stores it later.
          console.error(JSON.stringify({ event: "twilio_text_not_stored", sid, reason: "no account key yet" }));
          throw new HttpError(503, "encryption isn't set up yet");
        }
        console.log(JSON.stringify({ event: "twilio_text_received", sid, duplicate: result === "duplicate" }));
        if (numMedia > 0) {
          // The text is kept either way; files that fail here are retried by the media sync.
          try {
            await syncMessageMedia(db, twilio, host, { sid, direction: "inbound" }, fetchFn);
          } catch (err) {
            console.error(JSON.stringify({ event: "media_sync_failed", sid, message: err instanceof Error ? err.message : String(err) }));
          }
        }
        send(res, 200, "text/xml", EMPTY_TWIML);
        // After Twilio has its answer: a slow push service never delays the webhook.
        if (result === "stored") void push.notify("text");
      },
    },
    {
      method: "GET",
      path: "/voice-sdk.js",
      access: "session",
      handle: async ({ res }) => send(res, 200, "text/javascript; charset=utf-8", voice.sdk),
    },
    {
      method: "GET",
      path: "/voice.js",
      access: "session",
      handle: async ({ res }) => send(res, 200, "text/javascript; charset=utf-8", VOICE_SCRIPT),
    },
    {
      // A calling pass for this browser, valid for an hour; the page renews it before then.
      method: "GET",
      path: "/api/voice/token",
      access: "session",
      async handle({ res, session }) {
        await requireApprovedDevice(db, session!);
        json(res, 200, { token: accessToken(twilio, voice.config, new Date()) });
      },
    },
    {
      // What a phone that rings needs to know: who is calling, and whether it still rings.
      method: "GET",
      path: "/api/calls",
      access: "session",
      async handle({ req, res, session }) {
        await requireApprovedDevice(db, session!);
        const call = calls.view(new URL(req.url ?? "/", "http://local").searchParams.get("id") ?? "");
        if (call === null) throw new HttpError(404, "The server knows no such call", "no_such_call");
        json(res, 200, call);
      },
    },
    {
      method: "POST",
      path: "/api/calls/decline",
      access: "session",
      async handle({ res, session, body }) {
        await requireApprovedDevice(db, session!);
        const { id } = await body();
        if (typeof id !== "string") throw new HttpError(400, "id is missing");
        if (!calls.decline(id)) throw new HttpError(409, "The call isn't ringing any more");
        json(res, 200, { ok: true });
      },
    },
    {
      method: "GET",
      path: "/api/ring-time",
      access: "session",
      async handle({ res, session }) {
        await requireApprovedDevice(db, session!);
        json(res, 200, { seconds: await ringSeconds(db) });
      },
    },
    {
      method: "POST",
      path: "/api/ring-time",
      access: "session",
      async handle({ res, session, body }) {
        await requireApprovedDevice(db, session!);
        const { seconds } = await body();
        if (!isRingSeconds(seconds)) throw new HttpError(400, `The ring time must be ${MIN_RING_SECONDS} to ${MAX_RING_SECONDS} whole seconds`);
        await saveRingSeconds(db, seconds);
        json(res, 200, { ok: true });
      },
    },
    {
      // The TwiML App's Voice URL: an approved device is calling a number, or the phone is
      // answering the call it names.
      method: "POST",
      path: "/twilio/voice/outbound",
      access: "twilio",
      async handle({ req, res }) {
        const params = await signedForm(req);
        if (
          params.get("AccountSid") !== twilio.accountSid ||
          params.get("ApplicationSid") !== voice.config.twimlAppSid ||
          params.get("From") !== CLIENT_FROM
        ) {
          console.error(JSON.stringify({ event: "twilio_call_refused", reason: "not from this app" }));
          throw new HttpError(403, "not from this app");
        }
        const sid = callSid(params);
        const call = params.get("call");
        if (call !== null) return answer(res, call, sid);
        const to = params.get("To") ?? "";
        if (!E164.test(to) || to === twilio.phoneNumber) {
          console.error(JSON.stringify({ event: "twilio_call_refused", sid, reason: "not a number in E.164 form" }));
          throw new HttpError(400, "To must be another number in E.164 form");
        }
        console.log(JSON.stringify({ event: "twilio_call_outbound", sid }));
        send(res, 200, "text/xml", outboundTwiml(twilio.phoneNumber, to));
      },
    },
    {
      // The number's "A call comes in" webhook: ring every phone and open page.
      method: "POST",
      path: "/twilio/voice/inbound",
      access: "twilio",
      async handle({ req, res }) {
        const params = await signedForm(req);
        if (params.get("AccountSid") !== twilio.accountSid || params.get("To") !== twilio.phoneNumber) {
          console.error(JSON.stringify({ event: "twilio_call_refused", reason: "not for this account and number" }));
          throw new HttpError(403, "not for this number");
        }
        const sid = callSid(params);
        const seconds = await ringSeconds(db);
        console.log(JSON.stringify({ event: "twilio_call_inbound", sid }));
        const id = calls.incoming(sid, params.get("From") || "Unknown number", seconds);
        send(res, 200, "text/xml", id === null ? HANG_UP : callerTwiml(id, origin));
      },
    },
    {
      // The number's status callback: the caller's call is over. The only word Twilio's docs
      // promise of a caller who hangs up while still waiting.
      method: "POST",
      path: "/twilio/voice/status",
      access: "twilio",
      async handle({ req, res }) {
        const params = await signedForm(req);
        if (params.get("AccountSid") !== twilio.accountSid) throw new HttpError(403, "not for this account");
        const sid = callSid(params);
        if (CALL_ENDED.has(params.get("CallStatus") ?? "")) calls.callerLeft(sid);
        send(res, 204, "text/plain", "");
      },
    },
    {
      // A browser answered the call Twilio made to it.
      method: "POST",
      path: "/twilio/voice/answer",
      access: "twilio",
      async handle({ req, res }) {
        const params = await signedForm(req);
        if (params.get("AccountSid") !== twilio.accountSid || params.get("From") !== twilio.phoneNumber || !(params.get("To") ?? "").startsWith(CLIENT_FROM)) {
          console.error(JSON.stringify({ event: "twilio_call_refused", reason: "not this app's call to its browsers" }));
          throw new HttpError(403, "not this app's call");
        }
        answer(res, new URL(req.url ?? "/", "http://local").searchParams.get("call") ?? "", callSid(params));
      },
    },
    {
      // Who came into or left a call's conference.
      method: "POST",
      path: "/twilio/voice/conference",
      access: "twilio",
      async handle({ req, res }) {
        const params = await signedForm(req);
        if (params.get("AccountSid") !== twilio.accountSid) throw new HttpError(403, "not for this account");
        calls.conference(params.get("FriendlyName") ?? "", params.get("StatusCallbackEvent") ?? "", params.get("CallSid"));
        send(res, 204, "text/plain", "");
      },
    },
    {
      // What a waiting caller hears.
      method: "POST",
      path: "/twilio/voice/wait",
      access: "twilio",
      async handle({ req, res }) {
        const params = await signedForm(req);
        if (params.get("AccountSid") !== twilio.accountSid) throw new HttpError(403, "not for this account");
        calls.waiting(callSid(params));
        send(res, 200, "text/xml", waitTwiml(origin));
      },
    },
    {
      method: "GET",
      path: "/twilio/voice/ringback.wav",
      access: "public",
      handle: async ({ res }) => send(res, 200, "audio/wav", ringback),
    },
  ];

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    const route = routes.find((r) => r.method === req.method && r.path === path);
    const cookies = parseCookies(req.headers.cookie);
    let session: Session | null = null;
    // Anything not explicitly public or Twilio's, unknown paths included, needs a session
    // first, so a route added later is protected unless it says otherwise.
    if (route?.access !== "public" && route?.access !== "twilio" && route?.access !== "link") {
      session = await findSession(db, cookies.get(SESSION_COOKIE));
      if (session === null) {
        unauthorized(req, res);
        return;
      }
    }
    if (route === undefined) {
      json(res, 404, { error: "not found" });
      return;
    }
    // Cross-site request forgery: a POST must come from the app's own pages (GET and HEAD
    // change nothing). Twilio's webhooks carry no Origin; their signature is checked in
    // the route instead.
    if (route.access !== "twilio" && req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== rp.appOrigin) {
      json(res, 403, { error: "request from another site" });
      return;
    }
    await route.handle({ req, res, cookies, session, body: (limit) => readJson(req, limit) });
  }

  return {
    routes,
    handle(req, res) {
      dispatch(req, res).catch((err: unknown) => {
        if (err instanceof HttpError || err instanceof DeviceError) {
          const code = err instanceof HttpError ? err.code : undefined;
          if (!res.headersSent) json(res, err.status, { error: err.message, ...(code === undefined ? {} : { code }) });
          return;
        }
        console.error(JSON.stringify({ event: "request_error", message: String(err) }));
        if (!res.headersSent) json(res, 500, { error: "server error" });
      });
    },
  };
}
