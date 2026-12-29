// The real server for the app's own tests: server/dist on a real Postgres and a real ntfy, with
// only Twilio stood in for. A second port arranges what a test needs, using the
// server's own code and the web app's own encryption script, so each side opens what the
// other sealed.
//
// Build the server first (npm run build in server/), set TEST_ADMIN_URL, TEST_APP_URL,
// TEST_OWNER_URL, ANDROID_CERT_SHA256, NTFY_BASE_URL, NTFY_SERVER_PASSWORD and NTFY_PHONE_PASSWORD, then: node harness.mjs <app port> <control port>
import { generateKeyPairSync, randomBytes, webcrypto } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createApp } from "../../server/dist/src/app.js";
import { loadConfig } from "../../server/dist/src/config.js";
import { KEYS_SCRIPT } from "../../server/dist/src/keysClient.js";
import { mediaHost } from "../../server/dist/src/mediaHost.js";
import { migrate } from "../../server/dist/src/migrate.js";
import { copyPasskeys, readPasskeyCopy } from "../../server/dist/src/passkeyCopy.js";
import { encryptPayload, pusher, vapidKeyFromPem } from "../../server/dist/src/push.js";
import { seal } from "../../server/dist/src/sealed.js";
import { mediaAad, mediaPlaintext, messageAad, storeInbound } from "../../server/dist/src/texts.js";
import { TWILIO, VOICE } from "../../server/dist/test/helpers/twilio.js";
import { expectedSignature } from "../../server/dist/src/twilio.js";
import { createUnlockApp } from "../../server/dist/src/unlock.js";

const pg = createRequire(new URL("../../server/package.json", import.meta.url))("pg");
const [appPort, controlPort] = process.argv.slice(2).map(Number);
const origin = `http://localhost:${appPort}`;
// The server's own check of its settings, so a missing or malformed certificate stops the tests here.
const config = loadConfig({ PORT: String(appPort), DATABASE_URL: process.env.TEST_APP_URL, APP_ORIGIN: origin, ANDROID_CERT_SHA256: process.env.ANDROID_CERT_SHA256, NTFY_BASE_URL: process.env.NTFY_BASE_URL });
const pool = new pg.Pool({ connectionString: process.env.TEST_APP_URL, max: 4 });
const admin = new pg.Pool({ connectionString: process.env.TEST_ADMIN_URL, max: 1 });

const context = { crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob };
runInNewContext(KEYS_SCRIPT, context);
const K = context.PrivateVoipKeys;

let sent = [];
let refuse = null;
/** The calls this server hung up on. */
let hungUp = [];
/** Requests for this path wait, unanswered, until they're released. */
let held = null;
let waiting = [];
const sid = () => `CA${randomBytes(16).toString("hex")}`;
/** Twilio's Calls API: starting a call, or hanging up on one. */
const twilioCalls = (url) => {
  const leg = /\/Calls\/(CA[0-9a-f]{32})\.json$/.exec(url)?.[1];
  if (leg === undefined) return new Response(JSON.stringify({ sid: sid() }), { status: 201 });
  hungUp.push(leg);
  return new Response("{}");
};
const twilio = async (url, init) => {
  if (/\/Calls(\/CA[0-9a-f]{32})?\.json$/.test(url) && init.method === "POST") return twilioCalls(url);
  if (!url.endsWith("/Messages.json") || init.method !== "POST") throw new Error(`unexpected Twilio call ${init.method} ${url}`);
  if (refuse !== null) return new Response(JSON.stringify(refuse), { status: refuse.status ?? 400 });
  const form = new URLSearchParams(init.body);
  sent.push({ to: form.get("To"), body: form.get("Body"), files: form.getAll("MediaUrl").length });
  return new Response(JSON.stringify({ sid: `SM${randomBytes(16).toString("hex")}`, status: "queued" }), { status: 201 });
};

