import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, test, vi } from "vitest";
import { findSession, hashToken, newToken, type Session } from "../src/auth.js";
import {
  approve,
  DeviceError,
  hello,
  keyState,
  listDevices,
  MAX_PENDING_DEVICES,
  PROOF_TTL_MS,
  prove,
  recover,
  reject,
  requireApprovedDevice,
  setUpAccount,
} from "../src/devices.js";
import { open, seal } from "../src/sealed.js";
import { env } from "./helpers/env.js";

const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.devices, app.account_key cascade");
  await admin.query("insert into app.passkeys (id, public_key, counter, transports, label) values ('pk', '\\x00', 0, '{}', 'Phone')");
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");

function keyPair() {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  return { publicKey, privateKey: ecdh.getPrivateKey() };
}

/** A new signed-in session with no device yet. */
async function session(): Promise<Session> {
  const token = newToken();
  await admin.query("insert into app.sessions (token_hash, passkey_id, expires_at) values ($1, 'pk', now() + interval '1 hour')", [hashToken(token)]);
  const s = await findSession(pool, token);
  assert.ok(s);
  return s;
}

const reload = async (s: Session) => {
  const row = await admin.query("select device_id from app.sessions where token_hash = $1", [s.tokenHash]);
  return { ...s, deviceId: row.rows[0].device_id as string | null };
};

const account = keyPair();
const box = (size = 120) => {
  const b = seal(account.publicKey, randomBytes(Math.max(0, size - 94)), "account-key", Buffer.alloc(0));
  assert.equal(b.length, size);
  return b;
};
const recoveryWrap = (size = 60, first = 1) => Buffer.concat([Buffer.from([first]), randomBytes(size - 1)]);
const verifier = Buffer.alloc(32, 7);

function setupInput(over: Record<string, unknown> = {}) {
  return {
    accountPublicKey: b64(account.publicKey),
    devicePublicKey: b64(keyPair().publicKey),
    wrappedAccountKey: b64(box()),
    recoveryWrap: b64(recoveryWrap()),
    recoveryVerifier: b64(verifier),
    label: "Laptop",
    ...over,
  };
}

async function refused(p: Promise<unknown>, status: number, message: string) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof DeviceError, String(err));
    assert.deepEqual([err.status, err.message], [status, message]);
    return true;
  });
}

/** A session on the first, approved device. */
async function firstDevice(over: Record<string, unknown> = {}) {
  const s = await session();
  await setUpAccount(pool, s, setupInput(over));
  return reload(s);
}

/** A session on a new pending device, with its key pair. */
async function pendingDevice(label?: string) {
  const s = await session();
  const pair = keyPair();
  const out = await hello(pool, s, { publicKey: b64(pair.publicKey), ...(label === undefined ? {} : { label }) });
  assert.ok("deviceId" in out);
  return { session: await reload(s), pair, id: out.deviceId };
}

test("each setup field names itself when it isn't base64url or isn't valid", async () => {
  const s = await session();
  for (const name of ["accountPublicKey", "devicePublicKey", "wrappedAccountKey", "recoveryWrap", "recoveryVerifier"]) {
    for (const value of [undefined, 5, "", "ab+c", "ab/c", "abc=", " abc", "abc "]) {
      await refused(setUpAccount(pool, s, setupInput({ [name]: value })), 400, `${name} must be base64url`);
    }
    await refused(setUpAccount(pool, s, setupInput({ [name]: b64(Buffer.alloc(3, 2)) })), 400, `${name} is not valid`);
  }
  assert.equal((await admin.query("select 1 from app.account_key")).rowCount, 0);
});

