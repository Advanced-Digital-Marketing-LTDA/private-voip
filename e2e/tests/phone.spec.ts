import { expect, test, type Route } from "@playwright/test";
import { ACCOUNT_SID, ANDROID_CERT, FAKE_PUSH_SERVICE, PHONE_NUMBER, signedPost } from "./app.js";
import { enroll, newDevice, type Device } from "./device.js";

// One account, used by every step in order: the first device sets up encryption, the
// others are approved by it or by the recovery key.
test.describe.configure({ mode: "serial" });

const SENDER = "+15005550001";
const hex32 = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

let first: Device;
let recoveryKey = "";
let textBody = "";

const opened: Device[] = [];
const open = async (browser: Parameters<typeof newDevice>[0]) => {
  const device = await newDevice(browser);
  opened.push(device);
  return device;
};

test.afterEach(() => {
  for (const device of opened) expect(device.unexpected).toEqual([]);
});

test.afterAll(async () => {
  for (const device of opened) await device.context.close();
});

test("Android can check, without a session or a redirect, that the site trusts the app's own certificate only", async ({ request }) => {
  const answer = await request.get("/.well-known/assetlinks.json", { maxRedirects: 0 });
  expect(answer.status()).toBe(200);
  const links = (await answer.json()) as { relation: string[]; target: { package_name: string; sha256_cert_fingerprints: string[] } }[];
  const mayUsePasskeys = links.filter((l) => l.relation.includes("delegate_permission/common.get_login_creds")).map((l) => l.target);
  expect(mayUsePasskeys).toEqual([{ namespace: "android_app", package_name: "com.adm.privatephone", sha256_cert_fingerprints: [ANDROID_CERT] }]);
});

test("a new passkey signs in to the home page, and every other route needs a session", async ({ browser, request }) => {
  expect((await request.get("/api/session")).status()).toBe(401);
  expect((await request.get("/")).status()).toBe(401);
  first = await open(browser);
  await first.context.addInitScript(FAKE_PUSH_SERVICE);
  await first.context.grantPermissions(["notifications"]);
  await enroll(first.page, "Laptop");
  const session = await first.page.request.get("/api/session");
  expect(session.status()).toBe(200);
  expect((await session.json()).passkey).toBe("Laptop");
});

test("a text that comes in before encryption is set up isn't stored", async ({ request }) => {
  const res = await signedPost(request, "/twilio/sms", { AccountSid: ACCOUNT_SID, To: PHONE_NUMBER, From: SENDER, MessageSid: `SM${hex32()}`, Body: "early" });
  expect(res.status()).toBe(503);
});

test("setting up encryption needs the recovery key typed back, and then this device can read the history", async () => {
  const { page } = first;
  await page.locator("#setup-start").click();
  recoveryKey = (await page.locator("#recovery-text").textContent()) ?? "";
  expect(recoveryKey).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]$/);
  await page.locator("#recovery-confirm").fill(recoveryKey.replace(/.$/, (c) => (c === "0" ? "1" : "0")));
  await page.locator("#setup-finish").click();
  await expect(page.locator("#keys-error")).not.toBeEmpty();
  expect((await (await page.request.get("/api/keys")).json()).setUp).toBe(false);
  await page.locator("#recovery-confirm").fill(recoveryKey);
  await page.locator("#setup-finish").click();
  await expect(page.locator("#keys-status")).toHaveText("This device can read your history.");
  await expect(page.locator("#messages")).toBeVisible();
});

test("notifications turn on and off for this browser, and the server takes each change", async () => {
  const { page } = first;
  await expect(page.locator("#push-on")).toBeVisible();
  const subscribed = page.waitForResponse((r) => r.url().endsWith("/api/push/subscribe"));
  await page.locator("#push-on").click();
  expect((await subscribed).status()).toBe(200);
  await expect(page.locator("#push-off")).toBeVisible();
  await expect(page.locator("#push-on")).toBeHidden();
  const unsubscribed = page.waitForResponse((r) => r.url().endsWith("/api/push/unsubscribe"));
  await page.locator("#push-off").click();
  expect((await unsubscribed).status()).toBe(200);
  await expect(page.locator("#push-on")).toBeVisible();
});

