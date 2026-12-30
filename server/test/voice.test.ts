import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import * as fc from "fast-check";
import pg from "pg";
import { ringbackWav } from "../src/calls.js";
import { endCall, expectedSignature, startCall, type Fetch } from "../src/twilio.js";
import { accessToken, loadVoiceSdk, TOKEN_TTL_SECONDS } from "../src/voice.js";
import { env } from "./helpers/env.js";
import { recordPushes } from "./helpers/push.js";
import { ORIGIN, serveApp } from "./helpers/server.js";
import { rejectsWith, signedInApi } from "./helpers/session.js";
import { TWILIO, VOICE } from "./helpers/twilio.js";

const pool = new pg.Pool({ connectionString: env("TEST_APP_URL"), max: 4 });
const admin = new pg.Pool({ connectionString: env("TEST_ADMIN_URL"), max: 1 });
const pushes = recordPushes();
let server: Server;
let base: string;

beforeAll(async () => {
  ({ server, base } = await serveApp(pool, twilioCalls, undefined, { push: pushes }));
});

afterAll(async () => {
  server.close();
  await pool.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("truncate app.passkeys, app.sessions, app.devices cascade");
  await admin.query("update app.call_settings set ring_seconds = 30");
  pushes.kinds.length = 0;
  pushes.sent.length = 0;
  twilioAsked.length = 0;
  twilioAnswers = usualAnswers;
});

const CALL = `CA${"5".repeat(32)}`;
const CALLEE = "+15551230000";

/** Splits a JWT and checks its HS256 signature with `secret`. */
function verified(token: string, secret: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const [h, p, s] = token.split(".");
  assert.ok(h !== undefined && p !== undefined && s !== undefined && token.split(".").length === 3);
  assert.equal(createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url"), s);
  return { header: JSON.parse(Buffer.from(h, "base64url").toString()), payload: JSON.parse(Buffer.from(p, "base64url").toString()) };
}

test("an Access Token is signed by the voice key and allows exactly calls through the TwiML App and incoming calls", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const iat = now.getTime() / 1000;
  const { header, payload } = verified(accessToken(TWILIO, VOICE, now), VOICE.keySecret);
  assert.deepEqual(header, { alg: "HS256", typ: "JWT", cty: "twilio-fpa;v=1" });
  assert.match(String(payload.jti), new RegExp(`^${VOICE.keySid}-[0-9a-f]{32}$`));
  assert.deepEqual({ ...payload, jti: undefined }, {
    jti: undefined,
    iss: VOICE.keySid,
    sub: TWILIO.accountSid,
    iat,
    exp: iat + TOKEN_TTL_SECONDS,
    grants: { identity: "phone", voice: { incoming: { allow: true }, outgoing: { application_sid: VOICE.twimlAppSid } } },
  });
  assert.throws(() => verified(accessToken(TWILIO, VOICE, now), "another secret"));
  assert.notEqual(accessToken(TWILIO, VOICE, now), accessToken(TWILIO, VOICE, now));
});

test("the served SDK bundle defines Twilio.Device", () => {
  assert.match(loadVoiceSdk(), /Twilio\.Device=Twilio\.Device\|\|Voice\.Device/);
});

/** A signed-in session whose device is approved, or pending. */
async function deviceSession(approved: boolean) {
  const api = await signedInApi(admin, base);
  const id = randomBytes(16).toString("base64url").slice(0, 22);
  await admin.query(
    approved
      ? "insert into app.devices (id, public_key, label, wrapped_account_key, approved_via, approved_at) values ($1, $2, 'd', '\\x00', 'setup', now())"
      : "insert into app.devices (id, public_key, label) values ($1, $2, 'd')",
    [id, randomBytes(65)],
  );
  await admin.query("update app.sessions set device_id = $1 where device_id is null", [id]);
  return api;
}

test("only an approved device gets a calling pass", async () => {
  const { token } = (await (await deviceSession(true)).get("/api/voice/token")) as { token: string };
  assert.equal((verified(token, VOICE.keySecret).payload.grants as { identity: string }).identity, "phone");
  await rejectsWith((await deviceSession(false)).get("/api/voice/token"), 403);
  await rejectsWith((await signedInApi(admin, base)).get("/api/voice/token"), 403);
  const res = await fetch(base + "/api/voice/token");
  assert.equal(res.status, 401);
});

