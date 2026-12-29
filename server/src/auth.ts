import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type pg from "pg";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const FLOW_TTL_MS = 5 * 60 * 1000;
export const ENROLLMENT_TTL_MS = 15 * 60 * 1000;
/** Passkey additions that one enrollment link may have in progress at once. */
export const MAX_FLOWS_PER_LINK = 5;
const RP_NAME = "Private phone";
const USER_NAME = "owner";
// One user, so one fixed user handle: registering again on the same authenticator
// replaces that authenticator's passkey instead of adding a second account.
export const USER_ID = new TextEncoder().encode("private-voip:owner");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LABEL_MAX = 60;
// Signs login flow cookies, so starting a login stores nothing and no stranger can fill
// a table to lock the owner out. A new key on each start only ends logins in progress.
const LOGIN_FLOW_KEY = randomBytes(32);
const LOGIN_FLOW = /^([A-Za-z0-9_-]{16,128})\.(\d{13})\.([A-Za-z0-9_-]{43})$/;

export interface RelyingParty {
  readonly appOrigin: string;
  readonly rpID: string;
  /** SHA-256 fingerprint of the certificate the Android app is signed with, as keytool prints it. */
  readonly androidCert: string;
}

/** The Android app's id (applicationId in android/app/build.gradle.kts). */
const ANDROID_PACKAGE = "com.adm.privatephone";

/** How Android names the app in the passkey answers it makes: by its signing certificate. */
const androidOrigin = (rp: RelyingParty): string =>
  `android:apk-key-hash:${Buffer.from(rp.androidCert.replaceAll(":", ""), "hex").toString("base64url")}`;

/** Digital Asset Links: tells Android that this app, signed with this certificate, may use the site's passkeys. */
export const assetLinks = (rp: RelyingParty) => [
  {
    relation: ["delegate_permission/common.get_login_creds"],
    target: { namespace: "android_app", package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: [rp.androidCert] },
  },
];

export interface Session {
  readonly passkeyId: string;
  readonly label: string;
  /** SHA-256 of the session token, the session's key in the database. */
  readonly tokenHash: Buffer;
  /** The device this session acts for, or null until the page has picked one. */
  readonly deviceId: string | null;
}

/** 32 random bytes, base64url. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 of a well-formed token, or null for anything else. */
export function hashToken(token: unknown): Buffer | null {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  return createHash("sha256").update(token).digest();
}

function rejected(stage: string, err: unknown): null {
  console.warn(JSON.stringify({ event: "passkey_rejected", stage, reason: err instanceof Error ? err.message : String(err) }));
  return null;
}

export async function createEnrollmentToken(db: pg.Pool): Promise<string> {
  const token = newToken();
  await db.query("delete from enrollment_tokens where expires_at <= now()");
  await db.query("insert into enrollment_tokens (token_hash, expires_at) values ($1, now() + $2 * interval '1 millisecond')", [
    hashToken(token),
    ENROLLMENT_TTL_MS,
  ]);
  return token;
}

