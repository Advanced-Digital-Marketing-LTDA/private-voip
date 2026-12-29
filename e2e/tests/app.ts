import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { APIRequestContext } from "@playwright/test";
import { APP_URL, env } from "./device.js";

export const ACCOUNT_SID = env("TWILIO_ACCOUNT_SID");
export const PHONE_NUMBER = env("TWILIO_PHONE_NUMBER");
export const ANDROID_CERT = env("ANDROID_CERT_SHA256");
const WEBHOOK_KEY_ID = env("TWILIO_WEBHOOK_KEY_ID");
const WEBHOOK_SECRET = readFileSync(env("E2E_WEBHOOK_KEY_SECRET_FILE"), "utf8").trim();

// Twilio orders fields by UTF-16 code unit, not by locale.
function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Posts a form to a Twilio webhook, signed with the shared key as Twilio signs it. */
export function signedPost(request: APIRequestContext, path: string, fields: Record<string, string>, secret = WEBHOOK_SECRET) {
  const params = new URLSearchParams(fields);
  let data = APP_URL + path;
  for (const name of [...new Set(params.keys())].sort(byCodeUnit)) {
    for (const value of params.getAll(name).sort(byCodeUnit)) data += name + value;
  }
  return request.post(path, {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-webhooks-signature-settings": `key=${WEBHOOK_KEY_ID},algorithm=HMAC_SHA256`,
      "x-twilio-signature": createHmac("sha256", secret).update(data, "utf8").digest("base64"),
    },
    data: params.toString(),
  });
}

/**
 * Stands in for the browser's push service, which a test browser doesn't have: the page
 * subscribes as it would, and gets a subscription with a real P-256 key on an FCM address.
 */
export const FAKE_PUSH_SERVICE = `(() => {
  let current = null;
  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  PushManager.prototype.getSubscription = async () => current;
  PushManager.prototype.subscribe = async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const p256dh = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
    const auth = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const endpoint = "https://fcm.googleapis.com/fcm/send/e2e-" + auth;
    current = { endpoint, toJSON: () => ({ endpoint, keys: { p256dh, auth } }), unsubscribe: async () => { current = null; return true; } };
    return current;
  };
})();`;