test("a signed incoming text opens in the browser, and an unsigned one is refused", async ({ request }) => {
  textBody = `Hello ${hex32()}`;
  const unsigned = await request.post("/twilio/sms", { form: { AccountSid: ACCOUNT_SID, To: PHONE_NUMBER, From: SENDER, MessageSid: `SM${hex32()}`, Body: "forged" } });
  expect(unsigned.status()).toBe(403);
  const forged = await signedPost(request, "/twilio/sms", { AccountSid: ACCOUNT_SID, To: PHONE_NUMBER, From: SENDER, MessageSid: `SM${hex32()}`, Body: "forged" }, "not the key");
  expect(forged.status()).toBe(403);
  const signed = await signedPost(request, "/twilio/sms", { AccountSid: ACCOUNT_SID, To: PHONE_NUMBER, From: SENDER, MessageSid: `SM${hex32()}`, Body: textBody });
  expect(signed.status()).toBe(200);
  const { page } = first;
  await page.locator("#messages-refresh").click();
  await page.locator("#convo-list button", { hasText: SENDER }).click();
  await expect(page.locator("#thread")).toContainText(textBody);
  await expect(page.locator("#thread")).not.toContainText("forged");
  await expect(page.locator("#thread")).not.toContainText("early");
});

test("signing out ends the session, and the passkey signs back in", async () => {
  const { page } = first;
  await page.locator("#go").click();
  await page.waitForURL(/\/login$/);
  expect((await page.request.get("/api/session")).status()).toBe(401);
  await page.locator("#go").click();
  await page.waitForURL(/\/$/);
  await expect(page.locator("#keys-status")).toHaveText("This device can read your history.");
});

test("a second device waits for approval, gets no calling pass until then, and reads the history once the first device approves its code", async ({ browser }) => {
  const second = await open(browser);
  {
    await enroll(second.page, "Phone");
    await expect(second.page.locator("#keys-status")).toHaveText("This device can't read your history yet.");
    const code = (await second.page.locator("#my-code").textContent()) ?? "";
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect((await second.page.request.get("/api/voice/token")).status()).toBe(403);
    expect((await second.page.request.get("/api/messages")).status()).toBe(403);

    await first.page.reload();
    const waiting = first.page.locator("#pending-list li", { hasText: code });
    await expect(waiting).toHaveCount(1);
    first.page.removeAllListeners("dialog");
    first.page.once("dialog", (dialog) => {
      expect([dialog.type(), dialog.message()]).toEqual(["confirm", `Approve only if the other device shows the code ${code}. Approve it?`]);
      void dialog.accept();
    });
    await waiting.getByRole("button", { name: "Approve" }).click();
    await expect(first.page.locator("#pending-list")).toHaveText("No devices are waiting.");

    await second.page.locator("#pending-refresh").click();
    await expect(second.page.locator("#keys-status")).toHaveText("This device can read your history.");
    expect((await second.page.request.get("/api/voice/token")).status()).toBe(200);
    // With its calling pass, the page's Voice SDK tries to reach Twilio (refused here).
    await expect.poll(() => second.twilio.some((url) => url.startsWith("wss://"))).toBe(true);
    await second.page.locator("#convo-list button", { hasText: SENDER }).click();
    await expect(second.page.locator("#thread")).toContainText(textBody);
  }
});

test("a device approved with the recovery key reads the history; a wrong key is refused", async ({ browser }) => {
  const third = await open(browser);
  {
    await enroll(third.page, "Tablet");
    await expect(third.page.locator("#keys-pending")).toBeVisible();
    await third.page.locator("#recovery-input").fill("0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0");
    await third.page.locator("#recover-go").click();
    await expect(third.page.locator("#keys-error")).not.toBeEmpty();
    expect((await third.page.request.get("/api/messages")).status()).toBe(403);
    await third.page.locator("#recovery-input").fill(recoveryKey);
    await third.page.locator("#recover-go").click();
    await expect(third.page.locator("#keys-status")).toHaveText("This device can read your history.");
    await third.page.locator("#convo-list button", { hasText: SENDER }).click();
    await expect(third.page.locator("#thread")).toContainText(textBody);
  }
});

/** Someone calls; the call's id, which only the conference they wait in shows. */
async function callIn(request: Parameters<typeof signedPost>[0]): Promise<string> {
  const fields = { AccountSid: ACCOUNT_SID, To: PHONE_NUMBER, From: SENDER, CallSid: `CA${hex32()}` };
  expect((await request.post("/twilio/voice/inbound", { form: fields })).status()).toBe(403);
  const res = await signedPost(request, "/twilio/voice/inbound", fields);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("text/xml");
  const id = /<Conference startConferenceOnEnter="false"[^>]*>([\w-]{22})<\/Conference>/.exec(await res.text())?.[1];
  if (id === undefined) throw new Error("the caller doesn't wait in a conference");
  return id;
}

test("a signed incoming call waits until a browser answers it, and a second browser is turned away", async ({ request }) => {
  const id = await callIn(request);
  const answer = () => signedPost(request, `/twilio/voice/answer?call=${id}`, { AccountSid: ACCOUNT_SID, From: PHONE_NUMBER, To: "client:phone", CallSid: `CA${hex32()}` });
  expect((await (await first.page.request.get(`/api/calls?id=${id}`)).json()).ringing).toBe(true);
  expect(await (await answer()).text()).toContain(`${id}</Conference>`);
  expect(await (await answer()).text()).toContain("<Hangup/>");
  expect((await (await first.page.request.get(`/api/calls?id=${id}`)).json()).ringing).toBe(false);
});

