import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import pg from "pg";
import { FLOW_COOKIE, SESSION_COOKIE, type App } from "../src/app.js";
import { FLOW_TTL_MS, hashToken, MAX_FLOWS_PER_LINK, newToken } from "../src/auth.js";
import { AUTH_SCRIPT } from "../src/pages.js";
import { SoftPasskey } from "./helpers/authenticator.js";
import { env } from "./helpers/env.js";
import { APP_CERT, NTFY, ANDROID_ORIGIN, RP, serveApp } from "./helpers/server.js";
import { NO_TWILIO } from "./helpers/twilio.js";

const ORIGIN = "https://phone.example.com";
const appUrl = env("TEST_APP_URL");
const pool = new pg.Pool({ connectionString: appUrl, max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  ({ app, server, base } = await serveApp(pool, NO_TWILIO));
});

afterAll(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.enrollment_tokens, app.auth_flows, app.used_login_challenges cascade");
});

/** A browser: keeps cookies and sends the app's own Origin on POSTs. */
class Browser {
  readonly cookies = new Map<string, string>();

  async request(method: string, path: string, init: { body?: unknown; origin?: string | null; accept?: string } = {}) {
    const headers: Record<string, string> = {};
    if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (init.accept !== undefined) headers.accept = init.accept;
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    if (method !== "GET" && origin !== null) headers.origin = origin;
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body }) });
    for (const line of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      assert.ok(attrs.some((a) => a.trim() === "HttpOnly") && attrs.some((a) => a.trim() === "Secure"), line);
      if (value === "" || attrs.some((a) => a.trim() === "Max-Age=0")) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, data: data as Record<string, any> };
  }

  post(path: string, body: unknown = {}, origin?: string | null) {
    return this.request("POST", path, { body, ...(origin === undefined ? {} : { origin }) });
  }

  async enroll(passkey: SoftPasskey, token: string, label = "Test phone") {
    const options = await this.post("/api/auth/register/options", { token });
    assert.equal(options.status, 200, JSON.stringify(options.data));
    return this.post("/api/auth/register/verify", { response: passkey.create(options.data as any, ORIGIN), label });
  }

  async login(passkey: SoftPasskey, origin = ORIGIN) {
    const options = await this.post("/api/auth/login/options");
    assert.equal(options.status, 200);
    return this.post("/api/auth/login/verify", { response: passkey.get(options.data as any, origin) });
  }
}

async function enrollmentToken(expiresInMs = 60_000): Promise<string> {
  const token = newToken();
  await admin.query(
    "insert into app.enrollment_tokens (token_hash, expires_at) values ($1, now() + $2 * interval '1 millisecond')",
    [hashToken(token), expiresInMs],
  );
  return token;
}

/** A browser signed in with a freshly enrolled passkey. */
async function signedIn(): Promise<{ browser: Browser; passkey: SoftPasskey }> {
  const browser = new Browser();
  const passkey = new SoftPasskey();
  assert.equal((await browser.enroll(passkey, await enrollmentToken())).status, 200);
  return { browser, passkey };
}

const PUBLIC_ROUTES = [
  "GET /healthz",
  "GET /login",
  "GET /enroll",
  "GET /auth.js",
  "GET /sw.js",
  "GET /.well-known/assetlinks.json",
  "GET /twilio/voice/ringback.wav",
  "POST /api/auth/register/options",
  "POST /api/auth/register/verify",
  "POST /api/auth/login/options",
  "POST /api/auth/login/verify",
];

test("only the health check, the sign-in pages and steps, the service worker, the app's asset links and the ringing sound are public", () => {
  const open = app.routes.filter((r) => r.access === "public").map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(open.sort(), [...PUBLIC_ROUTES].sort());
});

test("only the Twilio text and call webhooks are checked by Twilio signature instead of a session", () => {
  const twilio = app.routes.filter((r) => r.access === "twilio").map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(twilio, ["POST /twilio/sms", "POST /twilio/voice/outbound", "POST /twilio/voice/inbound", "POST /twilio/voice/status", "POST /twilio/voice/answer", "POST /twilio/voice/conference", "POST /twilio/voice/wait"]);
});

test("only the outbound media link is reached by a held random link instead of a session", () => {
  const link = app.routes.filter((r) => r.access === "link").map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(link, ["GET /twilio/media", "HEAD /twilio/media"]);
});

