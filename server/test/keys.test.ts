import assert from "node:assert/strict";
import { randomBytes, randomInt, webcrypto } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { runInNewContext } from "node:vm";
import { after, before, beforeEach, mock, test } from "node:test";
import pg from "pg";
import { createApp, SESSION_COOKIE } from "../src/app.js";
import { hashToken, newToken } from "../src/auth.js";
import { deviceCode, MAX_PENDING_DEVICES, PROOF_TTL_MS } from "../src/devices.js";
import { KEYS_SCRIPT } from "../src/keysClient.js";
import { migrate } from "../src/migrate.js";
import { open, seal, type Purpose } from "../src/sealed.js";
import { env } from "./helpers/env.js";
import { NO_TWILIO, TWILIO } from "./helpers/twilio.js";

const ORIGIN = "https://phone.example.com";
const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let server: Server;
let base: string;

/** The page script, run in a fresh context like a new browser tab. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pageKeys(): any {
  const context: Record<string, unknown> = { crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob };
  runInNewContext(KEYS_SCRIPT, context);
  return context.PrivateVoipKeys;
}
const K = pageKeys();

before(async () => {
  await migrate(env("TEST_OWNER_URL"));
  const app = createApp(pool, { appOrigin: ORIGIN, rpID: "phone.example.com" }, TWILIO, NO_TWILIO);
  server = createServer((req, res) => app.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.account_key, app.devices cascade");
});

class HttpFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A signed-in browser session, as the page script's API. */
async function signedIn() {
  const token = newToken();
  const passkey = randomBytes(16).toString("base64url");
  await admin.query("insert into app.passkeys (id, public_key, label) values ($1, '\\x00', 'test')", [passkey]);
  await admin.query("insert into app.sessions (token_hash, passkey_id, expires_at) values ($1, $2, now() + interval '1 hour')", [
    hashToken(token),
    passkey,
  ]);
  async function call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { cookie: `${SESSION_COOKIE}=${token}` };
    if (method === "POST") Object.assign(headers, { origin: ORIGIN, "content-type": "application/json" });
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new HttpFailure(res.status, String(data.error));
    return data;
  }
  return { get: (path: string) => call("GET", path), post: (path: string, body: unknown = {}) => call("POST", path, body) };
}

type Api = Awaited<ReturnType<typeof signedIn>>;

function memoryStore() {
  let saved: unknown;
  return { get: async () => saved, put: async (d: unknown) => void (saved = d) };
}

/** A browser on a fresh device: its own key store and session. */
async function newDevice(label: string) {
  const api = await signedIn();
  const store = memoryStore();
  const load = () => K.loadDevice(api, store, label);
  return { api, store, label, load, ...(await load()) };
}

async function setUpFirst() {
  const first = await newDevice("Phone A");
  assert.equal(first.state.setUp, false);
  const started = await K.startSetup(first.device);
  await K.finishSetup(first.api, started, started.recoveryText, "Phone A");
  return { ...first, ...(await first.load()), recoveryText: started.recoveryText as string };
}

const rejectsWith = (p: Promise<unknown>, status: number) =>
  assert.rejects(p, (err: unknown) => err instanceof HttpFailure && err.status === status);

/** A text the server has sealed to the account key, as slice 5 will. */
function historyText(state: { accountPublicKey: string }, text = "meet at 7, door code 4411") {
  const aad = Buffer.from("message-1|inbound");
  return { box: seal(Buffer.from(state.accountPublicKey, "base64url"), Buffer.from(text), "message", aad), aad, text };
}

async function readHistory(device: { device: unknown; state: unknown }, item: ReturnType<typeof historyText>): Promise<string> {
  const key = await K.accountKey(device.device, device.state);
  return Buffer.from(await K.openMessage(key, device.state, item.box, item.aad)).toString();
}

async function rawKeyPair() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    privateKey: pair.privateKey,
    privateRaw: Buffer.from(jwk.d ?? "", "base64url"),
    publicRaw: new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey)),
  };
}