/** Posts a voice webhook the way Twilio does, signed with `secret` over the URL it went to. */
async function postVoice(path: string, params: Record<string, string>, secret = TWILIO.webhookKeySecret) {
  const form = new URLSearchParams(params);
  const res = await fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      "x-twilio-webhooks-signature-settings": `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256`,
      "x-twilio-signature": expectedSignature(secret, ORIGIN + path, form),
    },
    body: form.toString(),
  });
  return { status: res.status, text: await res.text() };
}

const outbound = (overrides: Record<string, string> = {}) => ({
  AccountSid: TWILIO.accountSid,
  ApplicationSid: VOICE.twimlAppSid,
  CallSid: CALL,
  From: "client:phone",
  To: CALLEE,
  ...overrides,
});

test("a browser's call is connected to the number it dialled, with this app's number as caller ID", async () => {
  const res = await postVoice("/twilio/voice/outbound", outbound());
  assert.equal(res.status, 200);
  assert.equal(
    res.text,
    `<?xml version="1.0" encoding="UTF-8"?><Response><Dial callerId="${TWILIO.phoneNumber}" answerOnBridge="true"><Number>${CALLEE}</Number></Dial></Response>`,
  );
  assert.deepEqual(pushes.kinds, []);
});

test("an outgoing call is refused unless Twilio signed it and it comes from this app's browsers to another full number", async () => {
  assert.equal((await postVoice("/twilio/voice/outbound", outbound(), "wrong-secret")).status, 403);
  for (const bad of [
    { AccountSid: `AC${"9".repeat(32)}` },
    { ApplicationSid: `AP${"9".repeat(32)}` },
    { From: "client:someone" },
    { From: "+15551239999" },
  ]) {
    assert.equal((await postVoice("/twilio/voice/outbound", outbound(bad))).status, 403, JSON.stringify(bad));
  }
  for (const bad of [{ To: "5551230000" }, { To: "+1555<x>" }, { To: TWILIO.phoneNumber }, { CallSid: "CA1" }]) {
    assert.equal((await postVoice("/twilio/voice/outbound", outbound(bad))).status, 400, JSON.stringify(bad));
  }
});

const inbound = (overrides: Record<string, string> = {}) => ({
  AccountSid: TWILIO.accountSid,
  CallSid: CALL,
  From: CALLEE,
  To: TWILIO.phoneNumber,
  ...overrides,
});

/** Twilio's Calls API, stood in for: every request made to it, and its next answers. */
const twilioAsked: { url: string; form: Record<string, string>; authorization: string | undefined }[] = [];
const usualAnswers = (url: string): Response => (url.endsWith("/Calls.json") ? Response.json({ sid: BROWSER_LEG }, { status: 201 }) : Response.json({}));
let twilioAnswers = usualAnswers;
const twilioCalls: Fetch = async (url, { method, headers, body }) => {
  assert.equal(method, "POST");
  twilioAsked.push({ url, form: Object.fromEntries(new URLSearchParams(body)), authorization: headers.authorization });
  return twilioAnswers(url);
};
const CALLS = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Calls`;
const BROWSER_LEG = `CA${"6".repeat(32)}`;
const PHONE_LEG = `CA${"7".repeat(32)}`;

const conferenceTwiml = (id: string, starts: boolean, wait = "") =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Conference startConferenceOnEnter="${starts}" endConferenceOnExit="true" beep="false" record="do-not-record" maxParticipants="2"${wait} statusCallback="${ORIGIN}/twilio/voice/conference" statusCallbackEvent="end join leave">${id}</Conference></Dial></Response>`;
const HANG_UP = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

const WAIT = `<?xml version="1.0" encoding="UTF-8"?><Response><Play loop="2">${ORIGIN}/twilio/voice/ringback.wav</Play><Redirect method="POST">${ORIGIN}/twilio/voice/wait</Redirect></Response>`;