test("every other route, and any unknown path, answers 401 without a valid passkey session", async () => {
  const { browser: owner } = await signedIn();
  const expired = newToken();
  await admin.query(
    "insert into app.sessions (token_hash, passkey_id, expires_at) select $1, id, now() - interval '1 second' from app.passkeys",
    [hashToken(expired)],
  );
  const loggedOut = new Browser();
  loggedOut.cookies.set(SESSION_COOKIE, owner.cookies.get(SESSION_COOKIE) ?? "");
  assert.equal((await loggedOut.post("/api/auth/logout")).status, 200);

  const sessionCookies: (string | undefined)[] = [undefined, "garbage", newToken(), expired, owner.cookies.get(SESSION_COOKIE)];
  const targets = [
    ...app.routes.filter((r) => r.access === "session").map((r) => [r.method, r.path] as const),
    ["GET", "/api/messages"],
    ["POST", "/api/messages"],
    ["DELETE", "/api/session"],
    ["PUT", "/"],
    ["GET", "/twilio/sms"],
    ["GET", "/healthz/../api/session"],
  ] as const;
  for (const value of sessionCookies) {
    const browser = new Browser();
    if (value !== undefined) browser.cookies.set(SESSION_COOKIE, value);
    for (const [method, path] of targets) {
      const res = await browser.request(method, path, method === "GET" ? {} : { body: {} });
      assert.equal(res.status, 401, `${method} ${path} with session cookie ${String(value)}`);
    }
  }
});

test("a browser asking for a page gets a 401 page that links to sign-in", async () => {
  const res = await new Browser().request("GET", "/", { accept: "text/html" });
  assert.equal(res.status, 401);
  assert.match(String(res.data), /href="\/login"/);
});

test("with a session, the protected routes answer and unknown paths are 404", async () => {
  const { browser } = await signedIn();
  assert.deepEqual((await browser.request("GET", "/api/session")).data, { passkey: "Test phone" });
  assert.equal((await browser.request("GET", "/")).status, 200);
  assert.equal((await browser.request("GET", "/api/no-such-route")).status, 404);
});

test("there is no sign-up: registering needs an enrollment link", async () => {
  const browser = new Browser();
  for (const body of [{}, { token: "" }, { token: newToken() }, { token: "x".repeat(43) }]) {
    assert.equal((await browser.post("/api/auth/register/options", body)).status, 403);
  }
  // Answering a challenge that was never handed out doesn't add a passkey either.
  const passkey = new SoftPasskey();
  const forged = passkey.create({ challenge: "AAAA", rp: { id: RP.rpID }, user: { id: "AAAA" } }, ORIGIN);
  assert.equal((await browser.post("/api/auth/register/verify", { response: forged })).status, 400);
  const count = await admin.query("select count(*)::int as n from app.passkeys");
  assert.equal(count.rows[0].n, 0);
});

test("an enrollment link adds one passkey, signs in with it, and then stops working", async () => {
  const token = await enrollmentToken();
  const browser = new Browser();
  const passkey = new SoftPasskey();
  assert.equal((await browser.enroll(passkey, token, "Pixel")).status, 200);
  assert.deepEqual((await browser.request("GET", "/api/session")).data, { passkey: "Pixel" });
  assert.equal((await new Browser().post("/api/auth/register/options", { token })).status, 403);
});

test("adding a passkey asks for ES256 first and RS256, the key types phones can sign in with", async () => {
  const options = await new Browser().post("/api/auth/register/options", { token: await enrollmentToken() });
  const params = (options.data as { pubKeyCredParams: { alg: number }[] }).pubKeyCredParams;
  assert.deepEqual(params.map((p) => p.alg), [-7, -257]);
});

test("two registrations started from one link add only one passkey", async () => {
  const token = await enrollmentToken();
  const a = new Browser();
  const b = new Browser();
  const optionsA = await a.post("/api/auth/register/options", { token });
  const optionsB = await b.post("/api/auth/register/options", { token });
  const first = await a.post("/api/auth/register/verify", { response: new SoftPasskey().create(optionsA.data as any, ORIGIN) });
  const second = await b.post("/api/auth/register/verify", { response: new SoftPasskey().create(optionsB.data as any, ORIGIN) });
  assert.deepEqual([first.status, second.status], [200, 400]);
  assert.equal(b.cookies.has(SESSION_COOKIE), false);
});