/** Stands in for Twilio's SDK, which can't reach Twilio here: window.ring() is a call that comes in with these parameters. */
const FAKE_VOICE_SDK = `window.Twilio = { Device: class {
  static isSupported = true;
  on(name, heard) { (this.heard ??= {})[name] = heard; }
  async register() {
    window.ring = (params) => {
      const heard = {};
      this.heard.incoming({
        customParameters: new Map(Object.entries(params)),
        on: (name, f) => { heard[name] = f; },
        isMuted: () => false,
        accept: () => heard.accept(),
        disconnect: () => heard.disconnect(),
        reject: () => heard.reject(),
      });
    };
    this.heard.registered();
  }
} };`;

test("the page shows who is calling, and answers, hangs up and declines there", async ({ request }) => {
  const { page } = first;
  await page.route("**/voice-sdk.js", (route) => route.fulfill({ contentType: "text/javascript", body: FAKE_VOICE_SDK }));
  await page.reload();
  await expect(page.locator("#call-form")).toBeVisible();
  await expect(page.locator("#call-status")).toContainText("Ready");
  const ring = async () => {
    const call = await callIn(request);
    await page.evaluate((params) => (globalThis as unknown as { ring(p: object): void }).ring(params), { from: SENDER, call });
    await expect(page.locator("#call-from")).toHaveText(SENDER);
    return call;
  };
  const status = page.locator("#call-status");

  await ring();
  await page.locator("#call-answer").click();
  await expect(status).toHaveText("On a call.");
  await page.locator("#call-hangup").click();
  await expect(status).toHaveText("Call ended.");

  // The caller has gone by the time Decline is pressed: nothing to say.
  const gone = await ring();
  expect((await page.request.post("/api/calls/decline", { headers: { origin: new URL(page.url()).origin }, data: { id: gone } })).status()).toBe(200);
  const answered = page.waitForResponse("**/api/calls/decline");
  await page.locator("#call-decline").click();
  expect((await answered).status()).toBe(409);
  await expect(status).toHaveText("Call declined.");

  for (const [name, fail] of [
    ["(500)", (route: Route) => route.fulfill({ status: 500, json: {} })],
    ["Failed to fetch", (route: Route) => route.abort()],
  ] as const) {
    await ring();
    await page.route("**/api/calls/decline", fail);
    await page.locator("#call-decline").click();
    await expect(status).toContainText("Couldn't end the call for the caller");
    await expect(status).toContainText(name);
    await page.unroute("**/api/calls/decline");
  }

  const id = await ring();
  await page.locator("#call-decline").click();
  await expect.poll(async () => (await (await page.request.get(`/api/calls?id=${id}`)).json()).ringing).toBe(false);
  await expect(page.locator("#call-form")).toBeVisible();
  await page.unroute("**/voice-sdk.js");
});

test("an open page loads again, to show the unlock screen, as soon as any request finds the server locked", async () => {
  const { page } = first;
  let loads = 0;
  page.on("load", () => loads++);
  const answerOnce = (path: string, code: string) => page.route(path, (route) => route.fulfill({ status: 503, json: { error: "Locked.", code } }), { times: 1 });
  const ready = () => expect(page.locator("#push-on")).toBeVisible();
  // These are asked as the page opens, so it opens twice.
  for (const path of ["**/api/keys", "**/api/messages*", "**/api/voice/token"]) {
    for (const [code, expected] of [["locked", 2], ["not_running", 2], ["another_reason", 1]] as const) {
      loads = 0;
      const answered = page.waitForResponse((r) => r.status() === 503);
      await answerOnce(path, code);
      await page.reload();
      await answered;
      await expect.poll(() => loads, { message: `${path} ${code}` }).toBe(expected);
      await page.reload();
      await ready();
    }
  }
  // Unless that would throw away a text being written: then the error says why it wasn't sent.
  loads = 0;
  await page.locator("#send-to").fill(SENDER);
  await page.locator("#send-body").fill("a long text");
  await answerOnce("**/api/messages/send", "not_running");
  await page.locator("#send-go").click();
  await expect(page.locator("#messages-status")).toContainText("Locked.");
  await expect(page.locator("#send-body")).toHaveValue("a long text");
  expect(loads).toBe(0);
  await page.locator("#send-body").fill("");
  for (const path of ["**/api/push/key", "**/api/push/subscribe"]) {
    loads = 0;
    await answerOnce(path, "locked");
    await page.locator("#push-on").click();
    await expect.poll(() => loads, { message: path }).toBe(1);
    await ready();
  }
});