async function startRegistrationFlow(db: pg.Pool, challenge: string, enrollmentHash: Buffer): Promise<string | null> {
  await db.query("delete from auth_flows where expires_at <= now()");
  const client = await db.connect();
  try {
    await client.query("begin");
    // Locking the link's row makes concurrent starts from one link count one at a time.
    const link = await client.query("select 1 from enrollment_tokens where token_hash = $1 and expires_at > now() for update", [
      enrollmentHash,
    ]);
    const pending = await client.query<{ n: string }>("select count(*) as n from auth_flows where enrollment_hash = $1", [enrollmentHash]);
    if (link.rowCount === 0 || Number(pending.rows[0]?.n) >= MAX_FLOWS_PER_LINK) {
      await client.query("rollback");
      return null;
    }
    const flow = newToken();
    await client.query(
      "insert into auth_flows (flow_hash, kind, challenge, enrollment_hash, expires_at) values ($1, 'register', $2, $3, now() + $4 * interval '1 millisecond')",
      [hashToken(flow), challenge, enrollmentHash, FLOW_TTL_MS],
    );
    await client.query("commit");
    return flow;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

function loginFlowMac(challenge: string, expiresAt: string): Buffer {
  return createHmac("sha256", LOGIN_FLOW_KEY).update(`login.${challenge}.${expiresAt}`).digest();
}

function signLoginFlow(challenge: string): string {
  const expiresAt = String(Date.now() + FLOW_TTL_MS);
  return `${challenge}.${expiresAt}.${loginFlowMac(challenge, expiresAt).toString("base64url")}`;
}

/** The challenge of a login flow cookie this server signed and that hasn't expired. */
function readLoginFlow(flowToken: unknown): { challenge: string; expiresAt: number } | null {
  if (typeof flowToken !== "string") return null;
  const parts = LOGIN_FLOW.exec(flowToken);
  if (parts === null) return null;
  const [, challenge = "", expiresAt = "", mac = ""] = parts;
  if (!timingSafeEqual(Buffer.from(mac, "base64url"), loginFlowMac(challenge, expiresAt))) return null;
  if (Number(expiresAt) <= Date.now()) return null;
  return { challenge, expiresAt: Number(expiresAt) };
}

/** Takes a flow out of the table, so its challenge can be answered once. */
async function takeRegistrationFlow(db: pg.Pool, flowToken: unknown): Promise<{ challenge: string; enrollmentHash: Buffer } | null> {
  const flowHash = hashToken(flowToken);
  if (flowHash === null) return null;
  const row = await db.query<{ challenge: string; enrollment_hash: Buffer }>(
    "delete from auth_flows where flow_hash = $1 and kind = 'register' and expires_at > now() returning challenge, enrollment_hash",
    [flowHash],
  );
  const flow = row.rows[0];
  return flow === undefined ? null : { challenge: flow.challenge, enrollmentHash: flow.enrollment_hash };
}

async function createSession(client: pg.Pool | pg.PoolClient, passkeyId: string): Promise<string> {
  const token = newToken();
  await client.query("delete from sessions where expires_at <= now()");
  await client.query(
    "insert into sessions (token_hash, passkey_id, expires_at) values ($1, $2, now() + $3 * interval '1 millisecond')",
    [hashToken(token), passkeyId, SESSION_TTL_MS],
  );
  return token;
}

export type StartResult<T> =
  | { readonly ok: true; readonly flowToken: string; readonly options: T }
  | { readonly ok: false; readonly reason: "invalid_link" | "busy" };

/** Registration options, only for a valid, unexpired enrollment link. */
export async function startRegistration(
  db: pg.Pool,
  rp: RelyingParty,
  enrollmentToken: unknown,
): Promise<StartResult<PublicKeyCredentialCreationOptionsJSON>> {
  const enrollmentHash = hashToken(enrollmentToken);
  if (enrollmentHash === null) return { ok: false, reason: "invalid_link" };
  const valid = await db.query("select 1 from enrollment_tokens where token_hash = $1 and expires_at > now()", [enrollmentHash]);
  if (valid.rowCount === 0) return { ok: false, reason: "invalid_link" };
  const existing = await db.query<{ id: string; transports: string[] }>("select id, transports from passkeys");
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.rpID,
    userName: USER_NAME,
    userID: USER_ID,
    attestationType: "none",
    excludeCredentials: existing.rows.map((r) => ({ id: r.id, transports: r.transports })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    // ES256 and RS256 only. The library's default list starts with ML-DSA-44 on Node 22,
    // and Proton Pass on Android saved ML-DSA-44 passkeys that it then couldn't sign in with.
    supportedAlgorithmIDs: [-7, -257],
    timeout: FLOW_TTL_MS,
  });
  const flowToken = await startRegistrationFlow(db, options.challenge, enrollmentHash);
  return flowToken === null ? { ok: false, reason: "busy" } : { ok: true, flowToken, options };
}

/** The longest start of `text` of at most `max` UTF-16 units that doesn't split a character. */
function cutAt(text: string, max: number): string {
  let out = "";
  for (const c of text) {
    if (out.length + c.length > max) break;
    out += c;
  }
  return out;
}

/** Strips control characters and trims to the label limit; empty becomes the fallback. */
export function cleanLabel(label: unknown, fallback = `Passkey added ${new Date().toISOString().slice(0, 10)}`): string {
  const text = typeof label === "string" ? cutAt(label.replace(/\p{C}/gu, "").trim(), LABEL_MAX).trim() : "";
  return text === "" ? fallback : text;
}

/**
 * Saves the new passkey and signs in with it. The enrollment link is used up in the
 * same transaction, so it adds one passkey at most.
 */
export async function finishRegistration(
  db: pg.Pool,
  rp: RelyingParty,
  flowToken: unknown,
  response: unknown,
  label: unknown,
): Promise<{ sessionToken: string } | null> {
  const flow = await takeRegistrationFlow(db, flowToken);
  if (flow === null) return null;
  let credential;
  try {
    const result = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge: flow.challenge,
      expectedOrigin: rp.appOrigin,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
    });
    if (!result.verified) return rejected("register", "not verified");
    credential = result.registrationInfo.credential;
  } catch (err) {
    return rejected("register", err);
  }
  const client = await db.connect();
  try {
    await client.query("begin");
    const used = await client.query("delete from enrollment_tokens where token_hash = $1 and expires_at > now()", [
      flow.enrollmentHash,
    ]);
    if (used.rowCount === 0) {
      await client.query("rollback");
      return rejected("register", "enrollment link already used or expired");
    }
    const saved = await client.query(
      "insert into passkeys (id, public_key, counter, transports, label) values ($1, $2, $3, $4, $5) on conflict (id) do nothing",
      [credential.id, Buffer.from(credential.publicKey), credential.counter, credential.transports ?? [], cleanLabel(label)],
    );
    if (saved.rowCount === 0) {
      await client.query("rollback");
      return rejected("register", "passkey already registered");
    }
    const sessionToken = await createSession(client, credential.id);
    await client.query("commit");
    return { sessionToken };
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

export interface SavedPasskey {
  readonly id: string;
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly counter: number;
  readonly transports: string[];
}

export async function startLogin(
  db: pg.Pool,
  rp: RelyingParty,
): Promise<{ flowToken: string; options: PublicKeyCredentialRequestOptionsJSON }> {
  const saved = await db.query<{ id: string; transports: string[] }>("select id, transports from passkeys");
  return askForPasskey(rp, saved.rows);
}

/** The question a passkey signs, with nothing stored: its cookie is signed instead. */
export async function askForPasskey(
  rp: RelyingParty,
  saved: readonly Pick<SavedPasskey, "id" | "transports">[],
): Promise<{ flowToken: string; options: PublicKeyCredentialRequestOptionsJSON }> {
  // Names the saved passkeys: Proton Pass on Android (GrapheneOS, Vanadium) didn't answer
  // a sign-in that left the list empty. The ids are random handles that can't sign in.
  // Asks with "preferred", as webauthn.io does: Proton Pass on Android shows the passkey but
  // never answers a "required" sign-in. finishLogin still refuses an answer without verification.
  const options = await generateAuthenticationOptions({
    rpID: rp.rpID,
    userVerification: "preferred",
    timeout: FLOW_TTL_MS,
    allowCredentials: saved.map((r) => ({ id: r.id, transports: r.transports })),
  });
  return { flowToken: signLoginFlow(options.challenge), options };
}

/**
 * Checks a passkey's answer to askForPasskey. The caller must still make sure that the
 * challenge is used once.
 */
export async function checkPasskeyAnswer(
  rp: RelyingParty,
  flowToken: unknown,
  response: unknown,
  find: (id: string) => SavedPasskey | undefined | Promise<SavedPasskey | undefined>,
): Promise<{ id: string; newCounter: number; challenge: string; expiresAt: number } | null> {
  const flow = readLoginFlow(flowToken);
  if (flow === null) return null;
  const id = (response as { id?: unknown } | null | undefined)?.id;
  if (typeof id !== "string") return rejected("login", "no credential id");
  const passkey = await find(id);
  if (passkey === undefined) return rejected("login", "unknown passkey");
  try {
    const result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge: flow.challenge,
      expectedOrigin: [rp.appOrigin, androidOrigin(rp)],
      expectedRPID: rp.rpID,
      credential: passkey,
      requireUserVerification: true,
    });
    if (!result.verified) return rejected("login", "not verified");
    return { id, newCounter: result.authenticationInfo.newCounter, ...flow };
  } catch (err) {
    return rejected("login", err);
  }
}