test("an expired enrollment link is refused", async () => {
  const token = await enrollmentToken(-1000);
  assert.equal((await new Browser().post("/api/auth/register/options", { token })).status, 403);
});

test("a passkey made without user verification is refused, and the link still works afterwards", async () => {
  const token = await enrollmentToken();
  const browser = new Browser();
  const passkey = new SoftPasskey();
  passkey.verifyUser = false;
  assert.equal((await browser.enroll(passkey, token)).status, 400);
  assert.equal(browser.cookies.has(SESSION_COOKIE), false);
  passkey.verifyUser = true;
  assert.equal((await browser.enroll(passkey, token)).status, 200);
});

test("a registered passkey signs in, and the signature counter is saved", async () => {
  const { passkey } = await signedIn();
  const browser = new Browser();
  assert.equal((await browser.login(passkey)).status, 200);
  assert.equal((await browser.request("GET", "/api/session")).status, 200);
  const row = await admin.query("select counter::int as counter, last_used_at from app.passkeys");
  assert.equal(row.rows[0].counter, passkey.counter);
  assert.ok(row.rows[0].last_used_at !== null);
});

test("sign-in names every saved passkey, so a passkey app that needs the list can answer", async () => {
  await signedIn();
  await new Browser().enroll(new SoftPasskey(), await enrollmentToken());
  const saved = await admin.query("select id from app.passkeys order by id");
  const options = (await new Browser().post("/api/auth/login/options")).data as { allowCredentials?: { id: string }[] };
  assert.deepEqual(
    (options.allowCredentials ?? []).map((c) => c.id).sort(),
    saved.rows.map((r) => r.id),
  );
});

test("sign-in is refused for an unknown passkey, another site, missing user verification, or a reused answer", async () => {
  const { passkey } = await signedIn();
  const browser = new Browser();
  assert.equal((await browser.login(new SoftPasskey())).status, 400);
  assert.equal((await browser.login(passkey, "https://evil.example")).status, 400);
  passkey.verifyUser = false;
  assert.equal((await browser.login(passkey)).status, 400);
  passkey.verifyUser = true;
  assert.equal(browser.cookies.has(SESSION_COOKIE), false);

  // The same signed answer can't be used twice: its challenge is spent after one sign-in...
  // (A passkey that always reports counter 0, as synced ones do, so the counter can't catch it.)
  const synced = new SoftPasskey();
  synced.countSignatures = false;
  assert.equal((await new Browser().enroll(synced, await enrollmentToken())).status, 200);
  const options = await browser.post("/api/auth/login/options");
  const flow = browser.cookies.get(FLOW_COOKIE);
  const answer = synced.get(options.data as any, ORIGIN);
  assert.equal((await browser.post("/api/auth/login/verify", { response: answer })).status, 200);
  const replay = new Browser();
  replay.cookies.set(FLOW_COOKIE, flow ?? "");
  assert.equal((await replay.post("/api/auth/login/verify", { response: answer })).status, 400);
  // ...and it doesn't fit a new flow's challenge either.
  await replay.post("/api/auth/login/options");
  assert.equal((await replay.post("/api/auth/login/verify", { response: answer })).status, 400);
  assert.equal(replay.cookies.has(SESSION_COOKIE), false);
});

test("a POST from another site, or with no Origin, is refused", async () => {
  const { browser } = await signedIn();
  assert.equal((await browser.post("/api/auth/logout", {}, "https://evil.example")).status, 403);
  assert.equal((await browser.post("/api/auth/logout", {}, null)).status, 403);
  assert.equal((await browser.request("GET", "/api/session")).status, 200);
  assert.equal((await new Browser().post("/api/auth/login/options", {}, "https://evil.example")).status, 403);
});

test("signing out ends the session", async () => {
  const { browser } = await signedIn();
  const token = browser.cookies.get(SESSION_COOKIE);
  assert.equal((await browser.post("/api/auth/logout")).status, 200);
  const old = new Browser();
  old.cookies.set(SESSION_COOKIE, token ?? "");
  assert.equal((await old.request("GET", "/api/session")).status, 401);
});

test("strangers starting sign-ins store nothing and can't lock the owner out", async () => {
  const { passkey } = await signedIn();
  const stranger = new Browser();
  for (let i = 0; i < 200; i++) {
    assert.equal((await stranger.post("/api/auth/login/options")).status, 200);
  }
  const stored = await admin.query("select (select count(*) from app.auth_flows)::int as flows, (select count(*) from app.used_login_challenges)::int as used");
  assert.deepEqual(stored.rows[0], { flows: 0, used: 0 });
  assert.equal((await new Browser().login(passkey)).status, 200);
});