/** A new caller; answers with the call's id. */
async function newCall(sid = `CA${randomBytes(16).toString("hex")}`, from = CALLEE) {
  const res = await postVoice("/twilio/voice/inbound", inbound({ CallSid: sid, From: from }));
  assert.equal(res.status, 200);
  const id = pushes.sent.at(-1)?.call;
  assert.ok(id !== undefined);
  return { id, sid, text: res.text };
}

const hungUp = () => twilioAsked.filter((a) => a.form.Status !== undefined).map((a) => [a.url, a.form]);
const news = (id: string, event: string, sid: string) =>
  postVoice("/twilio/voice/conference", { AccountSid: TWILIO.accountSid, FriendlyName: id, StatusCallbackEvent: event, CallSid: sid });

test("a caller waits in a private conference, hearing ringing, while the phones are pushed and the browsers called", async () => {
  await (await deviceSession(true)).post("/api/ring-time", { seconds: 45 });
  const { id, sid, text } = await newCall();
  assert.equal(text, conferenceTwiml(id, false, ` waitUrl="${ORIGIN}/twilio/voice/wait" waitMethod="POST"`));
  assert.deepEqual(pushes.sent, [{ kind: "call", call: id }]);
  assert.deepEqual(twilioAsked, [
    {
      url: `${CALLS}.json`,
      form: {
        To: `client:phone?from=${encodeURIComponent(CALLEE)}&call=${id}`,
        From: TWILIO.phoneNumber,
        Url: `${ORIGIN}/twilio/voice/answer?call=${id}`,
        Method: "POST",
        Timeout: "45",
      },
      authorization: `Basic ${Buffer.from(`${TWILIO.apiKeySid}:${TWILIO.apiKeySecret}`).toString("base64")}`,
    },
  ]);
  const wait = await postVoice("/twilio/voice/wait", { AccountSid: TWILIO.accountSid, CallSid: sid });
  assert.equal(wait.text, WAIT);
  assert.deepEqual(hungUp(), []);
  const sound = await fetch(`${base}/twilio/voice/ringback.wav`);
  assert.equal(sound.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await sound.arrayBuffer()), ringbackWav());
});

test("the phone that answers joins the caller, a later browser is turned away, and the answered call isn't declined", async () => {
  const api = await deviceSession(true);
  const { id } = await newCall();
  const view = await api.get(`/api/calls?id=${id}`);
  assert.equal(view.from, CALLEE);
  assert.equal(view.ringing, true);
  assert.ok(Number(view.msLeft) > 0);
  const phone = await postVoice("/twilio/voice/outbound", { ...outbound({ CallSid: PHONE_LEG }), To: "", call: id });
  assert.equal(phone.text, conferenceTwiml(id, true));
  const browser = await postVoice(`/twilio/voice/answer?call=${id}`, answer());
  assert.deepEqual([browser.status, browser.text], [200, HANG_UP]);
  assert.equal((await news(id, "participant-join", PHONE_LEG)).status, 204);
  assert.deepEqual(await api.get(`/api/calls?id=${id}`), { from: CALLEE, ringing: false, msLeft: 0 });
  await rejectsWith(api.post("/api/calls/decline", { id }), 409);
  assert.deepEqual(hungUp(), [[`${CALLS}/${BROWSER_LEG}.json`, { Status: "completed" }]]);
  assert.deepEqual(pushes.sent.map((p) => p.kind), ["call", "call-over"]);
});

const answer = (overrides: Record<string, string> = {}) => ({ AccountSid: TWILIO.accountSid, CallSid: BROWSER_LEG, From: TWILIO.phoneNumber, To: "client:phone", ...overrides });

test("a browser that answers joins the caller", async () => {
  const { id } = await newCall();
  assert.equal((await postVoice(`/twilio/voice/answer?call=${id}`, answer())).text, conferenceTwiml(id, true));
  assert.equal((await postVoice("/twilio/voice/answer", answer())).text, HANG_UP);
});

test("declining hangs up on the caller and the browsers; Twilio's retry of that call is hung up on", async () => {
  const api = await deviceSession(true);
  const { id, sid } = await newCall();
  await api.post("/api/calls/decline", { id });
  await vi.waitFor(() => assert.equal(hungUp().length, 2));
  assert.deepEqual(new Set(hungUp().map(([url]) => url)), new Set([`${CALLS}/${sid}.json`, `${CALLS}/${BROWSER_LEG}.json`]));
  assert.equal((await postVoice("/twilio/voice/inbound", inbound({ CallSid: sid }))).text, HANG_UP);
  await rejectsWith(api.post("/api/calls/decline", { id }), 409);
  for (const bad of [{}, { id: null }, { id: 5 }]) await rejectsWith(api.post("/api/calls/decline", bad), 400);
});