export async function finishLogin(
  db: pg.Pool,
  rp: RelyingParty,
  flowToken: unknown,
  response: unknown,
): Promise<{ sessionToken: string } | null> {
  const answer = await checkPasskeyAnswer(rp, flowToken, response, async (id) => {
    const found = await db.query<{ public_key: Buffer; counter: string; transports: string[] }>(
      "select public_key, counter, transports from passkeys where id = $1",
      [id],
    );
    const p = found.rows[0];
    return p && { id, publicKey: new Uint8Array(p.public_key), counter: Number(p.counter), transports: p.transports };
  });
  if (answer === null) return null;
  // A signed answer counts once: its challenge is recorded until the flow would have expired.
  await db.query("delete from used_login_challenges where expires_at <= now()");
  const fresh = await db.query(
    "insert into used_login_challenges (challenge_hash, expires_at) values ($1, to_timestamp($2 / 1000.0)) on conflict do nothing",
    [createHash("sha256").update(answer.challenge).digest(), answer.expiresAt],
  );
  if (fresh.rowCount === 0) return rejected("login", "answer already used");
  // greatest(): overlapping sign-ins can't move the counter backwards.
  await db.query("update passkeys set counter = greatest(counter, $2), last_used_at = now() where id = $1", [answer.id, answer.newCounter]);
  return { sessionToken: await createSession(db, answer.id) };
}

export async function findSession(db: pg.Pool, sessionToken: unknown): Promise<Session | null> {
  const tokenHash = hashToken(sessionToken);
  if (tokenHash === null) return null;
  const row = await db.query<{ passkey_id: string; label: string; device_id: string | null }>(
    `select s.passkey_id, p.label, s.device_id
       from sessions s join passkeys p on p.id = s.passkey_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [tokenHash],
  );
  const s = row.rows[0];
  return s === undefined ? null : { passkeyId: s.passkey_id, label: s.label, tokenHash, deviceId: s.device_id };
}

export async function endSession(db: pg.Pool, sessionToken: unknown): Promise<void> {
  const tokenHash = hashToken(sessionToken);
  if (tokenHash !== null) {
    await db.query("delete from sessions where token_hash = $1", [tokenHash]);
  }
}
