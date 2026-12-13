import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CallBook, type PushPayload } from "../src/calls.js";
import type { Config } from "../src/config.js";
import { createHandler } from "../src/http.js";
import { DeviceStore } from "../src/store.js";
import { deviceKeys, sign } from "./helpers.js";

const config: Config = {
  port: 0,
  publicBaseUrl: "https://calls.test",
  dataDir: "",
  twilioAccountSid: `AC${"a".repeat(32)}`,
  twilioApiKeySid: `SK${"b".repeat(32)}`,
  twilioApiKeySecret: "key-secret",
  twilioTwimlAppSid: `AP${"c".repeat(32)}`,
  twilioSharedKeySid: "HKspike",
  twilioSharedKeySecret: "shared-secret",
  twilioNumber: "+14632989623",
  deviceSecret: "d".repeat(43),
  ntfyBaseUrl: "https://ntfy.test",
  ntfyPublishUser: "callserver",
  ntfyPublishPassword: "pw",
};

let server: Server;
let base: string;
const pushes: PushPayload[] = [];
const ended: string[] = [];
let ids = 0;
let dataDir: string;

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "spike-"));
  const store = new DeviceStore(dataDir, config.ntfyBaseUrl);
  const calls = new CallBook({
    now: () => Date.now(),
    setTimer: (ms, fn) => {
      const t = setTimeout(fn, ms).unref();
      return () => clearTimeout(t);
    },
    newId: () => `id-${++ids}`,
    sendPush: async (_d, payload) => {
      pushes.push(payload);
    },
    endCall: async (sid) => {
      ended.push(sid);
    },
    log: () => {},
  });
  server = createServer(
    createHandler({ config: { ...config, dataDir }, calls, store, ringback: Buffer.from("RIFF"), makeToken: () => "jwt", log: () => {} }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(dataDir, { recursive: true, force: true });
});

function twilioPost(path: string, params: Record<string, string>, signWith = config.twilioSharedKeySecret) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": sign(signWith, `${config.publicBaseUrl}${path}`, params),
      "x-twilio-webhooks-signature-settings": `key=${config.twilioSharedKeySid},algorithm=HMAC_SHA256`,
    },
    body: new URLSearchParams(params).toString(),
  });
}

