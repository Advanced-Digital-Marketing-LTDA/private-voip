import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { APIRequestContext, Browser, Page } from "@playwright/test";

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`Set ${name}; see .github/workflows/checks.yml`);
  return value;
}

export const APP_URL = env("APP_URL");
const APP_CONTAINER = env("E2E_APP_CONTAINER");
export const ACCOUNT_SID = env("TWILIO_ACCOUNT_SID");
export const PHONE_NUMBER = env("TWILIO_PHONE_NUMBER");
export const ANDROID_CERT = env("ANDROID_CERT_SHA256");
const WEBHOOK_KEY_ID = env("TWILIO_WEBHOOK_KEY_ID");
const WEBHOOK_SECRET = readFileSync(env("E2E_WEBHOOK_KEY_SECRET_FILE"), "utf8").trim();

// An absolute path, so nothing earlier on PATH stands in for it.
const DOCKER = "/usr/bin/docker";

/** A one-time passkey link, made the only way there is: the enroll command in the app container. */
export function enrollLink(): string {
  const out = execFileSync(DOCKER, ["exec", APP_CONTAINER, "node", "dist/src/bin/enroll.js"], { encoding: "utf8" });
  const link = out.split("\n").find((line) => line.startsWith(`${APP_URL}/enroll#`));
  if (link === undefined) throw new Error(`The enroll command printed no link:\n${out}`);
  return link;
}

/**
 * A browser profile of its own (its own device key in IndexedDB) with a virtual passkey
 * authenticator. Nothing leaves this machine: requests to Twilio (the Voice SDK) are
 * refused and listed in `twilio`, and a request to any other outside host fails the test
 * through `unexpected`, as does any error the page throws or any dialog no test expects.
 */
export async function newDevice(browser: Browser) {
  const context = await browser.newContext();
  const twilio: string[] = [];
  const unexpected: string[] = [];
  const local = new URL(APP_URL).host;
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.host === local) return route.continue();
    if (TWILIO_HOST.test(url.hostname)) twilio.push(url.href);
    else unexpected.push(`request to ${url.href}`);
    return route.abort();
  });
  await context.routeWebSocket(/^wss?:\/\//, (ws) => {
    const url = new URL(ws.url());
    if (TWILIO_HOST.test(url.hostname)) twilio.push(url.href);
    else unexpected.push(`WebSocket to ${url.href}`);
    void ws.close();
  });
  const page = await context.newPage();
  page.on("pageerror", (err) => unexpected.push(`page error: ${err.message}`));
  page.on("dialog", (dialog) => {
    unexpected.push(`unexpected ${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss();
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { context, page, twilio, unexpected };
}

export type Device = Awaited<ReturnType<typeof newDevice>>;

const TWILIO_HOST = /^([a-z0-9-]+\.)*twilio\.com$/;

/** Adds a passkey named `label` in this browser and opens the home page. */
export async function enroll(page: Page, label: string): Promise<void> {
  await page.goto(enrollLink());
  await page.locator("#label").fill(label);
  await page.locator("#go").click();
  await page.waitForURL(`${APP_URL}/`);
}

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