test("server and page open each other's sealed boxes, and any change to a box, key, purpose or label breaks it", async () => {
  const me = await rawKeyPair();
  const other = await rawKeyPair();
  for (const size of [0, 1, 31, 32, 33, 1000, 5000, ...Array.from({ length: 12 }, () => randomInt(0, 3000))]) {
    const plaintext = randomBytes(size);
    const aad = randomBytes(randomInt(0, 40));
    const purpose: Purpose = size % 2 === 0 ? "message" : "account-key";
    const fromServer = seal(me.publicRaw, plaintext, purpose, aad);
    const fromPage = Buffer.from(await K.seal(me.publicRaw, plaintext, purpose, aad));
    assert.deepEqual(Buffer.from(await K.open(me.privateKey, me.publicRaw, fromServer, purpose, aad)), plaintext);
    assert.deepEqual(open(me.privateRaw, fromPage, purpose, aad), plaintext);

    for (const box of [fromServer, fromPage]) {
      const flipped = Buffer.from(box);
      const at = randomInt(1, flipped.length);
      flipped[at] = (flipped[at] ?? 0) ^ (1 << randomInt(0, 8));
      assert.throws(() => open(me.privateRaw, flipped, purpose, aad));
      await assert.rejects(K.open(me.privateKey, me.publicRaw, flipped, purpose, aad));
      assert.throws(() => open(other.privateRaw, box, purpose, aad));
      await assert.rejects(K.open(other.privateKey, other.publicRaw, box, purpose, aad));
      assert.throws(() => open(me.privateRaw, box, "device-proof", aad));
      await assert.rejects(K.open(me.privateKey, me.publicRaw, box, "device-proof", aad));
      assert.throws(() => open(me.privateRaw, box, purpose, Buffer.concat([aad, Buffer.of(0)])));
      await assert.rejects(K.open(me.privateKey, me.publicRaw, box, purpose, Buffer.concat([aad, Buffer.of(0)])));
    }
  }
});

test("a recovery key reads back however it's typed, and one wrong character is caught", async () => {
  for (let i = 0; i < 20; i++) {
    const key = randomBytes(32);
    const text: string = await K.recoveryText(key);
    assert.match(text, /^([0-9A-Z]{4}-){13}[0-9A-Z]$/);
    assert.deepEqual(Buffer.from(await K.parseRecovery(text)), key);
    assert.deepEqual(Buffer.from(await K.parseRecovery(` ${text.toLowerCase().replaceAll("-", " ")} `)), key);
    await assert.rejects(K.parseRecovery(text.slice(0, -1)));
  }
});

test("every single-character typo in a recovery key is caught, wherever it is", async () => {
  const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  for (let i = 0; i < 3; i++) {
    const text: string = await K.recoveryText(randomBytes(32));
    for (let pos = 0; pos < text.length; pos++) {
      if (text[pos] === "-") continue;
      for (const c of BASE32) {
        if (c === text[pos]) continue;
        await assert.rejects(K.parseRecovery(text.slice(0, pos) + c + text.slice(pos + 1)), `typo ${c} at ${pos}`);
      }
    }
  }
});

test("the server and the page show the same code for a device", async () => {
  for (let i = 0; i < 10; i++) {
    const { publicRaw } = await rawKeyPair();
    assert.equal(await K.deviceCode(publicRaw), deviceCode(publicRaw));
  }
});

