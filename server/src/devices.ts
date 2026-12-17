// Device keys, device approval and the recovery key.
//
// The server holds public keys and sealed copies only. A device can read history once it
// has a copy of the account private key sealed to its own device key, and only a device
// that already has the account private key (or the recovery key) can make that copy.
// The approved/pending state kept here is a second line: it decides which sessions may
// approve others, but it can't give a device the key.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { cleanLabel, type Session } from "./auth.js";
import { isBox, isPublicKey, seal } from "./sealed.js";

/** Pending devices allowed at once, so a session can't fill the table. */
export const MAX_PENDING_DEVICES = 10;
export const PROOF_TTL_MS = 5 * 60 * 1000;
const MAX_BOX_BYTES = 512;
const VERIFIER_BYTES = 32;
const DEVICE_ID = /^[A-Za-z0-9_-]{22}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
// Signs device proof tickets. A new key on each start only ends proofs in progress.
const PROOF_KEY = randomBytes(32);
const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export class DeviceError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 429,
    message: string,
  ) {
    super(message);
  }
}

const bad = (message: string) => new DeviceError(400, message);

function bytes(value: unknown, name: string, check: (b: Buffer) => boolean): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw bad(`${name} must be base64url`);
  const b = Buffer.from(value, "base64url");
  if (!check(b)) throw bad(`${name} is not valid`);
  return b;
}

const publicKey = (v: unknown, name: string) => bytes(v, name, isPublicKey);
const box = (v: unknown, name: string) => bytes(v, name, (b) => isBox(b) && b.length <= MAX_BOX_BYTES);

function deviceId(v: unknown): string {
  if (typeof v !== "string" || !DEVICE_ID.test(v)) throw bad("deviceId is not valid");
  return v;
}