const vapid = vapidKeyFromPem(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" }).toString());
const push = pusher(pool, vapid, origin, { origin: config.ntfyOrigin, password: process.env.NTFY_SERVER_PASSWORD }, fetch);

await migrate(process.env.TEST_OWNER_URL);
// Push addresses are https only. In this throwaway database, the tests' own ntfy is allowed too.
await admin.query(`alter table app.push_subscriptions drop constraint push_subscriptions_endpoint_check,
  add constraint push_subscriptions_endpoint_check check (endpoint ~ '^(https://|http://localhost:)')`);
const passkeysFile = join(mkdtempSync(join(tmpdir(), "voip-passkeys-")), "passkeys.json");
const app = createApp(pool, config, TWILIO, twilio, mediaHost(), push, { config: VOICE, sdk: "" }, () => copyPasskeys(pool, passkeysFile));

/** How long the app takes to be back once Coolify was asked to start it. */
const START_MS = 1_500;
/** While the encrypted volume is locked, the real unlock service answers instead of the app; only the server's root helper is stood in for. */
let locked = null;
function lockedServer(passphrase, refusals, unlockMs) {
  let open = false;
  const start = () => {
    if (refusals-- > 0) return "refused 503";
    const starting = locked;
    setTimeout(() => {
      if (locked === starting) locked = null;
    }, START_MS);
    return "starting";
  };
  return createUnlockApp(config, () => readPasskeyCopy(passkeysFile), async (command, typed) => {
    if (command === "status") return open ? "open" : "locked";
    if (command === "start") return open ? start() : "locked";
    if (typed !== passphrase) return "wrong 4";
    await new Promise((resolve) => setTimeout(resolve, unlockMs));
    open = true;
    return start();
  });
}
const server = createServer((req, res) => {
  if (locked !== null) locked.handle(req, res);
  else if (req.url === held) waiting.push([req, res]);
  else app.handle(req, res);
}).listen(appPort, "127.0.0.1");

/** A signed-in browser, as the web app's scripts see it. */
async function browser() {
  const { hashToken, newToken } = await import("../../server/dist/src/auth.js");
  const token = newToken();
  const passkey = randomBytes(16).toString("base64url");
  await admin.query("insert into app.passkeys (id, public_key, label) values ($1, $2, 'web')", [passkey, Buffer.of(0)]);
  await admin.query("insert into app.sessions (token_hash, passkey_id, expires_at) values ($1, $2, now() + interval '1 hour')", [hashToken(token), passkey]);
  const call = async (method, path, body) => {
    const res = await fetch(origin + path, {
      method,
      headers: { cookie: `__Host-session=${token}`, origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  let device;
  const store = {
    get: async () => device,
    async put(d) {
      device = d;
    },
  };
  return { token, store, api: { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b ?? {}) } };
}

/** Posts a webhook as Twilio does, signed with this app's key; answers with the TwiML. */
async function webhook(path, fields) {
  const params = new URLSearchParams({ AccountSid: TWILIO.accountSid, ...fields });
  const res = await fetch(origin + path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-webhooks-signature-settings": `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256`,
      "x-twilio-signature": expectedSignature(TWILIO.webhookKeySecret, origin + path, params),
    },
    body: params,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${text}`);
  return text;
}
const conferenceIn = (twiml) => /([\w-]{22})<\/Conference>/.exec(twiml)?.[1] ?? null;

const basic = (user, password) => "Basic " + Buffer.from(`${user}:${password}`).toString("base64");

async function postToNtfy(endpoint, body) {
  const headers = { authorization: basic("server", process.env.NTFY_SERVER_PASSWORD), "content-encoding": "aes128gcm" };
  const res = await fetch(endpoint, { method: "POST", headers, body });
  if (!res.ok) throw new Error(`ntfy: ${res.status} ${await res.text()}`);
}

let web = null;
const commands = {
  async reset() {
    await commands.start();
    await admin.query("truncate app.passkeys, app.sessions, app.account_key, app.devices, app.messages, app.used_login_challenges cascade");
    await admin.query("update app.call_settings set ring_seconds = 30");
    sent = [];
    refuse = null;
    hungUp = [];
    held = null;
    locked = null;
    for (const [, res] of waiting.splice(0)) res.destroy();
    web = null;
  },
  /** Saves a passkey, as adding it in the web app does. */
  async passkey({ id, cose }) {
    await admin.query("insert into app.passkeys (id, public_key, transports, label) values ($1, $2, '{internal}', 'phone')", [id, Buffer.from(cose, "base64url")]);
  },
  /** A signed-in session token, for tests that aren't about signing in. */
  async session() {
    return { token: (await browser()).token };
  },
  /** Sets up encryption in the web app; answers with the recovery key it shows. */
  async setUp() {
    web = await browser();
    const { device } = await K.loadDevice(web.api, web.store, "web");
    const started = await K.startSetup(device);
    await K.finishSetup(web.api, started, started.recoveryText, "web");
    return { recoveryKey: started.recoveryText };
  },
  /** Approves, in the web app, the one device that is waiting; answers with its code. */
  async approve() {
    const { device, state } = await K.loadDevice(web.api, web.store, "web");
    const [waiting, ...others] = (await web.api.get("/api/devices")).filter((d) => d.status === "pending");
    if (waiting === undefined || others.length > 0) throw new Error("expected one waiting device");
    await K.approve(web.api, device, state, waiting);
    return { code: waiting.code, label: waiting.label };
  },
  /** Stores an inbound text as the webhook does, and any files as the media sync does. */
  async receive({ sid, from, body, arrivedAt, files = [], missing = 0 }) {
    const numMedia = files.length + missing;
    await storeInbound(pool, { sid, from, to: TWILIO.phoneNumber, body, numMedia }, new Date(arrivedAt), "webhook");
    const key = (await pool.query("select public_key from app.account_key")).rows[0].public_key;
    for (const [n, f] of files.entries()) {
      const box = seal(key, mediaPlaintext(f.contentType, Buffer.from(f.data, "base64url")), "media", mediaAad(sid, n));
      await pool.query("insert into app.media (message_sid, n, sealed) values ($1, $2, $3)", [sid, n, box]);
    }
  },
  /** Moves one text's sealed box onto another, as a tampering server could. */
  async swap({ from, to }) {
    await admin.query("update app.messages set sealed = (select sealed from app.messages where twilio_sid = $1) where twilio_sid = $2", [from, to]);
  },
  /** Replaces what an inbound text's box holds, sealed properly for that text. */
  async rewrite({ sid, plaintext }) {
    const key = (await pool.query("select public_key from app.account_key")).rows[0].public_key;
    const box = seal(key, Buffer.from(plaintext), "message", messageAad(sid, "inbound"));
    await admin.query("update app.messages set sealed = $1 where twilio_sid = $2", [box, sid]);
  },
  /** Takes the server off the network, and brings it back. */
  async stop() {
    server.close();
    server.closeAllConnections();
  },
  async start() {
    if (!server.listening) await once(server.listen(appPort, "127.0.0.1"), "listening");
  },
  /** Restarts the server: its volume is locked with this passphrase, and Coolify refuses the first `refusals` starts. Unlocking takes `unlockMs`. */
  async lock({ passphrase, refusals = 0, unlockMs = 0 }) {
    await copyPasskeys(pool, passkeysFile);
    locked = lockedServer(passphrase, refusals, unlockMs);
  },
  /** Someone unlocks the server from another device, and its app is back. */
  async unlockedElsewhere() {
    locked = null;
  },
  async refuse(answer) {
    refuse = answer;
  },
  async accept() {
    refuse = null;
  },
  /** Pushes "text" to every subscribed device, or "call" with a call's id, as the webhooks do. */
  async push({ kind, call }) {
    await push.notify(kind, call);
  },
  /** Someone calls the number; answers with the call's id and the caller's leg. */
  async callIn({ from }) {
    const caller = sid();
    const call = conferenceIn(await webhook("/twilio/voice/inbound", { To: TWILIO.phoneNumber, From: from, CallSid: caller }));
    return { call, caller };
  },
  /** That caller hangs up. */
  async callerGone({ caller }) {
    await webhook("/twilio/voice/status", { CallSid: caller, CallStatus: "completed" });
  },
  /** What Twilio does when the app connects with these parameters; answers with the app's leg and where the server puts it. "silent" keeps Twilio's word that the leg joined from the server. */
  async connect({ silent, ...params }) {
    const leg = sid();
    const twiml = await webhook("/twilio/voice/outbound", { ApplicationSid: VOICE.twimlAppSid, From: "client:phone", CallSid: leg, ...params });
    const call = conferenceIn(twiml);
    if (call !== null && silent === undefined) await webhook("/twilio/voice/conference", { FriendlyName: call, StatusCallbackEvent: "participant-join", CallSid: leg });
    return { leg, call, number: /<Number>([^<]+)<\/Number>/.exec(twiml)?.[1] ?? null };
  },
  hungUp: async () => hungUp,
  /** Sets how long calls ring. */
  async ringFor({ seconds }) {
    await admin.query("update app.call_settings set ring_seconds = $1", [seconds]);
  },
  /** Leaves the app's requests for a path waiting, as a stalled network does, until they're released. */
  async hold({ path }) {
    held = path;
  },
  async release() {
    held = null;
    for (const [req, res] of waiting.splice(0)) app.handle(req, res);
  },
  /** Pushes something that isn't encrypted to every subscribed device, as a server gone wrong could. */
  async pushUnreadable() {
    for (const { endpoint } of await commands.subscriptions()) await postToNtfy(endpoint, "not encrypted");
  },
  /** Pushes a kind this app doesn't know to every subscribed device, as a newer server could. */
  async pushUnknown() {
    for (const { endpoint, p256dh, auth } of await commands.subscriptions()) {
      await postToNtfy(endpoint, encryptPayload(Buffer.from('{"kind":"later"}'), Buffer.from(p256dh, "base64url"), Buffer.from(auth, "base64url")));
    }
  },
  /** The messages ntfy still has for an address, read as the phone's user. */
  async kept({ endpoint }) {
    const authorization = basic("phone", process.env.NTFY_PHONE_PASSWORD);
    const res = await fetch(`${endpoint.split("?")[0]}/json?poll=1&since=all`, { headers: { authorization } });
    if (!res.ok) throw new Error(`ntfy: ${res.status} ${await res.text()}`);
    return (await res.text()).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line).id);
  },
  /** Forgets every push address, as the server does when a push service says one is gone. */
  async forgetAddresses() {
    await pool.query("delete from app.push_subscriptions");
  },
  /** Ends every session on the server. */
  async endSessions() {
    await admin.query("delete from app.sessions");
  },
  sent: async () => sent,
  subscriptions: async () =>
    (await pool.query("select endpoint, p256dh, auth from app.push_subscriptions")).rows.map((r) => ({
      endpoint: r.endpoint,
      p256dh: r.p256dh.toString("base64url"),
      auth: r.auth.toString("base64url"),
    })),
};

createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  try {
    const answer = await commands[req.url.slice(1)](text === "" ? {} : JSON.parse(text));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer ?? {}));
  } catch (err) {
    console.error(err);
    res.writeHead(500).end(String(err));
  }
}).listen(controlPort, "127.0.0.1", () => console.log("ready"));