test("a login flow cookie that was changed, or has expired, is refused", async () => {
  const { passkey } = await signedIn();
  const browser = new Browser();
  const options = await browser.post("/api/auth/login/options");
  const flow = browser.cookies.get(FLOW_COOKIE) ?? "";
  const answer = passkey.get(options.data as any, ORIGIN);
  const [challenge = "", expiresAt = "", mac = ""] = flow.split(".");
  const later = `${challenge}.${Number(expiresAt) + 3_600_000}.${mac}`;
  const other = new Browser();
  other.cookies.set(FLOW_COOKIE, later);
  assert.equal((await other.post("/api/auth/login/verify", { response: answer })).status, 400);

  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + FLOW_TTL_MS + 1000 });
  try {
    assert.equal((await browser.post("/api/auth/login/verify", { response: answer })).status, 400);
  } finally {
    vi.useRealTimers();
  }
  assert.equal(browser.cookies.has(SESSION_COOKIE), false);
  assert.equal(other.cookies.has(SESSION_COOKIE), false);
});

test("adding passkeys is capped per enrollment link while too many are unfinished", async () => {
  const token = await enrollmentToken();
  const browser = new Browser();
  for (let i = 0; i < MAX_FLOWS_PER_LINK; i++) {
    assert.equal((await browser.post("/api/auth/register/options", { token })).status, 200);
  }
  assert.equal((await browser.post("/api/auth/register/options", { token })).status, 429);
  assert.equal((await browser.post("/api/auth/register/options", { token: await enrollmentToken() })).status, 200);
  await admin.query("update app.auth_flows set expires_at = now() - interval '1 second'");
  assert.equal((await browser.post("/api/auth/register/options", { token })).status, 200);
});

test("starts racing on one enrollment link still stop at the cap", async () => {
  const token = await enrollmentToken();
  const results = await Promise.all(
    Array.from({ length: MAX_FLOWS_PER_LINK * 3 }, () => new Browser().post("/api/auth/register/options", { token })),
  );
  assert.equal(results.filter((r) => r.status === 200).length, MAX_FLOWS_PER_LINK);
  assert.ok(results.every((r) => r.status === 200 || r.status === 429));
});