/** Eight characters both devices show, so you can tell you're approving the right one. */
export function deviceCode(publicKeyRaw: Uint8Array): string {
  const h = createHash("sha256").update(publicKeyRaw).digest();
  let bits = 0n;
  for (const b of h.subarray(0, 5)) bits = (bits << 8n) | BigInt(b);
  let code = "";
  for (let i = 7; i >= 0; i--) code += BASE32[Number((bits >> BigInt(i * 5)) & 31n)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest();

interface DeviceRow {
  id: string;
  public_key: Buffer;
  label: string;
  wrapped_account_key: Buffer | null;
  approved_via: string | null;
  created_at: Date;
  last_seen_at: Date;
}

function deviceView(row: DeviceRow, currentId: string | null) {
  return {
    id: row.id,
    label: row.label,
    publicKey: row.public_key.toString("base64url"),
    code: deviceCode(row.public_key),
    status: row.wrapped_account_key === null ? "pending" : "approved",
    approvedVia: row.approved_via,
    createdAt: row.created_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    current: row.id === currentId,
  };
}

/** What the page needs to pick its next step. */
export async function keyState(db: pg.Pool, session: Session) {
  const account = await db.query<{ public_key: Buffer; recovery_wrap: Buffer }>("select public_key, recovery_wrap from account_key");
  const a = account.rows[0];
  if (a === undefined) return { setUp: false as const };
  const device =
    session.deviceId === null
      ? undefined
      : (await db.query<DeviceRow>("select * from devices where id = $1", [session.deviceId])).rows[0];
  return {
    setUp: true as const,
    accountPublicKey: a.public_key.toString("base64url"),
    recoveryWrap: a.recovery_wrap.toString("base64url"),
    device:
      device === undefined
        ? null
        : { ...deviceView(device, device.id), wrappedAccountKey: device.wrapped_account_key?.toString("base64url") ?? null },
  };
}

export async function listDevices(db: pg.Pool, session: Session) {
  const rows = await db.query<DeviceRow>("select * from devices order by created_at");
  return rows.rows.map((r) => deviceView(r, session.deviceId));
}

async function inTransaction<T>(db: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

const bindSession = (client: pg.PoolClient | pg.Pool, session: Session, deviceId: string) =>
  client.query("update sessions set device_id = $2 where token_hash = $1", [session.tokenHash, deviceId]);

/**
 * First device: creates the account key. The page made the account key pair, sealed its
 * private key to this device and to the recovery key, and only sends those copies.
 */
export async function setUpAccount(db: pg.Pool, session: Session, input: Record<string, unknown>): Promise<void> {
  const accountPublicKey = publicKey(input.accountPublicKey, "accountPublicKey");
  const devicePublicKey = publicKey(input.devicePublicKey, "devicePublicKey");
  const wrapped = box(input.wrappedAccountKey, "wrappedAccountKey");
  const recoveryWrap = bytes(input.recoveryWrap, "recoveryWrap", (b) => b.length >= 29 && b.length <= MAX_BOX_BYTES && b[0] === 1);
  const verifier = bytes(input.recoveryVerifier, "recoveryVerifier", (b) => b.length === VERIFIER_BYTES);
  const id = randomBytes(16).toString("base64url");
  await inTransaction(db, async (client) => {
    const made = await client.query(
      "insert into account_key (public_key, recovery_wrap, recovery_verifier_hash) values ($1, $2, $3) on conflict (id) do nothing",
      [accountPublicKey, recoveryWrap, sha256(verifier)],
    );
    if (made.rowCount === 0) throw new DeviceError(409, "Encryption is already set up; reload the page");
    await client.query(
      `insert into devices (id, public_key, label, wrapped_account_key, approved_via, approved_at)
       values ($1, $2, $3, $4, 'setup', now())`,
      [id, devicePublicKey, cleanLabel(input.label, "First device"), wrapped],
    );
    await bindSession(client, session, id);
  });
}

function proofMac(deviceId: string, session: Session, issuedAt: string, tokenHash: Buffer): string {
  return createHmac("sha256", PROOF_KEY)
    .update(`${deviceId}|${session.tokenHash.toString("hex")}|${issuedAt}|${tokenHash.toString("hex")}`)
    .digest("base64url");
}

/**
 * The page introduces its device key. A new key becomes a pending device tied to this
 * session. A known key has to be proven first: the answer is a token sealed to that key.
 */
export async function hello(db: pg.Pool, session: Session, input: Record<string, unknown>) {
  const key = publicKey(input.publicKey, "publicKey");
  const account = await db.query("select 1 from account_key");
  if (account.rowCount === 0) throw new DeviceError(409, "Set up encryption first");
  const known = await db.query<{ id: string }>("select id from devices where public_key = $1", [key]);
  const existing = known.rows[0];
  if (existing !== undefined) {
    const token = randomBytes(32);
    const issuedAt = String(Date.now());
    const sealedToken = seal(key, Buffer.from(token.toString("base64url")), "device-proof", Buffer.from(existing.id));
    return {
      prove: {
        deviceId: existing.id,
        sealedToken: sealedToken.toString("base64url"),
        ticket: `${issuedAt}.${proofMac(existing.id, session, issuedAt, sha256(Buffer.from(token.toString("base64url"))))}`,
      },
    };
  }
  const id = randomBytes(16).toString("base64url");
  await inTransaction(db, async (client) => {
    // One at a time, so two starts can't both slip under the limit.
    await client.query("lock table devices in share row exclusive mode");
    const pending = await client.query<{ n: string }>("select count(*) as n from devices where wrapped_account_key is null");
    if (Number(pending.rows[0]?.n) >= MAX_PENDING_DEVICES) {
      throw new DeviceError(429, "Too many devices waiting for approval; reject some first");
    }
    await client.query("insert into devices (id, public_key, label) values ($1, $2, $3)", [
      id,
      key,
      cleanLabel(input.label, "New device"),
    ]);
    await bindSession(client, session, id);
  });
  return { deviceId: id };
}

/** Ties the session to a known device once the page has opened the sealed token. */
export async function prove(db: pg.Pool, session: Session, input: Record<string, unknown>): Promise<void> {
  const { deviceId: id, token, ticket } = input;
  const denied = new DeviceError(403, "This device couldn't be confirmed; reload the page");
  if (typeof id !== "string" || !DEVICE_ID.test(id)) throw denied;
  if (typeof token !== "string" || !TOKEN.test(token) || typeof ticket !== "string") throw denied;
  const match = /^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
  if (match === null) throw denied;
  const [, issuedAt = "", mac = ""] = match;
  const age = Date.now() - Number(issuedAt);
  if (age < 0 || age > PROOF_TTL_MS) throw denied;
  const expected = Buffer.from(proofMac(id, session, issuedAt, sha256(Buffer.from(token))));
  if (!timingSafeEqual(expected, Buffer.from(mac))) throw denied;
  const bound = await db.query(
    "update sessions set device_id = $2 where token_hash = $1 and exists (select 1 from devices where id = $2)",
    [session.tokenHash, id],
  );
  if (bound.rowCount === 0) throw denied;
  await db.query("update devices set last_seen_at = now() where id = $1", [id]);
}

/** The session's device id, if that device is approved; a 403 DeviceError otherwise. */
export async function requireApprovedDevice(db: pg.Pool, session: Session): Promise<string> {
  if (session.deviceId !== null) {
    const row = await db.query("select 1 from devices where id = $1 and wrapped_account_key is not null", [session.deviceId]);
    if (row.rowCount === 1) return session.deviceId;
  }
  throw new DeviceError(403, "Only an approved device can do this");
}

/** An approved device hands a pending one its sealed copy of the account key. */
export async function approve(db: pg.Pool, session: Session, input: Record<string, unknown>): Promise<void> {
  const approver = await requireApprovedDevice(db, session);
  const target = deviceId(input.deviceId);
  const wrapped = box(input.wrappedAccountKey, "wrappedAccountKey");
  const done = await db.query(
    `update devices set wrapped_account_key = $2, approved_via = 'device', approved_by = $3, approved_at = now()
      where id = $1 and wrapped_account_key is null`,
    [target, wrapped, approver],
  );
  if (done.rowCount === 0) throw new DeviceError(409, "That device isn't waiting for approval");
}

/** A pending device that holds the recovery key approves itself. */
export async function recover(db: pg.Pool, session: Session, input: Record<string, unknown>): Promise<void> {
  const verifier = bytes(input.recoveryVerifier, "recoveryVerifier", (b) => b.length === VERIFIER_BYTES);
  const wrapped = box(input.wrappedAccountKey, "wrappedAccountKey");
  const stored = await db.query<{ recovery_verifier_hash: Buffer }>("select recovery_verifier_hash from account_key");
  const hash = stored.rows[0]?.recovery_verifier_hash;
  if (hash === undefined || !timingSafeEqual(hash, sha256(verifier))) {
    throw new DeviceError(403, "That recovery key doesn't match");
  }
  if (session.deviceId === null) throw new DeviceError(409, "Reload the page and try again");
  const done = await db.query(
    `update devices set wrapped_account_key = $2, approved_via = 'recovery', approved_at = now()
      where id = $1 and wrapped_account_key is null`,
    [session.deviceId, wrapped],
  );
  if (done.rowCount === 0) throw new DeviceError(409, "This device is already approved");
}

/** An approved device turns away a pending one. */
export async function reject(db: pg.Pool, session: Session, input: Record<string, unknown>): Promise<void> {
  await requireApprovedDevice(db, session);
  const target = deviceId(input.deviceId);
  const done = await db.query("delete from devices where id = $1 and wrapped_account_key is null", [target]);
  if (done.rowCount === 0) throw new DeviceError(409, "That device isn't waiting for approval");
}