test("a sealed copy may be at most 512 bytes, and the recovery copy 29 to 512 bytes starting with version 1", async () => {
  const s = await session();
  await refused(setUpAccount(pool, s, setupInput({ wrappedAccountKey: b64(box(513)) })), 400, "wrappedAccountKey is not valid");
  for (const wrap of [recoveryWrap(28), recoveryWrap(513), recoveryWrap(60, 2), recoveryWrap(60, 0)]) {
    await refused(setUpAccount(pool, s, setupInput({ recoveryWrap: b64(wrap) })), 400, "recoveryWrap is not valid");
  }
  for (const v of [Buffer.alloc(31), Buffer.alloc(33)]) {
    await refused(setUpAccount(pool, s, setupInput({ recoveryVerifier: b64(v) })), 400, "recoveryVerifier is not valid");
  }
  await setUpAccount(pool, s, setupInput({ wrappedAccountKey: b64(box(512)), recoveryWrap: b64(recoveryWrap(29)) }));
  await admin.query("truncate app.account_key, app.devices cascade");
  await setUpAccount(pool, s, setupInput({ recoveryWrap: b64(recoveryWrap(512)) }));
});

test("encryption is set up once; the first device is approved, bound to the session, and named", async () => {
  const s = await firstDevice({ label: undefined });
  await refused(setUpAccount(pool, s, setupInput()), 409, "Encryption is already set up; reload the page");
  const [device] = await listDevices(pool, s);
  assert.deepEqual([device!.label, device!.status, device!.approvedVia, device!.current], ["First device", "approved", "setup", true]);
  assert.equal(await requireApprovedDevice(pool, s), s.deviceId);
});

test("a device can't introduce itself before setup; a new one waits for approval, named, and only it is current", async () => {
  const s = await session();
  await refused(hello(pool, s, { publicKey: b64(keyPair().publicKey) }), 409, "Set up encryption first");
  await refused(hello(pool, s, { publicKey: "x+" }), 400, "publicKey must be base64url");
  const first = await firstDevice();
  const other = await pendingDevice();
  const list = await listDevices(pool, other.session);
  assert.deepEqual(
    list.map((d) => [d.label, d.status, d.current]),
    [
      ["Laptop", "approved", false],
      ["New device", "pending", true],
    ],
  );
  assert.deepEqual(
    (await listDevices(pool, first)).map((d) => d.current),
    [true, false],
  );
  await refused(requireApprovedDevice(pool, other.session), 403, "Only an approved device can do this");
  await refused(requireApprovedDevice(pool, await session()), 403, "Only an approved device can do this");
  const state = await keyState(pool, other.session);
  assert.ok(state.setUp);
  assert.equal(state.device?.wrappedAccountKey, null);
  assert.equal(state.device?.current, true);
});

test("ten devices may wait at once; the eleventh is turned away", async () => {
  await firstDevice();
  for (let i = 0; i < MAX_PENDING_DEVICES; i++) await pendingDevice(`d${i}`);
  await refused(hello(pool, await session(), { publicKey: b64(keyPair().publicKey) }), 429, "Too many devices waiting for approval; reject some first");
});

async function proof(s: Session, pair: { publicKey: Buffer; privateKey: Buffer }) {
  const out = await hello(pool, s, { publicKey: b64(pair.publicKey) });
  assert.ok("prove" in out);
  const token = open(pair.privateKey, Buffer.from(out.prove.sealedToken, "base64url"), "device-proof", Buffer.from(out.prove.deviceId)).toString();
  return { deviceId: out.prove.deviceId, token, ticket: out.prove.ticket };
}

test("a known device key is proven by opening its sealed token, which binds the session and marks the device seen", async () => {
  await firstDevice();
  const { pair, id } = await pendingDevice();
  await admin.query("update app.devices set last_seen_at = now() - interval '1 day' where id = $1", [id]);
  const s = await session();
  const p = await proof(s, pair);
  assert.equal(p.deviceId, id);
  await prove(pool, s, p);
  assert.equal((await reload(s)).deviceId, id);
  const seen = await admin.query("select last_seen_at > now() - interval '1 minute' as fresh from app.devices where id = $1", [id]);
  assert.equal(seen.rows[0].fresh, true);
});