test("the caller hanging up while waiting, as Twilio reports it for the number, stops the ringing", async () => {
  const api = await deviceSession(true);
  const { id, sid } = await newCall();
  const status = (CallStatus: string, extra = {}) => postVoice("/twilio/voice/status", inbound({ CallSid: sid, CallStatus, ...extra }));
  for (const going of ["queued", "ringing", "in-progress"]) assert.equal((await status(going)).status, 204);
  assert.equal((await postVoice("/twilio/voice/status", inbound({ CallSid: sid, CallStatus: "completed" }), "wrong-secret")).status, 403);
  assert.equal((await status("completed", { AccountSid: `AC${"9".repeat(32)}` })).status, 403);
  assert.equal((await status("completed", { CallSid: "CA1" })).status, 400);
  assert.equal((await api.get(`/api/calls?id=${id}`)).ringing, true);
  assert.equal((await status("completed")).status, 204);
  assert.equal((await api.get(`/api/calls?id=${id}`)).ringing, false);
  assert.deepEqual(pushes.sent.map((p) => p.kind), ["call", "call-over"]);
});

test("every way Twilio says a caller's call is over stops the ringing", async () => {
  const api = await deviceSession(true);
  for (const CallStatus of ["busy", "no-answer", "failed", "canceled"]) {
    const { id, sid } = await newCall();
    await postVoice("/twilio/voice/status", inbound({ CallSid: sid, CallStatus }));
    assert.equal((await api.get(`/api/calls?id=${id}`)).ringing, false, CallStatus);
  }
});

test("a caller left waiting by a restart of this server is hung up on", async () => {
  const wait = await postVoice("/twilio/voice/wait", { AccountSid: TWILIO.accountSid, CallSid: CALL });
  assert.equal(wait.status, 200);
  await vi.waitFor(() => assert.deepEqual(hungUp(), [[`${CALLS}/${CALL}.json`, { Status: "completed" }]]));
  assert.equal((await postVoice("/twilio/voice/wait", { AccountSid: `AC${"9".repeat(32)}`, CallSid: CALL })).status, 403);
});

test("a caller without a number is shown as unknown", async () => {
  const { id } = await newCall(undefined, "");
  assert.equal((await (await deviceSession(true)).get(`/api/calls?id=${id}`)).from, "Unknown number");
});

test("Twilio gets ten seconds to start or end a call", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => AbortSignal.abort(new Error(`gave up after ${ms}`)));
  const silent: typeof twilioCalls = async (_url, init) => {
    init.signal?.throwIfAborted();
    return Response.json({});
  };
  try {
    await assert.rejects(endCall(TWILIO, CALL, silent), { message: "gave up after 10000" });
  } finally {
    timeout.mockRestore();
  }
});

test("a caller who leaves the conference stops the ringing", async () => {
  const api = await deviceSession(true);
  const { id, sid } = await newCall();
  await news(id, "participant-leave", sid);
  assert.equal((await api.get(`/api/calls?id=${id}`)).ringing, false);
  assert.deepEqual(pushes.sent.map((p) => p.kind), ["call", "call-over"]);
});

test("only Twilio, for this account and from this app's own legs, can answer a call or report on it", async () => {
  const { id, sid } = await newCall();
  const path = `/twilio/voice/answer?call=${id}`;
  assert.equal((await postVoice(path, answer(), "wrong-secret")).status, 403);
  for (const bad of [{ AccountSid: `AC${"9".repeat(32)}` }, { From: "+15551239999" }, { To: "client:someone" }]) {
    assert.equal((await postVoice(path, answer(bad))).status, 403, JSON.stringify(bad));
  }
  assert.equal((await postVoice(path, answer({ CallSid: "CA1" }))).status, 400);
  const event = { AccountSid: TWILIO.accountSid, FriendlyName: id, StatusCallbackEvent: "participant-leave", CallSid: sid };
  assert.equal((await postVoice("/twilio/voice/conference", event, "wrong-secret")).status, 403);
  assert.equal((await postVoice("/twilio/voice/conference", { ...event, AccountSid: `AC${"9".repeat(32)}` })).status, 403);
  assert.equal((await postVoice("/twilio/voice/wait", {}, "wrong-secret")).status, 403);
  assert.equal((await (await deviceSession(true)).get(`/api/calls?id=${id}`)).ringing, true);
});