function app(path: string, init: { method?: string; body?: unknown; secret?: string } = {}) {
  return fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${init.secret ?? config.deviceSecret}`,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

function incoming(callSid: string) {
  return { AccountSid: config.twilioAccountSid, CallSid: callSid, From: "+15550001111", To: config.twilioNumber, Direction: "inbound" };
}

test("webhooks with a bad signature or another account are refused", async () => {
  assert.equal((await twilioPost("/twilio/voice/incoming", incoming("CA0"), "wrong")).status, 403);
  assert.equal((await twilioPost("/twilio/voice/incoming", { ...incoming("CA0"), AccountSid: `AC${"f".repeat(32)}` })).status, 403);
  assert.equal((await twilioPost("/twilio/voice/incoming", { ...incoming("CA0"), To: "+15550009999" })).status, 403);
});

test("an oversized body gets a 413 answer", async () => {
  const res = await app("/app/device", { method: "PUT", body: { pad: "x".repeat(20 * 1024) } });
  assert.equal(res.status, 413);
});

test("before the app registers, an incoming call hangs up", async () => {
  const res = await twilioPost("/twilio/voice/incoming", incoming("CA-none"));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<Hangup\/>/);
});

test("app API needs the device secret", async () => {
  assert.equal((await app("/app/token", { secret: "e".repeat(43) })).status, 401);
  assert.equal((await fetch(`${base}/app/token`)).status, 401);
  assert.deepEqual(await (await app("/app/token")).json(), { token: "jwt" });
});

test("device registration only accepts our ntfy server and a 5 to 60 s ring timeout", async () => {
  const keys = deviceKeys();
  const bad = [
    { endpoint: "https://evil.test/upAbc", ...keys, ringTimeoutSeconds: 15 },
    { endpoint: "https://ntfy.test/notup", ...keys, ringTimeoutSeconds: 15 },
    { endpoint: "https://ntfy.test/upAbc", ...keys, ringTimeoutSeconds: 4 },
    { endpoint: "https://ntfy.test/upAbc", ...keys, ringTimeoutSeconds: 61 },
    { endpoint: "https://ntfy.test/upAbc", ...keys, ringTimeoutSeconds: 15.5 },
    { endpoint: "https://ntfy.test/upAbc", p256dh: "AAAA", auth: keys.auth, ringTimeoutSeconds: 15 },
  ];
  for (const body of bad) {
    assert.equal((await app("/app/device", { method: "PUT", body })).status, 400, JSON.stringify(body.endpoint));
  }
  const ok = await app("/app/device", { method: "PUT", body: { endpoint: "https://ntfy.test/upAbc?up=1", ...keys, ringTimeoutSeconds: 15 } });
  assert.equal(ok.status, 200);
});

test("full ring: caller waits muted, app joins once, events are timed", async () => {
  const keys = deviceKeys();
  await app("/app/device", { method: "PUT", body: { endpoint: "https://ntfy.test/upAbc?up=1", ...keys, ringTimeoutSeconds: 30 } });

  const res = await twilioPost("/twilio/voice/incoming", incoming("CA-full"));
  const xml = await res.text();
  const id = /<Conference[^>]*>([^<]+)<\/Conference>/.exec(xml)?.[1];
  assert.ok(id !== undefined);
  assert.match(xml, /startConferenceOnEnter="false"/);
  assert.match(xml, /endConferenceOnExit="true"/);
  assert.match(xml, /record="do-not-record"/);
  assert.match(xml, /waitUrl="https:\/\/calls\.test\/twilio\/voice\/wait"/);
  assert.match(xml, /statusCallback="https:\/\/calls\.test\/twilio\/voice\/conference"/);
  assert.match(xml, /statusCallbackEvent="join leave"/);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pushes.at(-1), { t: "ring", id, from: "+15550001111", ttlMs: 30_000 });

  const wait = await twilioPost("/twilio/voice/wait", { AccountSid: config.twilioAccountSid });
  assert.match(await wait.text(), /<Play loop="0">https:\/\/calls\.test\/ringback\.wav<\/Play>/);

  const ringing = await app(`/app/calls/${id}/events`, { method: "POST", body: { event: "ringing" } });
  assert.equal(ringing.status, 200);
  assert.equal(typeof ((await ringing.json()) as { ms: unknown }).ms, "number");
  assert.equal((await app(`/app/calls/${id}/events`, { method: "POST", body: { event: "made_up" } })).status, 400);
  for (const ageMs of [-1, 1.5, "10", 120_001]) {
    assert.equal((await app(`/app/calls/${id}/events`, { method: "POST", body: { event: "fgs_started", ageMs } })).status, 400);
  }

  const client = { AccountSid: config.twilioAccountSid, CallSid: "CA-app", From: "client:spike-android", callId: id };
  const join = await twilioPost("/twilio/voice/client", client);
  const joinXml = await join.text();
  assert.match(joinXml, /startConferenceOnEnter="true"/);
  assert.match(joinXml, /statusCallback="https:\/\/calls\.test\/twilio\/voice\/conference"/);
  assert.match(joinXml, /statusCallbackEvent="join leave"/);
  assert.match(joinXml, new RegExp(`>${id}</Conference>`));
  assert.match(await (await twilioPost("/twilio/voice/client", { ...client, CallSid: "CA-app2" })).text(), /<Hangup\/>/);
  assert.equal((await twilioPost("/twilio/voice/client", { ...client, From: "client:someone" })).status, 403);
  const state = async () => ((await (await app(`/app/calls/${id}`)).json()) as { state: string; ringMs: number | null });
  assert.equal((await state()).state, "joining");

  const conference = (event: string, callSid: string) =>
    twilioPost("/twilio/voice/conference", { AccountSid: config.twilioAccountSid, FriendlyName: id, StatusCallbackEvent: event, CallSid: callSid });
  assert.equal((await conference("participant-join", "CA-full")).status, 204);
  assert.equal((await state()).state, "joining");
  assert.equal((await conference("participant-join", "CA-app")).status, 204);
  const view = await state();
  assert.equal(view.state, "answered");
  assert.equal(typeof view.ringMs, "number");
});

test("decline from the app ends the caller's leg", async () => {
  const res = await twilioPost("/twilio/voice/incoming", incoming("CA-decline"));
  const id = /<Conference[^>]*>([^<]+)<\/Conference>/.exec(await res.text())?.[1];
  assert.equal((await app(`/app/calls/${id}/decline`, { method: "POST" })).status, 200);
  await new Promise((r) => setImmediate(r));
  assert.ok(ended.includes("CA-decline"));
  assert.equal((await app(`/app/calls/${id}/decline`, { method: "POST" })).status, 409);
});

test("caller hanging up before answer cancels the ring", async () => {
  const res = await twilioPost("/twilio/voice/incoming", incoming("CA-hangup"));
  const id = /<Conference[^>]*>([^<]+)<\/Conference>/.exec(await res.text())?.[1];
  const status = await twilioPost("/twilio/voice/status", { AccountSid: config.twilioAccountSid, CallSid: "CA-hangup", CallStatus: "completed" });
  assert.equal(status.status, 204);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pushes.at(-1), { t: "cancel", id });
});
