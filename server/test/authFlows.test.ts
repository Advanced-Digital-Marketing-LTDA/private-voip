import assert from "node:assert/strict";
import pg from "pg";
import { afterAll, afterEach, beforeEach, test, vi } from "vitest";
import {
  cleanLabel,
  createEnrollmentToken,
  ENROLLMENT_TTL_MS,
  finishLogin,
  finishRegistration,
  findSession,
  hashToken,
  newToken,
  startLogin,
  startRegistration,
} from "../src/auth.js";
import { SoftPasskey } from "./helpers/authenticator.js";
import { env } from "./helpers/env.js";

const ORIGIN = "https://phone.example.com";
const RP = { appOrigin: ORIGIN, rpID: "phone.example.com" };
const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
let warnings: unknown[];

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.enrollment_tokens, app.auth_flows, app.used_login_challenges cascade");
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => {
    warnings.push(JSON.parse(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

const refusal = (stage: string, reason: string) => ({ event: "passkey_rejected", stage, reason });

async function register(passkey: SoftPasskey, token: string, label: unknown = "Phone") {
  const start = await startRegistration(pool, RP, token);
  assert.ok(start.ok);
  return finishRegistration(pool, RP, start.flowToken, passkey.create(start.options as any, ORIGIN), label);
}

async function enrolled(): Promise<SoftPasskey> {
  const passkey = new SoftPasskey();
  assert.ok(await register(passkey, await createEnrollmentToken(pool)));
  return passkey;
}

test("an enrollment link lasts its full time, and making one clears out expired links", async () => {
  await admin.query("insert into app.enrollment_tokens (token_hash, expires_at) values ($1, now() - interval '1 second')", [hashToken(newToken())]);
  const token = await createEnrollmentToken(pool);
  const rows = await admin.query("select token_hash, extract(epoch from expires_at - now()) * 1000 as ms from app.enrollment_tokens");
  assert.equal(rows.rowCount, 1);
  assert.deepEqual(rows.rows[0].token_hash, hashToken(token));
  assert.ok(Math.abs(Number(rows.rows[0].ms) - ENROLLMENT_TTL_MS) < 5_000, String(rows.rows[0].ms));
});

test("a token that isn't a string is never hashed, even one that reads as a token", () => {
  const token = newToken();
  assert.equal(hashToken([token]), null);
  assert.equal(hashToken({ toString: () => token }), null);
  assert.ok(hashToken(token));
});

test("adding a passkey asks for a discoverable, user-verified passkey with no attestation; signing in prefers verification", async () => {
  const start = await startRegistration(pool, RP, await createEnrollmentToken(pool));
  assert.ok(start.ok);
  assert.equal(start.options.attestation, "none");
  assert.deepEqual(start.options.authenticatorSelection, { residentKey: "required", userVerification: "required", requireResidentKey: true });
  const login = await startLogin(pool, RP);
  assert.equal(login.options.userVerification, "preferred");
});

test("a passkey is saved with the transports it reported", async () => {
  const passkey = await enrolled();
  const row = await admin.query("select transports, label from app.passkeys where id = $1", [passkey.id]);
  assert.deepEqual(row.rows[0], { transports: ["internal"], label: "Phone" });
});

test("a registration with a flow token that isn't one, or is unknown, ends with null and saves nothing", async () => {
  for (const flow of [undefined, 5, "short", newToken()]) {
    assert.equal(await finishRegistration(pool, RP, flow, {}, "x"), null, String(flow));
  }
  assert.equal((await admin.query("select 1 from app.passkeys")).rowCount, 0);
});

test("a second passkey from one link is refused because the link is used up, and the reason is logged", async () => {
  const token = await createEnrollmentToken(pool);
  const a = await startRegistration(pool, RP, token);
  const b = await startRegistration(pool, RP, token);
  assert.ok(a.ok && b.ok);
  assert.ok(await finishRegistration(pool, RP, a.flowToken, new SoftPasskey().create(a.options as any, ORIGIN), "a"));
  assert.equal(await finishRegistration(pool, RP, b.flowToken, new SoftPasskey().create(b.options as any, ORIGIN), "b"), null);
  assert.deepEqual(warnings, [refusal("register", "enrollment link already used or expired")]);
  assert.equal((await admin.query("select 1 from app.passkeys")).rowCount, 1);
});

test("a passkey that is already saved is refused, and the new link stays unused", async () => {
  const passkey = await enrolled();
  const token = await createEnrollmentToken(pool);
  assert.equal(await register(passkey, token), null);
  assert.deepEqual(warnings, [refusal("register", "passkey already registered")]);
  assert.equal((await admin.query("select 1 from app.enrollment_tokens where token_hash = $1", [hashToken(token)])).rowCount, 1);
});

test("a registration that fails verification logs why", async () => {
  const passkey = new SoftPasskey();
  passkey.verifyUser = false;
  assert.equal(await register(passkey, await createEnrollmentToken(pool)), null);
  assert.equal(warnings.length, 1);
  const [w] = warnings as { event: string; stage: string; reason: string }[];
  assert.equal(w!.event, "passkey_rejected");
  assert.equal(w!.stage, "register");
  assert.match(w!.reason, /verif/i);
});

test("a sign-in with no credential id, an unknown passkey or a failed check is refused, each with its reason", async () => {
  const passkey = await enrolled();
  for (const response of [null, {}, { id: 5 }]) {
    const { flowToken } = await startLogin(pool, RP);
    assert.equal(await finishLogin(pool, RP, flowToken, response), null);
  }
  const { flowToken, options } = await startLogin(pool, RP);
  assert.equal(await finishLogin(pool, RP, flowToken, new SoftPasskey().get(options as any, ORIGIN)), null);
  const other = await startLogin(pool, RP);
  assert.equal(await finishLogin(pool, RP, other.flowToken, passkey.get(other.options as any, "https://evil.example")), null);
  const shown = warnings as { stage: string; reason: string }[];
  assert.deepEqual(shown.slice(0, 4), [
    refusal("login", "no credential id"),
    refusal("login", "no credential id"),
    refusal("login", "no credential id"),
    refusal("login", "unknown passkey"),
  ]);
  assert.equal(shown[4]!.stage, "login");
  assert.match(shown[4]!.reason, /origin/i);
  assert.equal(shown.length, 5);
});

test("a signed answer used twice is refused the second time with its reason", async () => {
  const passkey = new SoftPasskey();
  passkey.countSignatures = false;
  assert.ok(await register(passkey, await createEnrollmentToken(pool)));
  const { flowToken, options } = await startLogin(pool, RP);
  const answer = passkey.get(options as any, ORIGIN);
  assert.ok(await finishLogin(pool, RP, flowToken, answer));
  assert.equal(await finishLogin(pool, RP, flowToken, answer), null);
  assert.deepEqual(warnings, [refusal("login", "answer already used")]);
});

test("a login flow token that isn't one ends with null, and one is refused from the moment it expires", async () => {
  const passkey = await enrolled();
  for (const flow of [undefined, 7, "", "a.b.c"]) assert.equal(await finishLogin(pool, RP, flow, { id: passkey.id }), null, String(flow));
  const { flowToken, options } = await startLogin(pool, RP);
  const expiresAt = Number(flowToken.split(".")[1]);
  vi.useFakeTimers({ toFake: ["Date"], now: expiresAt });
  assert.equal(await finishLogin(pool, RP, flowToken, passkey.get(options as any, ORIGIN)), null);
  vi.setSystemTime(expiresAt - 1);
  assert.ok(await finishLogin(pool, RP, flowToken, passkey.get(options as any, ORIGIN)));
  assert.deepEqual(warnings, []);
});

test("signing in clears expired sessions and spent challenges, and keeps live ones", async () => {
  const passkey = await enrolled();
  await admin.query("update app.sessions set expires_at = now() - interval '1 second'");
  await admin.query(
    "insert into app.used_login_challenges (challenge_hash, expires_at) values ($1, now() - interval '1 second'), ($2, now() + interval '1 hour')",
    [hashToken(newToken()), hashToken(newToken())],
  );
  const { flowToken, options } = await startLogin(pool, RP);
  const signedIn = await finishLogin(pool, RP, flowToken, passkey.get(options as any, ORIGIN));
  assert.ok(signedIn);
  const counts = await admin.query(
    "select (select count(*) from app.sessions)::int as sessions, (select count(*) from app.used_login_challenges where expires_at <= now())::int as spent, (select count(*) from app.used_login_challenges)::int as used",
  );
  assert.deepEqual(counts.rows[0], { sessions: 1, spent: 0, used: 2 });
  assert.equal((await findSession(pool, signedIn.sessionToken))?.passkeyId, passkey.id);
});

test("a label is trimmed before it is cut, keeps exactly the limit, and an empty one names today's date", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-04T23:00:00Z") });
  assert.equal(cleanLabel(""), "Passkey added 2026-03-04");
  assert.equal(cleanLabel(undefined), "Passkey added 2026-03-04");
  assert.equal(cleanLabel(`   ${"a".repeat(70)}`), "a".repeat(60));
  assert.equal(cleanLabel("b".repeat(60)), "b".repeat(60));
});
