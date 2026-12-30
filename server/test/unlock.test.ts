import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer, type Server as SocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import pg from "pg";
import { afterAll, afterEach, beforeEach, test, vi } from "vitest";
import { createEnrollmentToken, finishRegistration, startRegistration, type SavedPasskey } from "../src/auth.js";
import { ConfigError, loadPasskeysFile, loadUnlockConfig } from "../src/config.js";
import { copyPasskeys, readPasskeyCopy } from "../src/passkeyCopy.js";
import { createUnlockApp } from "../src/unlock.js";
import { socketHelper, type Helper } from "../src/unlockHelper.js";
import { SoftPasskey } from "./helpers/authenticator.js";
import { env } from "./helpers/env.js";
import { ANDROID_ORIGIN, APP_CERT, ORIGIN, RP, serveApp } from "./helpers/server.js";

const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
const PASSPHRASE = "correct horse battery staple";

let dir = "";
let file = "";
const closing: (Server | SocketServer)[] = [];
let errors: Record<string, unknown>[] = [];
let app: Awaited<ReturnType<typeof serveApp>>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "voip-unlock-"));
  file = join(dir, "passkeys.json");
  errors = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    errors.push(JSON.parse(line));
  });
  app = await serveApp(pool, () => Promise.reject(new Error("no Twilio here")), undefined, { copyPasskeys: () => copyPasskeys(pool, file) });
  closing.push(app.server);
  await admin.query("truncate app.passkeys, app.sessions, app.enrollment_tokens, app.auth_flows, app.used_login_challenges cascade");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const server of closing.splice(0)) {
    if ("closeAllConnections" in server) server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
  rmSync(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

async function enrolled(): Promise<SoftPasskey> {
  const passkey = new SoftPasskey();
  const start = await startRegistration(pool, RP, await createEnrollmentToken(pool));
  assert.ok(start.ok);
  assert.ok(await finishRegistration(pool, RP, start.flowToken, passkey.create(start.options as any, ORIGIN), "Phone"));
  return passkey;
}

/** Stands in for the root helper on the server: opens with the right passphrase only. */
function fakeHelper(answers: { unlock?: string; start?: string; status?: string } = {}) {
  const asked: string[] = [];
  let open = false;
  const helper: Helper = async (command, passphrase) => {
    asked.push(passphrase === undefined ? command : `${command} ${passphrase}`);
    if (command === "status") return answers.status ?? (open ? "open" : "locked");
    if (command === "start") return answers.start ?? "starting";
    if (answers.unlock !== undefined) return answers.unlock;
    if (passphrase !== PASSPHRASE) return "wrong 4";
    open = true;
    return "starting";
  };
  return { helper, asked };
}

async function serveUnlock(helper: Helper, passkeys: () => Promise<SavedPasskey[]> = () => readPasskeyCopy(file)): Promise<string> {
  const unlock = createUnlockApp(RP, passkeys, helper);
  const server = createServer((req, res) => unlock.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closing.push(server);
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/** Asks for a passkey question and answers it; the body and cookie for an unlock or a start. */
async function signed(base: string, passkey: SoftPasskey, origin = ORIGIN) {
  const res = await post(base, "/api/unlock/options", {});
  assert.equal(res.status, 200);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const options = (await res.json()) as any;
  return { options, cookie: { cookie }, response: passkey.get(options, origin) };
}

test("a saved passkey and the right passphrase unlock the server, from the web app and from the Android app", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  for (const origin of [ORIGIN, ANDROID_ORIGIN]) {
    const { helper, asked } = fakeHelper();
    const base = await serveUnlock(helper);
    const { options, cookie, response } = await signed(base, passkey, origin);
    assert.deepEqual(options.allowCredentials.map((c: { id: string }) => c.id), [passkey.id]);
    assert.equal(options.rpId, RP.rpID);
    const res = await post(base, "/api/unlock", { passphrase: PASSPHRASE, response }, cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { state: "starting" });
    assert.deepEqual(asked, [`unlock ${PASSPHRASE}`]);
  }
});

test("each of several saved passkeys unlocks", async () => {
  const passkeys = [await enrolled(), await enrolled()];
  await copyPasskeys(pool, file);
  for (const passkey of passkeys) {
    const base = await serveUnlock(fakeHelper().helper);
    const { cookie, response } = await signed(base, passkey);
    assert.equal((await post(base, "/api/unlock", { passphrase: PASSPHRASE, response }, cookie)).status, 200);
  }
});

test("passkeys added at the same time are all in the copy, whichever copy finishes last", async () => {
  const added = [1, 2, 3, 4].map(async () => {
    const passkey = await enrolled();
    await copyPasskeys(pool, file);
    return passkey.id;
  });
  const ids = await Promise.all(added);
  assert.deepEqual((await readPasskeyCopy(file)).map((p) => p.id).sort(), ids.sort());
});

test("a copy that failed doesn't stop the next one", async () => {
  const passkey = await enrolled();
  await assert.rejects(copyPasskeys(pool, join(file, "not-a-folder")));
  await copyPasskeys(pool, file);
  assert.deepEqual((await readPasskeyCopy(file)).map((p) => p.id), [passkey.id]);
});

test("without a valid passkey answer the passphrase never reaches the server's helper", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const { helper, asked } = fakeHelper();
  const base = await serveUnlock(helper);
  const good = await signed(base, passkey);
  const stranger = await signed(base, new SoftPasskey());
  const elsewhere = await signed(base, passkey, "https://evil.example.com");
  const unverified = new SoftPasskey();
  Object.assign(unverified, passkey, { verifyUser: false });
  const noUser = await signed(base, unverified);
  const attempts: [unknown, Record<string, string>][] = [
    [undefined, good.cookie],
    [null, good.cookie],
    [good.response, {}],
    [good.response, stranger.cookie],
    [stranger.response, stranger.cookie],
    [elsewhere.response, elsewhere.cookie],
    [noUser.response, noUser.cookie],
  ];
  for (const [response, cookie] of attempts) {
    for (const path of ["/api/unlock", "/api/unlock/start"]) {
      const res = await post(base, path, { passphrase: PASSPHRASE, response }, cookie);
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as any).code, "passkey_refused");
    }
  }
  assert.deepEqual(asked, []);
});