test("only an approved device sees or declines a call, or sets the ring time", async () => {
  const { id } = await newCall();
  const pending = await deviceSession(false);
  await rejectsWith(pending.get(`/api/calls?id=${id}`), 403);
  await rejectsWith(pending.post("/api/calls/decline", { id }), 403);
  await rejectsWith(pending.get("/api/ring-time"), 403);
  await rejectsWith(pending.post("/api/ring-time", { seconds: 20 }), 403);
  const api = await deviceSession(true);
  await assert.rejects(api.get("/api/calls?id=unknown"), { status: 404, code: "no_such_call" });
  await rejectsWith(api.get("/api/calls"), 404);
  assert.equal((await api.get(`/api/calls?id=${id}`)).ringing, true);
});

test("the ring time is 30 seconds until set, and keeps exactly the whole seconds from 15 to 60", async () => {
  const api = await deviceSession(true);
  assert.deepEqual(await api.get("/api/ring-time"), { seconds: 30 });
  const allowed = new Set<unknown>(Array.from({ length: 46 }, (_, i) => 15 + i));
  let kept = 30;
  await fc.assert(
    fc.asyncProperty(fc.oneof(fc.integer({ min: 13, max: 62 }), fc.double(), fc.string(), fc.constant(null)), async (seconds) => {
      if (allowed.has(seconds)) {
        await api.post("/api/ring-time", { seconds });
        kept = seconds as number;
      } else await rejectsWith(api.post("/api/ring-time", { seconds }), 400);
      assert.deepEqual(await api.get("/api/ring-time"), { seconds: kept });
    }),
    { numRuns: 60, examples: [[15], [14], [60], [61], [15.5]] },
  );
});

test("hanging up on a call that is already over is no error; any other refusal is, with Twilio's reason", async () => {
  twilioAnswers = () => Response.json({ code: 21220, message: "Invalid call state" }, { status: 400 });
  await endCall(TWILIO, CALL, twilioCalls);
  twilioAnswers = () => Response.json({ code: 70051, message: "Authorization scope" }, { status: 401 });
  await assert.rejects(endCall(TWILIO, CALL, twilioCalls), { message: "Twilio answered 401 to hanging up: 70051 Authorization scope" });
  const ring = { to: "client:phone", url: ORIGIN, seconds: 30 };
  await assert.rejects(startCall(TWILIO, ring, twilioCalls), { message: "Twilio answered 401 to starting a call: error 70051" }, "Twilio's own words can repeat the caller's number");
  twilioAnswers = () => new Response("oops", { status: 502 });
  await assert.rejects(startCall(TWILIO, ring, twilioCalls), { message: "Twilio answered 502 to starting a call, and no error code could be read" });
  await assert.rejects(endCall(TWILIO, CALL, twilioCalls), { message: "Twilio answered 502 to hanging up, and no error code could be read" });
  twilioAnswers = () => Response.json({ sid: "nope" }, { status: 201 });
  await assert.rejects(startCall(TWILIO, ring, twilioCalls), { message: "Twilio started a call but gave no call SID" });
});

test("an incoming call is refused, with no notification, unless Twilio signed it for this account and number", async () => {
  assert.equal((await postVoice("/twilio/voice/inbound", inbound(), "wrong-secret")).status, 403);
  assert.equal((await postVoice("/twilio/voice/inbound", inbound({ AccountSid: `AC${"9".repeat(32)}` }))).status, 403);
  assert.equal((await postVoice("/twilio/voice/inbound", inbound({ To: "+15551239999" }))).status, 403);
  assert.equal((await postVoice("/twilio/voice/inbound", inbound({ CallSid: "nope" }))).status, 400);
  assert.deepEqual(pushes.kinds, []);
});