test("a new device reads history only after an approved device approves it or with the recovery key", async () => {
  const a = await setUpFirst();
  assert.equal(a.state.device.status, "approved");
  assert.equal(a.state.device.approvedVia, "setup");
  const item = historyText(a.state);
  assert.equal(await readHistory(a, item), item.text);

  // B is new: it can't read history, by itself or by approving itself.
  const b = await newDevice("Laptop B");
  assert.equal(b.state.device.status, "pending");
  assert.equal(b.state.device.wrappedAccountKey, null);
  await assert.rejects(readHistory(b, item));
  await assert.rejects(K.open(b.device.privateKey, b.device.publicRaw, item.box, "message", item.aad));
  const selfWrap = Buffer.from(await K.seal(b.device.publicRaw, randomBytes(138), "account-key", b.device.publicRaw));
  await rejectsWith(b.api.post("/api/devices/approve", { deviceId: b.state.device.id, wrappedAccountKey: selfWrap.toString("base64url") }), 403);
  assert.equal((await b.load()).state.device.status, "pending");

  // A sees B waiting with the code B shows, and approves it.
  const waiting = ((await a.api.get("/api/devices")) as unknown as { id: string; status: string; publicKey: string }[]).filter(
    (d) => d.status === "pending",
  );
  assert.equal(waiting.length, 1);
  assert.equal(await K.deviceCode(K.unb64url(waiting[0]?.publicKey)), b.code);
  await K.approve(a.api, a.device, a.state, waiting[0]);
  const bNow = { ...b, ...(await b.load()) };
  assert.equal(bNow.state.device.approvedVia, "device");
  assert.equal(await readHistory(bNow, item), item.text);

  // C uses the recovery key; a different, well-formed key gets nowhere.
  const c = await newDevice("Phone C");
  const wrongKey = await K.recoveryText(randomBytes(32));
  await assert.rejects(K.recover(c.api, c.device, c.state, wrongKey), /doesn't match/);
  assert.equal((await c.load()).state.device.status, "pending");
  await K.recover(c.api, c.device, c.state, a.recoveryText);
  const cNow = { ...c, ...(await c.load()) };
  assert.equal(cNow.state.device.approvedVia, "recovery");
  assert.equal(await readHistory(cNow, item), item.text);
});

test("the server never holds the recovery key or an unsealed account key", async () => {
  const a = await setUpFirst();
  const recovery = Buffer.from(await K.parseRecovery(a.recoveryText));
  const dump = await admin.query<{ v: Buffer }>(
    `select public_key as v from app.account_key union all select recovery_wrap from app.account_key
     union all select recovery_verifier_hash from app.account_key union all select wrapped_account_key from app.devices`,
  );
  assert.ok(dump.rows.length >= 4);
  for (const { v } of dump.rows) assert.equal(v.indexOf(recovery), -1);
  // An unsealed P-256 PKCS#8 key starts with this header.
  const pkcs8Header = Buffer.from("308187020100301306072a8648ce3d020106082a8648ce3d030107", "hex");
  for (const { v } of dump.rows) assert.equal(v.indexOf(pkcs8Header), -1);
});

test("setup confirms the recovery key was saved and happens once", async () => {
  const a = await newDevice("Phone A");
  const started = await K.startSetup(a.device);
  await assert.rejects(K.finishSetup(a.api, started, await K.recoveryText(randomBytes(32)), "x"), /doesn't match/);
  assert.equal((await a.api.get("/api/keys")).setUp, false);
  await K.finishSetup(a.api, started, started.recoveryText, "Phone A");

  const b = await newDevice("Phone B");
  const again = await K.startSetup(b.device);
  await rejectsWith(b.api.post("/api/keys/setup", { ...again.payload, label: "B" }), 409);
});

test("a device has to be set up before others can join", async () => {
  const a = await newDevice("Phone A");
  await rejectsWith(a.api.post("/api/devices/hello", { publicKey: K.b64url(a.device.publicRaw) }), 409);
});

test("a session uses a known device only by proving it holds that device's key", async () => {
  const a = await setUpFirst();

  // A new session in the same browser proves the key and gets the approved device back.
  const again = await signedIn();
  const reloaded = await K.loadDevice(again, a.store, "Phone A");
  assert.equal(reloaded.state.device.id, a.state.device.id);
  assert.equal(reloaded.state.device.status, "approved");

  // Someone with only the public key can't.
  const thief = await signedIn();
  const hello = (await thief.post("/api/devices/hello", { publicKey: K.b64url(a.device.publicRaw) })) as {
    prove: { deviceId: string; sealedToken: string; ticket: string };
  };
  await rejectsWith(thief.post("/api/devices/prove", { deviceId: hello.prove.deviceId, token: newToken(), ticket: hello.prove.ticket }), 403);

  // Nor by replaying a proof made for another session.
  const owner = await signedIn();
  const asked = (await owner.post("/api/devices/hello", { publicKey: K.b64url(a.device.publicRaw) })) as typeof hello;
  const token = Buffer.from(
    await K.open(a.device.privateKey, a.device.publicRaw, K.unb64url(asked.prove.sealedToken), "device-proof", Buffer.from(asked.prove.deviceId)),
  ).toString();
  await rejectsWith(thief.post("/api/devices/prove", { deviceId: asked.prove.deviceId, token, ticket: asked.prove.ticket }), 403);
  await rejectsWith(thief.post("/api/devices/approve", { deviceId: a.state.device.id, wrappedAccountKey: a.state.device.wrappedAccountKey }), 403);

  // A proof answered too late is refused, and the right one in time works.
  const realNow = Date.now();
  const late = mock.method(Date, "now", () => realNow + PROOF_TTL_MS + 1000);
  await rejectsWith(owner.post("/api/devices/prove", { deviceId: asked.prove.deviceId, token, ticket: asked.prove.ticket }), 403);
  late.mock.restore();
  await owner.post("/api/devices/prove", { deviceId: asked.prove.deviceId, token, ticket: asked.prove.ticket });
  assert.equal(((await owner.get("/api/keys")) as { device: { id: string } }).device.id, a.state.device.id);
});

test("only an approved device approves or turns away a waiting one", async () => {
  const a = await setUpFirst();
  const b = await newDevice("B");
  const c = await newDevice("C");
  const wrap = Buffer.from(await K.seal(c.device.publicRaw, randomBytes(138), "account-key", c.device.publicRaw)).toString("base64url");
  await rejectsWith(b.api.post("/api/devices/approve", { deviceId: c.state.device.id, wrappedAccountKey: wrap }), 403);
  await rejectsWith(b.api.post("/api/devices/reject", { deviceId: c.state.device.id }), 403);
  await rejectsWith(a.api.post("/api/devices/approve", { deviceId: a.state.device.id, wrappedAccountKey: wrap }), 409);
  await rejectsWith(a.api.post("/api/devices/recover", { recoveryVerifier: K.b64url(randomBytes(32)), wrappedAccountKey: wrap }), 403);

  await a.api.post("/api/devices/reject", { deviceId: c.state.device.id });
  assert.equal((await admin.query("select 1 from app.devices where id = $1", [c.state.device.id])).rowCount, 0);
  await rejectsWith(a.api.post("/api/devices/reject", { deviceId: c.state.device.id }), 409);
});

test("keys and sealed copies that aren't well formed are refused", async () => {
  const a = await setUpFirst();
  const offCurve = Buffer.alloc(65, 7);
  offCurve[0] = 4;
  await rejectsWith(a.api.post("/api/devices/hello", { publicKey: offCurve.toString("base64url") }), 400);
  await rejectsWith(a.api.post("/api/devices/hello", { publicKey: "not base64!" }), 400);
  const b = await newDevice("B");
  for (const wrappedAccountKey of [K.b64url(randomBytes(10)), K.b64url(randomBytes(600)), 5]) {
    await rejectsWith(a.api.post("/api/devices/approve", { deviceId: b.state.device.id, wrappedAccountKey }), 400);
  }
  await rejectsWith(a.api.post("/api/devices/approve", { deviceId: "x'; drop table app.devices; --", wrappedAccountKey: a.state.device.wrappedAccountKey }), 400);
});

test(`at most ${MAX_PENDING_DEVICES} devices wait for approval at once`, async () => {
  const a = await setUpFirst();
  for (let i = 0; i < MAX_PENDING_DEVICES; i++) {
    const { publicRaw } = await rawKeyPair();
    await a.api.post("/api/devices/hello", { publicKey: K.b64url(publicRaw) });
  }
  const { publicRaw } = await rawKeyPair();
  await rejectsWith(a.api.post("/api/devices/hello", { publicKey: K.b64url(publicRaw) }), 429);
});