test("a passkey answer counts once, and not after its question has expired", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const { helper, asked } = fakeHelper({ unlock: "wrong 4" });
  const base = await serveUnlock(helper);
  const once = await signed(base, passkey);
  assert.equal(((await (await post(base, "/api/unlock", { passphrase: "x", response: once.response }, once.cookie)).json()) as any).code, "wrong_passphrase");
  assert.equal((await post(base, "/api/unlock", { passphrase: "y", response: once.response }, once.cookie)).status, 403);
  // A later answer clears out only challenges that have expired.
  const other = await signed(base, passkey);
  await post(base, "/api/unlock", { passphrase: "z", response: other.response }, other.cookie);
  assert.equal((await post(base, "/api/unlock", { passphrase: "y", response: once.response }, once.cookie)).status, 403);
  const late = await signed(base, passkey);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60 * 1000 });
  assert.equal((await post(base, "/api/unlock", { passphrase: "x", response: late.response }, late.cookie)).status, 403);
  assert.deepEqual(asked, ["unlock x", "unlock z"]);
});

test("each answer of the helper reaches the person with its own status and code", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const cases: [string, number, string, RegExp][] = [
    ["wrong 4", 403, "wrong_passphrase", /4 tries left/],
    ["wrong 1", 403, "wrong_passphrase", /1 try left/],
    ["limited 12", 429, "too_many_tries", /12 minutes/],
    ["limited 1", 429, "too_many_tries", /1 minute\b/],
    ["failed", 500, "unlock_failed", /unlock\.sh/],
    ["refused 401", 502, "start_refused", /401/],
    ["refused 000", 502, "start_refused", /couldn't be reached/],
  ];
  for (const [answer, status, code, message] of cases) {
    const base = await serveUnlock(fakeHelper({ unlock: answer }).helper);
    const { cookie, response } = await signed(base, passkey);
    const res = await post(base, "/api/unlock", { passphrase: PASSPHRASE, response }, cookie);
    const body = (await res.json()) as { code: string; error: string };
    assert.deepEqual([res.status, body.code], [status, code], answer);
    assert.match(body.error, message);
  }
});

