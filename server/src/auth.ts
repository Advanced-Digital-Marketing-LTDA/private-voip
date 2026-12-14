import { createHash, randomBytes } from "node:crypto";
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
/** Ceremonies that may be in progress at once; anyone can start a login, so it's capped. */
export const MAX_PENDING_FLOWS = 50;
const RP_NAME = "Private phone";
const USER_NAME = "owner";
// One user, so one fixed user handle: registering again on the same authenticator
// replaces that authenticator's passkey instead of adding a second account.
export const USER_ID = new TextEncoder().encode("private-voip:owner");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LABEL_MAX = 60;

export interface RelyingParty {
  readonly appOrigin: string;
  readonly rpID: string;
}

export interface Session {
  readonly passkeyId: string;
  readonly label: string;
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

async function startFlow(
  db: pg.Pool,
  kind: "register" | "login",
  challenge: string,
  enrollmentHash: Buffer | null,
): Promise<string | null> {
  await db.query("delete from auth_flows where expires_at <= now()");
  const pending = await db.query<{ n: string }>("select count(*) as n from auth_flows");
  if (Number(pending.rows[0]?.n) >= MAX_PENDING_FLOWS) return null;
  const flow = newToken();
  await db.query(
    "insert into auth_flows (flow_hash, kind, challenge, enrollment_hash, expires_at) values ($1, $2, $3, $4, now() + $5 * interval '1 millisecond')",
    [hashToken(flow), kind, challenge, enrollmentHash, FLOW_TTL_MS],
  );
  return flow;
}

/** Takes a flow out of the table, so its challenge can be answered once. */
async function takeFlow(
  db: pg.Pool,
  kind: "register" | "login",
  flowToken: unknown,
): Promise<{ challenge: string; enrollmentHash: Buffer | null } | null> {
  const flowHash = hashToken(flowToken);
  if (flowHash === null) return null;
  const row = await db.query<{ challenge: string; enrollment_hash: Buffer | null }>(
    "delete from auth_flows where flow_hash = $1 and kind = $2 and expires_at > now() returning challenge, enrollment_hash",
    [flowHash, kind],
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
    timeout: FLOW_TTL_MS,
  });
  const flowToken = await startFlow(db, "register", options.challenge, enrollmentHash);
  return flowToken === null ? { ok: false, reason: "busy" } : { ok: true, flowToken, options };
}

function cleanLabel(label: unknown): string {
  const text = typeof label === "string" ? label.replace(/\p{C}/gu, "").trim().slice(0, LABEL_MAX) : "";
  return text === "" ? `Passkey added ${new Date().toISOString().slice(0, 10)}` : text;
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
  const flow = await takeFlow(db, "register", flowToken);
  if (flow === null || flow.enrollmentHash === null) return null;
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

export async function startLogin(db: pg.Pool, rp: RelyingParty): Promise<StartResult<PublicKeyCredentialRequestOptionsJSON>> {
  // No allowCredentials: the browser offers the passkeys it holds for this site, and the
  // server says nothing about which passkeys exist.
  const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "required", timeout: FLOW_TTL_MS });
  const flowToken = await startFlow(db, "login", options.challenge, null);
  return flowToken === null ? { ok: false, reason: "busy" } : { ok: true, flowToken, options };
}

export async function finishLogin(
  db: pg.Pool,
  rp: RelyingParty,
  flowToken: unknown,
  response: unknown,
): Promise<{ sessionToken: string } | null> {
  const flow = await takeFlow(db, "login", flowToken);
  if (flow === null) return null;
  const id = (response as { id?: unknown } | null)?.id;
  if (typeof id !== "string") return rejected("login", "no credential id");
  const found = await db.query<{ public_key: Buffer; counter: string; transports: string[] }>(
    "select public_key, counter, transports from passkeys where id = $1",
    [id],
  );
  const passkey = found.rows[0];
  if (passkey === undefined) return rejected("login", "unknown passkey");
  let newCounter: number;
  try {
    const result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge: flow.challenge,
      expectedOrigin: rp.appOrigin,
      expectedRPID: rp.rpID,
      credential: { id, publicKey: new Uint8Array(passkey.public_key), counter: Number(passkey.counter), transports: passkey.transports },
      requireUserVerification: true,
    });
    if (!result.verified) return rejected("login", "not verified");
    newCounter = result.authenticationInfo.newCounter;
  } catch (err) {
    return rejected("login", err);
  }
  await db.query("update passkeys set counter = $2, last_used_at = now() where id = $1", [id, newCounter]);
  return { sessionToken: await createSession(db, id) };
}

export async function findSession(db: pg.Pool, sessionToken: unknown): Promise<Session | null> {
  const tokenHash = hashToken(sessionToken);
  if (tokenHash === null) return null;
  const row = await db.query<{ passkey_id: string; label: string }>(
    `select s.passkey_id, p.label
       from sessions s join passkeys p on p.id = s.passkey_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [tokenHash],
  );
  const s = row.rows[0];
  return s === undefined ? null : { passkeyId: s.passkey_id, label: s.label };
}

export async function endSession(db: pg.Pool, sessionToken: unknown): Promise<void> {
  const tokenHash = hashToken(sessionToken);
  if (tokenHash !== null) {
    await db.query("delete from sessions where token_hash = $1", [tokenHash]);
  }
}
