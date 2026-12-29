import { execFileSync } from "node:child_process";
import type { Browser, Page } from "@playwright/test";

export function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`Set ${name}; see .github/workflows/checks.yml`);
  return value;
}

export const APP_URL = env("APP_URL");
const APP_CONTAINER = env("E2E_APP_CONTAINER");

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