test("an answer the helper never gives is an error, not a success", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  for (const answer of ["", "starting now", "xwrong 4", "wrong 4x", "wrong", "wrong x", "limited", "refused", "locked"]) {
    const base = await serveUnlock(fakeHelper({ unlock: answer }).helper);
    const { cookie, response } = await signed(base, passkey);
    const res = await post(base, "/api/unlock", { passphrase: PASSPHRASE, response }, cookie);
    assert.equal(res.status, 503, JSON.stringify(answer));
    assert.equal(((await res.json()) as any).code, "helper_unavailable");
  }
  const base = await serveUnlock(fakeHelper({ status: "maybe" }).helper);
  assert.equal(((await (await fetch(`${base}/api/unlock`)).json()) as any).code, "helper_unavailable");
});

test("the passphrase is never in an answer or a log line, whatever happens", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const secret = "s3cret-passphrase";
  const logged: unknown[] = [];
  const statuses: number[] = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...line) => logged.push(line));
  const helpers: Helper[] = [
    async () => "starting",
    fakeHelper().helper,
    async (_, passphrase) => {
      throw new Error(`lost connection after ${passphrase?.length} characters`);
    },
  ];
  for (const helper of helpers) {
    const base = await serveUnlock(helper);
    const { cookie, response } = await signed(base, passkey);
    const res = await post(base, "/api/unlock", { passphrase: secret, response }, cookie);
    statuses.push(res.status);
    assert.ok(!(await res.text()).includes(secret));
  }
  assert.deepEqual(statuses, [200, 403, 503]);
  assert.ok(logged.length > 0);
  assert.ok(!JSON.stringify(logged).includes(secret));
});

test("a passphrase that couldn't have been typed is refused before the passkey answer is used up", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const { helper, asked } = fakeHelper();
  const base = await serveUnlock(helper);
  const { cookie, response } = await signed(base, passkey);
  for (const passphrase of ["", 7, undefined, "two\nlines", "carriage\rreturn", "nul\0", "x".repeat(513), "é".repeat(257)]) {
    const res = await post(base, "/api/unlock", { passphrase, response }, cookie);
    assert.equal(res.status, 400, JSON.stringify(passphrase));
  }
  assert.equal((await post(base, "/api/unlock", { passphrase: "é".repeat(256), response }, cookie)).status, 403);
  assert.deepEqual(asked, [`unlock ${"é".repeat(256)}`]);
});

test("once the volume is open, the app can be started again with a passkey and no passphrase", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const { helper, asked } = fakeHelper({ status: "open" });
  const base = await serveUnlock(helper);
  const { cookie, response } = await signed(base, passkey);
  const res = await post(base, "/api/unlock/start", { response }, cookie);
  assert.deepEqual([res.status, await res.json()], [200, { state: "starting" }]);
  assert.deepEqual(asked, ["start"]);
  const open = await serveUnlock(fakeHelper({ unlock: "open" }).helper);
  const again = await signed(open, passkey);
  assert.deepEqual(await (await post(open, "/api/unlock", { passphrase: "x", response: again.response }, again.cookie)).json(), { state: "open" });
  const locked = await serveUnlock(fakeHelper({ start: "locked" }).helper);
  const early = await signed(locked, passkey);
  assert.deepEqual(await (await post(locked, "/api/unlock/start", { response: early.response }, early.cookie)).json(), { state: "locked" });
});

test("other methods get the app's 503 too, and never the page", async () => {
  const base = await serveUnlock(fakeHelper().helper);
  for (const [method, path] of [["PUT", "/api/unlock"], ["DELETE", "/"], ["POST", "/twilio/sms"]] as const) {
    const res = await fetch(base + path, { method, headers: { origin: ORIGIN, accept: "text/html" } });
    assert.deepEqual([res.status, ((await res.json()) as any).code], [503, "locked"]);
  }
});