test("the enroll command prints a one-time link that adds a passkey", async () => {
  const script = fileURLToPath(new URL("../dist/src/bin/enroll.js", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script], {
    env: { ...process.env, PORT: "3000", DATABASE_URL: appUrl, APP_ORIGIN: ORIGIN, ANDROID_CERT_SHA256: APP_CERT, NTFY_BASE_URL: NTFY.origin },
  });
  const link = stdout.split("\n")[0] ?? "";
  assert.match(link, /^https:\/\/phone\.example\.com\/enroll#[A-Za-z0-9_-]{43}$/);
  const token = link.split("#")[1] ?? "";
  assert.equal((await new Browser().enroll(new SoftPasskey(), token)).status, 200);
});

// A browser credential like the one navigator.credentials returns: raw bytes, and a
// toJSON() that fails the way Vanadium's did on GrapheneOS.
function browserCredential(json: ReturnType<SoftPasskey["create"]> | ReturnType<SoftPasskey["get"]>) {
  const bytes = (text: string) => new Uint8Array(Buffer.from(text, "base64url")).buffer;
  const raw: Record<string, ArrayBuffer> = {};
  for (const [key, value] of Object.entries(json.response)) {
    if (typeof value === "string") raw[key] = bytes(value);
  }
  const transports = "transports" in json.response ? json.response.transports : undefined;
  return {
    id: json.id,
    rawId: bytes(json.rawId),
    type: json.type,
    authenticatorAttachment: "platform",
    response: { ...raw, ...(transports === undefined ? {} : { getTransports: () => transports }) },
    getClientExtensionResults: () => ({}),
    toJSON() {
      throw new Error("PublicKeyCredential.toJSON: could not get authenticatorData");
    },
  };
}

/** Runs the sign-in page script for one page and presses its button; resolves where it navigates to. */
async function runPage(page: "enroll" | "login", browser: Browser, passkey: SoftPasskey, hash = ""): Promise<string> {
  let press: () => void = () => assert.fail("no click handler");
  const navigated = new Promise<string>((resolve, reject) => {
    let shown = "";
    const elements: Record<string, unknown> = {
      // The page turns the button back on only after an error, so that fails the run.
      go: {
        set disabled(off: boolean) {
          if (!off) reject(new Error(`page showed: ${shown}`));
        },
        addEventListener: (_type: string, fn: () => void) => (press = fn),
      },
      status: {
        set textContent(text: string) {
          shown = text;
        },
      },
      label: { value: "Vanadium phone" },
    };
    const context = {
      document: { getElementById: (id: string) => elements[id], body: { dataset: { page } } },
      location: { hash, assign: resolve },
      history: { replaceState() {} },
      btoa,
      PublicKeyCredential: { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o },
      navigator: {
        credentials: {
          create: async ({ publicKey }: { publicKey: any }) => browserCredential(passkey.create(publicKey, ORIGIN)),
          get: async ({ publicKey }: { publicKey: any }) => browserCredential(passkey.get(publicKey, ORIGIN)),
        },
      },
      fetch: async (path: string, init: { method: string; body: string }) => {
        const res = await browser.request(init.method, path, { body: JSON.parse(init.body) });
        if (res.status !== 200) reject(new Error(`${path} answered ${res.status}: ${JSON.stringify(res.data)}`));
        return { ok: res.status === 200, status: res.status, json: async () => res.data };
      },
    };
    runInNewContext(AUTH_SCRIPT, context);
  });
  press();
  return navigated;
}

test("the page script adds a passkey and signs in without the browser's toJSON()", async () => {
  const passkey = new SoftPasskey();
  const enrolling = new Browser();
  assert.equal(await runPage("enroll", enrolling, passkey, `#${await enrollmentToken()}`), "/");
  const saved = await admin.query("select label from app.passkeys");
  assert.deepEqual(saved.rows, [{ label: "Vanadium phone" }]);

  const browser = new Browser();
  assert.equal(await runPage("login", browser, passkey), "/");
  assert.equal((await browser.request("GET", "/api/session")).status, 200);
});

const OTHER_CERT = `00${APP_CERT.slice(2)}`;
const OTHER_ANDROID_ORIGIN = "android:apk-key-hash:AMnKy8zNzs_Q0dLT1NXW19jZ2tvc3d7f4OHi4-Tl5uc";

test("the Android app signs in with a passkey added on the web, and an app signed by anyone else can't", async () => {
  const { passkey } = await signedIn();
  const phone = new Browser();
  assert.equal((await phone.login(passkey, OTHER_ANDROID_ORIGIN)).status, 400);
  assert.equal((await phone.request("GET", "/api/session")).status, 401);
  assert.equal((await phone.login(passkey, ANDROID_ORIGIN)).status, 200);
  assert.equal((await phone.request("GET", "/api/session")).status, 200);
});

test("a passkey can be added on the web but not from the Android app", async () => {
  const addFrom = async (origin: string) => {
    const phone = new Browser();
    const options = await phone.post("/api/auth/register/options", { token: await enrollmentToken() });
    const response = new SoftPasskey().create(options.data as any, origin);
    return (await phone.post("/api/auth/register/verify", { response, label: "phone" })).status;
  };
  assert.equal(await addFrom(ORIGIN), 200);
  assert.equal(await addFrom(ANDROID_ORIGIN), 400);
});

/** Android's check before it lets an app use a site's passkeys: does the site vouch for this app? */
async function siteVouchesFor(packageName: string, cert: string): Promise<boolean> {
  const res = await fetch(`${base}/.well-known/assetlinks.json`, { redirect: "error" });
  if (res.status !== 200 || res.headers.get("content-type") !== "application/json") return false;
  const statements = (await res.json()) as { relation: string[]; target: Record<string, unknown> }[];
  return statements.some(
    ({ relation, target }) =>
      relation.includes("delegate_permission/common.get_login_creds") &&
      target.namespace === "android_app" &&
      target.package_name === packageName &&
      (target.sha256_cert_fingerprints as string[]).includes(cert),
  );
}

test("the site vouches to Android for this app signed with its own certificate, and for nothing else", async () => {
  assert.equal(await siteVouchesFor("com.adm.privatephone", APP_CERT), true);
  assert.equal(await siteVouchesFor("com.adm.privatephone", OTHER_CERT), false);
  assert.equal(await siteVouchesFor("com.example.other", APP_CERT), false);
});
