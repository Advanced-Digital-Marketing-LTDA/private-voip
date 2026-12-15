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
import { approve, DeviceError, hello, keyState, listDevices, prove, recover, reject, setUpAccount } from "./devices.js";
import { KEYS_SCRIPT } from "./keysClient.js";
import { AUTH_SCRIPT, ENROLL_PAGE, homePage, LOGIN_PAGE, UNAUTHORIZED_PAGE } from "./pages.js";

export const SESSION_COOKIE = "__Host-session";
export const FLOW_COOKIE = "__Host-auth-flow";
const BODY_LIMIT = 64 * 1024;

/**
 * public: anyone may call it (health check and the sign-in ceremony itself).
 * session: needs a passkey session; without one the answer is 401.
 * Twilio webhooks will get their own kind, checked by Twilio signature (slice 5).
 */
export type Access = "public" | "session";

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

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "content-type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new HttpError(413, "request body too large");
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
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

export function createApp(db: pg.Pool, rp: RelyingParty): App {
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
    { method: "GET", path: "/", access: "session", handle: async ({ res, session }) => html(res, homePage(session?.label ?? "")) },
  ];

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    const route = routes.find((r) => r.method === req.method && r.path === path);
    const cookies = parseCookies(req.headers.cookie);
    let session: Session | null = null;
    // Anything not explicitly public, unknown paths included, needs a session first,
    // so a route added later is protected unless it says otherwise.
    if (route?.access !== "public") {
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
    // Cross-site request forgery: a POST must come from the app's own pages.
    if (req.method !== "GET" && req.headers.origin !== rp.appOrigin) {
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