test("everything the app would answer says that it's locked, as an error", async () => {
  const locked = await serveUnlock(fakeHelper().helper);
  const open = await serveUnlock(fakeHelper({ status: "open" }).helper);
  for (const [base, code] of [[locked, "locked"], [open, "not_running"]] as const) {
    for (const path of ["/", "/api/session", "/api/messages?before=x", "/keys.js", "/sw.js"]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 503, path);
      assert.equal(((await res.json()) as any).code, code);
    }
    // Twilio's webhooks and calls the app makes; none may look like they worked.
    const hook = await fetch(`${base}/twilio/sms`, { method: "POST", body: "MessageSid=x" });
    assert.deepEqual([hook.status, ((await hook.json()) as any).code], [503, code]);
    assert.equal((await fetch(`${base}/healthz`)).status, 503);
    const page = await fetch(`${base}/login`, { headers: { accept: "text/html" } });
    assert.equal(page.status, 503);
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(page.headers.get("cache-control"), "no-store");
  }
  assert.deepEqual(await (await fetch(`${locked}/api/unlock`)).json(), { state: "locked" });
  assert.deepEqual(await (await fetch(`${open}/api/unlock`)).json(), { state: "open" });
});

test("Android gets the same proof of the app's certificate as from the app itself", async () => {
  const base = await serveUnlock(fakeHelper().helper);
  const path = "/.well-known/assetlinks.json";
  const res = await fetch(base + path);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), await (await fetch(app.base + path)).json());
});

test("another site can't start an unlock", async () => {
  const { helper, asked } = fakeHelper();
  const base = await serveUnlock(helper);
  for (const path of ["/api/unlock/options", "/api/unlock", "/api/unlock/start"]) {
    assert.equal((await post(base, path, {}, { origin: "https://evil.example.com" })).status, 403);
  }
  assert.deepEqual(asked, []);
});

test("visitors ask the server's helper at most once every five seconds between them", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { helper, asked } = fakeHelper();
  const base = await serveUnlock(helper);
  await Promise.all(Array.from({ length: 20 }, () => fetch(`${base}/api/session`)));
  assert.deepEqual(asked, ["status"]);
  vi.setSystemTime(Date.now() + 4_999);
  await fetch(base);
  assert.equal(asked.length, 1);
  vi.setSystemTime(Date.now() + 1);
  await fetch(base);
  assert.equal(asked.length, 2);
});

test("after an unlock, the next visitor sees the new state at once", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const base = await serveUnlock(fakeHelper().helper);
  assert.deepEqual(await (await fetch(`${base}/api/unlock`)).json(), { state: "locked" });
  const { cookie, response } = await signed(base, passkey);
  await post(base, "/api/unlock", { passphrase: PASSPHRASE, response }, cookie);
  assert.deepEqual(await (await fetch(`${base}/api/unlock`)).json(), { state: "open" });
});

test("a helper that can't be reached is said and logged, and asked again later", async () => {
  let down = true;
  const base = await serveUnlock(() => (down ? Promise.reject(new Error("connect ENOENT")) : Promise.resolve("locked")));
  const res = await fetch(`${base}/api/session`);
  assert.deepEqual([res.status, ((await res.json()) as any).code], [503, "helper_unavailable"]);
  assert.deepEqual(errors, [{ event: "unlock_helper_failed", message: "Error: connect ENOENT" }]);
  const page = await fetch(base, { headers: { accept: "text/html" } });
  assert.equal(page.status, 503);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  down = false;
  assert.equal(((await (await fetch(`${base}/api/session`)).json()) as any).code, "locked");
});

test("with no copied passkeys there is no question to answer, and that is said", async () => {
  const base = await serveUnlock(fakeHelper().helper);
  const missing = await post(base, "/api/unlock/options", {});
  assert.deepEqual([missing.status, ((await missing.json()) as any).code], [503, "no_passkeys"]);
  await copyPasskeys(pool, file);
  assert.deepEqual(errors.map((e) => e.event), ["passkey_copy_missing"]);
  assert.match(String(errors[0]?.message), /passkeys\.json/);
  const empty = await post(base, "/api/unlock/options", {});
  assert.deepEqual([empty.status, ((await empty.json()) as any).code], [503, "no_passkeys"]);
  assert.equal(errors.length, 1);
});

