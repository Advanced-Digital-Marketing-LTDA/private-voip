import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import twilio from "twilio";
import { sendNotification } from "web-push";
import { CallBook } from "./calls.js";
import { loadConfig } from "./config.js";
import { createHandler } from "./http.js";
import { ringbackWav } from "./ringback.js";
import { DeviceStore, ensureDir, jsonlLogger } from "./store.js";
import { voiceToken } from "./token.js";

const config = loadConfig(process.env);
await ensureDir(config.dataDir);
const store = new DeviceStore(config.dataDir, config.ntfyBaseUrl);
await store.load();
const log = jsonlLogger(config.dataDir);
const ntfyAuth = `Basic ${Buffer.from(`${config.ntfyPublishUser}:${config.ntfyPublishPassword}`).toString("base64")}`;
const rest = twilio(config.twilioApiKeySid, config.twilioApiKeySecret, { accountSid: config.twilioAccountSid });

const calls = new CallBook({
  now: () => Date.now(),
  setTimer: (ms, fn) => {
    const timer = setTimeout(fn, ms).unref();
    return () => clearTimeout(timer);
  },
  newId: () => randomUUID(),
  sendPush: async (device, payload) => {
    await sendNotification(
      { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
      JSON.stringify(payload),
      {
        TTL: device.ringTimeoutSeconds,
        urgency: "high",
        contentEncoding: "aes128gcm",
        timeout: 5000,
        headers: { Authorization: ntfyAuth },
      },
    );
  },
  endCall: async (callSid) => {
    await rest.calls(callSid).update({ status: "completed" });
  },
  log,
});

function makeToken(): string {
  return voiceToken({
    accountSid: config.twilioAccountSid,
    apiKeySid: config.twilioApiKeySid,
    apiKeySecret: config.twilioApiKeySecret,
    twimlAppSid: config.twilioTwimlAppSid,
  });
}

const server = createServer(createHandler({ config, calls, store, ringback: ringbackWav(), makeToken, log }));
server.listen(config.port, () => log({ event: "listening", port: config.port }));

process.on("SIGTERM", () => server.close(() => process.exit(0)));