test("a proof with any part wrong or out of shape is refused", async () => {
  await firstDevice();
  const { pair } = await pendingDevice();
  const s = await session();
  const p = await proof(s, pair);
  const denied = "This device couldn't be confirmed; reload the page";
  const [issued = "", mac = ""] = p.ticket.split(".");
  const bad: Record<string, unknown>[] = [
    { ...p, deviceId: 5 },
    { ...p, deviceId: [p.deviceId] },
    { ...p, deviceId: `${p.deviceId}x` },
    { ...p, token: 5 },
    { ...p, token: [p.token] },
    { ...p, token: `${p.token}x` },
    { ...p, ticket: 5 },
    { ...p, ticket: `x${p.ticket}` },
    { ...p, ticket: `${p.ticket}x` },
    { ...p, ticket: `${issued}.${mac.slice(0, -1)}${mac.endsWith("A") ? "B" : "A"}` },
    { ...p, token: newToken() },
    { ...p, deviceId: "A".repeat(22) },
  ];
  for (const input of bad) await refused(prove(pool, s, input), 403, denied);
  await refused(prove(pool, await session(), p), 403, denied);
  assert.equal((await reload(s)).deviceId, null);
});

test("a proof counts from the moment it is issued until exactly five minutes later", async () => {
  await firstDevice();
  const { pair, id } = await pendingDevice();
  const denied = "This device couldn't be confirmed; reload the page";
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now });
  const s = await session();
  const p = await proof(s, pair);
  await prove(pool, s, p);
  vi.setSystemTime(now + PROOF_TTL_MS);
  await prove(pool, s, p);
  vi.setSystemTime(now + PROOF_TTL_MS + 1);
  await refused(prove(pool, s, p), 403, denied);
  vi.setSystemTime(now - 1);
  await refused(prove(pool, s, p), 403, denied);
  vi.setSystemTime(now);
  await admin.query("delete from app.devices where id = $1", [id]);
  await refused(prove(pool, s, p), 403, denied);
});

test("only an approved device approves or rejects, and only a device that is waiting", async () => {
  const first = await firstDevice();
  const a = await pendingDevice();
  const b = await pendingDevice();
  for (const deviceId of [undefined, 5, [a.id], `${a.id}x`, "short"]) {
    await refused(approve(pool, first, { deviceId, wrappedAccountKey: b64(box()) }), 400, "deviceId is not valid");
    await refused(reject(pool, first, { deviceId }), 400, "deviceId is not valid");
  }
  await refused(approve(pool, a.session, { deviceId: b.id, wrappedAccountKey: b64(box()) }), 403, "Only an approved device can do this");
  await refused(reject(pool, a.session, { deviceId: b.id }), 403, "Only an approved device can do this");
  await approve(pool, first, { deviceId: a.id, wrappedAccountKey: b64(box()) });
  await refused(approve(pool, first, { deviceId: a.id, wrappedAccountKey: b64(box()) }), 409, "That device isn't waiting for approval");
  await refused(reject(pool, first, { deviceId: a.id }), 409, "That device isn't waiting for approval");
  await reject(pool, first, { deviceId: b.id });
  await refused(reject(pool, first, { deviceId: b.id }), 409, "That device isn't waiting for approval");
  const row = await admin.query("select approved_via, approved_by from app.devices where id = $1", [a.id]);
  assert.deepEqual(row.rows[0], { approved_via: "device", approved_by: first.deviceId });
});

test("the recovery key approves the device asking, once, and a wrong key or no account is refused", async () => {
  const lone = await session();
  await refused(recover(pool, lone, { recoveryVerifier: b64(verifier), wrappedAccountKey: b64(box()) }), 403, "That recovery key doesn't match");
  await firstDevice();
  await refused(recover(pool, lone, { recoveryVerifier: b64(Buffer.alloc(32, 8)), wrappedAccountKey: b64(box()) }), 403, "That recovery key doesn't match");
  await refused(recover(pool, lone, { recoveryVerifier: b64(verifier), wrappedAccountKey: b64(box()) }), 409, "Reload the page and try again");
  const a = await pendingDevice();
  await recover(pool, a.session, { recoveryVerifier: b64(verifier), wrappedAccountKey: b64(box()) });
  assert.equal((await admin.query("select approved_via from app.devices where id = $1", [a.id])).rows[0].approved_via, "recovery");
  await refused(recover(pool, a.session, { recoveryVerifier: b64(verifier), wrappedAccountKey: b64(box()) }), 409, "This device is already approved");
});