test("a copy of the passkeys that can't be read is said to be that, not a missing passkey", async () => {
  const base = await serveUnlock(fakeHelper().helper);
  writeFileSync(file, "[");
  const res = await post(base, "/api/unlock/options", {});
  assert.deepEqual([res.status, ((await res.json()) as any).code], [503, "passkeys_unreadable"]);
  assert.equal(errors[0]?.event, "passkey_copy_unreadable");
});

test("a helper that fails says what to do next, which depends on what it was asked", async () => {
  const passkey = await enrolled();
  await copyPasskeys(pool, file);
  const base = await serveUnlock(() => Promise.reject(new Error("closed")));
  const said = async (path: string) => {
    const { cookie, response } = await signed(base, passkey);
    return ((await (await post(base, path, { passphrase: "x", response }, cookie)).json()) as any).error;
  };
  assert.match(((await (await fetch(`${base}/api/unlock`)).json()) as any).error, /unlock\.sh/);
  assert.match(await said("/api/unlock"), /may be open/);
  // The volume is open by then, so unlock.sh would only refuse.
  const start = await said("/api/unlock/start");
  assert.match(start, /Restart the phone app in Coolify/);
  assert.doesNotMatch(start, /unlock\.sh/);
});

test("adding a passkey in the app copies it for unlocking", async () => {
  const passkey = new SoftPasskey();
  const start = await post(app.base, "/api/auth/register/options", { token: await createEnrollmentToken(pool) });
  const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const response = passkey.create((await start.json()) as any, ORIGIN);
  assert.equal((await post(app.base, "/api/auth/register/verify", { response, label: "Phone" }, { cookie })).status, 200);
  const base = await serveUnlock(fakeHelper().helper);
  const answer = await signed(base, passkey);
  assert.equal((await post(base, "/api/unlock", { passphrase: PASSPHRASE, response: answer.response }, answer.cookie)).status, 200);
});

test("a passkey that couldn't be copied for unlocking is said, not hidden", async () => {
  file = join(dir, "gone", "passkeys.json");
  const passkey = new SoftPasskey();
  const start = await post(app.base, "/api/auth/register/options", { token: await createEnrollmentToken(pool) });
  const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const response = passkey.create((await start.json()) as any, ORIGIN);
  const res = await post(app.base, "/api/auth/register/verify", { response, label: "Phone" }, { cookie });
  assert.deepEqual([res.status, ((await res.json()) as any).code], [500, "passkey_not_copied"]);
  assert.equal(errors[0]?.event, "passkey_copy_failed");
});

test("the copy holds exactly the saved passkeys, replaces the last one whole, and is for its owner only", async () => {
  const first = await enrolled();
  const second = await enrolled();
  await admin.query("update app.passkeys set counter = 41 where id = $1", [first.id]);
  await copyPasskeys(pool, file);
  const rows = await admin.query("select id, public_key, transports from app.passkeys order by id");
  const copied = (await readPasskeyCopy(file)).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(
    copied.map((p) => ({ id: p.id, key: Buffer.from(p.publicKey), transports: p.transports })),
    [...rows.rows].sort((a, b) => (a.id < b.id ? -1 : 1)).map((r) => ({ id: r.id, key: r.public_key, transports: r.transports })),
  );
  assert.equal(copied.find((p) => p.id === first.id)?.counter, 41);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await admin.query("delete from app.passkeys where id = $1", [second.id]);
  await copyPasskeys(pool, file);
  assert.deepEqual((await readPasskeyCopy(file)).map((p) => p.id), [first.id]);
  assert.deepEqual(readdirSync(dir), ["passkeys.json"]);
});

