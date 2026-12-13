import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_IDENTITY, TOKEN_TTL_SECONDS, voiceToken } from "../src/token.js";

test("voice token lets the app call out only through our TwiML App and never receive calls", () => {
  const jwt = voiceToken({
    accountSid: `AC${"1".repeat(32)}`,
    apiKeySid: `SK${"2".repeat(32)}`,
    apiKeySecret: "secret",
    twimlAppSid: `AP${"3".repeat(32)}`,
  });
  const payload = JSON.parse(Buffer.from(jwt.split(".")[1] as string, "base64url").toString("utf8"));
  assert.equal(payload.iss, `SK${"2".repeat(32)}`);
  assert.equal(payload.sub, `AC${"1".repeat(32)}`);
  const lifetime = payload.exp - Math.floor(Date.now() / 1000);
  assert.ok(lifetime > TOKEN_TTL_SECONDS - 5 && lifetime <= TOKEN_TTL_SECONDS);
  assert.equal(payload.grants.identity, APP_IDENTITY);
  assert.deepEqual(payload.grants.voice, { outgoing: { application_sid: `AP${"3".repeat(32)}` } });
});
