import type { IncomingMessage, ServerResponse } from "node:http";
import type pg from "pg";
import {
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
import type { TwilioConfig } from "./config.js";
import { KEYS_SCRIPT } from "./keysClient.js";
import { MESSAGES_SCRIPT } from "./messagesClient.js";
import { AUTH_SCRIPT, ENROLL_PAGE, homePage, LOGIN_PAGE, UNAUTHORIZED_PAGE } from "./pages.js";
import { E164, listSealed, MAX_BODY_CHARS, sendAndStore, storeInbound } from "./texts.js";
import { MESSAGE_SID, SendError, signatureProblem, type Fetch } from "./twilio.js";

export const SESSION_COOKIE = "__Host-session";
export const FLOW_COOKIE = "__Host-auth-flow";
const BODY_LIMIT = 64 * 1024;

/**
 * public: anyone may call it (health check and the sign-in ceremony itself).
 * session: needs a passkey session; without one the answer is 401.
 * twilio: Twilio's webhooks; no session, but the request must carry this app's Twilio
 *   signature, checked before anything else happens (403 otherwise).
 */
export type Access = "public" | "session" | "twilio";

interface Context {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly cookies: ReadonlyMap<string, string>;
  /** Set on every route whose access is "session". */
  readonly session: Session | null;
  body(): Promise<Record<string, unknown>>;
}

export interface Route {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly access: Access;
  handle(ctx: Context): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return cookies;
}

function cookie(name: string, value: string, maxAgeMs: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

function send(res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string | string[]> = {}): void {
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

function json(res: ServerResponse, status: number, value: unknown, extra: Record<string, string | string[]> = {}): void {
  send(res, status, "application/json", JSON.stringify(value), extra);
}

const html = (res: ServerResponse, body: string): void => send(res, 200, "text/html; charset=utf-8", body);

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new HttpError(413, "request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "content-type must be application/json");
  }
  const text = await readBody(req);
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

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

/** `fetchFn` is how the app reaches Twilio's API to send texts. */
export function createApp(db: pg.Pool, rp: RelyingParty, twilio: TwilioConfig, fetchFn: Fetch): App {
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
        const { to, body: text } = await body();
        if (typeof to !== "string" || !E164.test(to)) throw new HttpError(400, "to must be a number in E.164 form, such as +15551234567");
        if (to === twilio.phoneNumber) throw new HttpError(400, "That's this app's own number");
        if (typeof text !== "string" || text.trim() === "" || [...text].length > MAX_BODY_CHARS) {
          throw new HttpError(400, `The message must have 1 to ${MAX_BODY_CHARS} characters`);
        }
        try {
          const sent = await sendAndStore(db, twilio, to, text, fetchFn);
          console.log(JSON.stringify({ event: "twilio_text_sent", sid: sent.sid }));
          json(res, 200, { sid: sent.sid, arrivedAt: sent.arrivedAt.toISOString() });
        } catch (err) {
          if (!(err instanceof SendError)) throw err;
          console.error(JSON.stringify({ event: "twilio_text_refused", status: err.twilioStatus, code: err.code }));
          const code = err.code === null ? "" : ` (code ${err.code})`;
          throw new HttpError(502, `Twilio didn't send it: ${err.message}${code}`);
        }
      },
    },
    { method: "GET", path: "/", access: "session", handle: async ({ res, session }) => html(res, homePage(session?.label ?? "")) },
    {
      // Twilio's "A message comes in" webhook for this app's number.
      method: "POST",
      path: "/twilio/sms",
      access: "twilio",
      async handle({ req, res }) {
        const params = await readForm(req);
        // Twilio signs the URL as configured on the number; the app's origin plus the path
        // and query it was called with is that URL.
        const problem = signatureProblem(twilio, rp.appOrigin + (req.url ?? ""), params, req.headers);
        if (problem !== null) {
          console.error(JSON.stringify({ event: "twilio_signature_rejected", reason: problem }));
          throw new HttpError(403, "not signed by Twilio");
        }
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
        send(res, 200, "text/xml", EMPTY_TWIML);
      },
    },
  ];

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    const route = routes.find((r) => r.method === req.method && r.path === path);
    const cookies = parseCookies(req.headers.cookie);
    let session: Session | null = null;
    // Anything not explicitly public or Twilio's, unknown paths included, needs a session
    // first, so a route added later is protected unless it says otherwise.
    if (route?.access !== "public" && route?.access !== "twilio") {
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
    // Cross-site request forgery: a POST must come from the app's own pages. Twilio's
    // webhooks carry no Origin; their signature is checked in the route instead.
    if (route.access !== "twilio" && req.method !== "GET" && req.headers.origin !== rp.appOrigin) {
      json(res, 403, { error: "request from another site" });
      return;
    }
    await route.handle({ req, res, cookies, session, body: () => readJson(req) });
  }

  return {
    routes,
    handle(req, res) {
      dispatch(req, res).catch((err: unknown) => {
        if (err instanceof HttpError || err instanceof DeviceError) {
          if (!res.headersSent) json(res, err.status, { error: err.message });
          return;
        }
        console.error(JSON.stringify({ event: "request_error", message: String(err) }));
        if (!res.headersSent) json(res, 500, { error: "server error" });
      });
    },
  };
}