test("a copy that isn't one is refused, and one with every part is read", async () => {
  const entry = { id: "a", publicKey: "AAEC", counter: 3, transports: ["usb"] };
  writeFileSync(file, JSON.stringify([entry]));
  assert.deepEqual(await readPasskeyCopy(file), [{ ...entry, publicKey: new Uint8Array([0, 1, 2]) }]);
  const wrong = [{ id: 1 }, { publicKey: 3 }, { counter: "3" }, { transports: "usb" }].map((part) => [{ ...entry, ...part }]);
  for (const copy of ["text", 0, null, entry, [null], ...wrong]) {
    writeFileSync(file, JSON.stringify(copy));
    await assert.rejects(readPasskeyCopy(file), /passkey copy/, JSON.stringify(copy));
  }
});

/** A Unix socket that answers as the helper does: reads all it's sent, then replies and closes. */
async function socket(reply: (sent: string) => string | null) {
  const path = join(dir, "socket");
  const received: string[] = [];
  let connections = 0;
  let most = 0;
  const server = createSocketServer({ allowHalfOpen: true }, (c) => {
    most = Math.max(most, ++connections);
    let sent = "";
    c.on("data", (chunk) => (sent += chunk.toString("utf8")));
    c.on("error", () => {});
    c.on("close", () => connections--);
    c.on("end", () => {
      received.push(sent);
      const answer = reply(sent);
      if (answer !== null) setTimeout(() => c.end(answer), 5);
    });
  });
  server.listen(path);
  await once(server, "listening");
  closing.push(server);
  return { path, received, most: () => most };
}

test("the helper gets the command on the first line and the passphrase, byte for byte, on the second", async () => {
  const { path, received } = await socket(() => "starting\n");
  const helper = socketHelper(path, 5_000);
  await fc.assert(
    fc.asyncProperty(fc.string({ unit: "grapheme", minLength: 1 }).filter((s) => !/[\n\r\0]/.test(s)), async (passphrase) => {
      received.length = 0;
      assert.equal(await helper("unlock", passphrase), "starting");
      assert.deepEqual(received, [`unlock\n${passphrase}\n`]);
    }),
    { numRuns: 30 },
  );
  received.length = 0;
  await helper("status");
  assert.deepEqual(received, ["status\n"]);
});

test("the helper is asked one thing at a time, and a failure doesn't stop the next", async () => {
  let n = 0;
  const { path, most } = await socket(() => (++n === 1 ? "" : `answer ${n}\n`));
  const helper = socketHelper(path, 5_000);
  const answers = await Promise.allSettled([helper("status"), helper("status"), helper("start")]);
  assert.deepEqual(answers.map((a) => (a.status === "fulfilled" ? a.value : "failed")), ["failed", "answer 2", "answer 3"]);
  assert.equal(most(), 1);
});

test("a helper that is gone, silent or cut short is an error", async () => {
  await assert.rejects(socketHelper(join(dir, "none"), 1_000)("status"), /ENOENT/);
  const silent = await socket(() => null);
  await assert.rejects(socketHelper(silent.path, 50)("status"), /no answer/);
  closing.splice(closing.length - 1, 1)[0]?.close();
  rmSync(silent.path, { force: true });
  const cut = await socket(() => "star");
  await assert.rejects(socketHelper(cut.path, 1_000)("status"), /no answer/);
});

test("the unlock service needs its own settings only", () => {
  const ok = { PORT: "3000", APP_ORIGIN: ORIGIN, ANDROID_CERT_SHA256: APP_CERT, UNLOCK_PASSKEYS_FILE: "/k/p.json", UNLOCK_SOCKET: "/s/socket" };
  assert.deepEqual(loadUnlockConfig(ok), {
    port: 3000,
    appOrigin: ORIGIN,
    rpID: "phone.example.com",
    androidCert: APP_CERT,
    passkeysFile: "/k/p.json",
    socket: "/s/socket",
  });
  for (const name of Object.keys(ok)) assert.throws(() => loadUnlockConfig({ ...ok, [name]: "" }), (e) => e instanceof ConfigError && e.message.startsWith(name));
  assert.equal(loadPasskeysFile(ok), "/k/p.json");
  for (const name of ["UNLOCK_PASSKEYS_FILE", "UNLOCK_SOCKET"]) {
    assert.throws(() => loadUnlockConfig({ ...ok, [name]: "relative" }), (e) => e instanceof ConfigError && e.message === `${name} must be an absolute path`);
  }
});
