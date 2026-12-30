import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { enroll, env, newDevice, type Device } from "../tests/device.js";

test.describe.configure({ mode: "serial" });

const PASSPHRASE = env("UNLOCK_PASSPHRASE");
const root = (...command: string[]) => execFileSync("/usr/bin/sudo", command, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const restartServer = (...args: string[]) => root(fileURLToPath(new URL("restart.sh", import.meta.url)), ...args);
const isMounted = () => readFileSync("/proc/mounts", "utf8").includes(" /srv/private-voip ");

let phone: Device;

test.beforeAll(async ({ browser }) => {
  phone = await newDevice(browser);
});

test.afterEach(() => {
  expect(phone.unexpected).toEqual([]);
});

/** Opens the app's address once the proxy has noticed that the app is gone; until then it waits for the app's old container. */
const openLocked = (page: Page) =>
  expect(async () => {
    await page.goto("/", { timeout: 3_000 });
    await expect(page.locator("#passphrase")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });

const unlockWith = async (page: Page, passphrase: string) => {
  await page.locator("#passphrase").fill(passphrase);
  await page.locator("#unlock-go").click();
};

/** The app itself, on the open volume: its database knows this browser's session. */
const expectApp = async (page: Page) => {
  await expect(page.locator("body")).toHaveAttribute("data-page", "home", { timeout: 120_000 });
  expect(await page.evaluate(async () => (await (await fetch("/api/session")).json()).passkey)).toBe("Phone");
};

test("while the app runs, its address is the app's, and the server says it's ready for the next unlock", async () => {
  const { page } = phone;
  await enroll(page, "Phone");
  await expectApp(page);
  const check = fileURLToPath(new URL("../../deploy/unlock/check.sh", import.meta.url));
  expect(root("sh", check)).toContain("ready: the volume is open, and 1 passkey(s)");
  // A route for another address would leave the app's address dead after a restart.
  expect(() => root("sh", "-c", `sed s/phone/other/ /etc/private-voip/unlock.env > /opt/unlock-e2e/other.env && ENV_FILE=/opt/unlock-e2e/other.env sh ${check}`)).toThrow(/NOT READY: the unlock container's route is/);
});

test("after a restart the app's address asks for the passphrase, a wrong one opens nothing, and the right one brings the app back", async () => {
  restartServer();
  const { page } = phone;
  // The tab is still open on the app: its next request (signing out) finds the server locked.
  await expect(async () => {
    if (await page.locator("#go").isVisible()) await page.locator("#go").click();
    await expect(page.locator("#passphrase")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await unlockWith(page, `${PASSPHRASE} `);
  await expect(page.locator("#status")).toContainText("4 tries left");
  await expect(page.locator("#passphrase")).toHaveValue("");
  expect(isMounted()).toBe(false);
  await unlockWith(page, PASSPHRASE);
  await expectApp(page);
  expect(isMounted()).toBe(true);
});

test("a night locked, with Coolify's cleanup and Coolify refusing at first, still ends in the app without the passphrase a second time", async () => {
  restartServer("cleaned");
  const { page } = phone;
  await openLocked(page);
  root("touch", "/opt/unlock-e2e/refuse");
  await unlockWith(page, PASSPHRASE);
  await expect(page.locator("#status")).toContainText("Coolify answered 503");
  expect(isMounted()).toBe(true);
  root("rm", "/opt/unlock-e2e/refuse");
  await page.locator("#start-go").click();
  await expectApp(page);
});

test("five wrong passphrases stop the sixth, even the right one", async () => {
  restartServer();
  const { page } = phone;
  await openLocked(page);
  for (const left of ["4 tries", "3 tries", "2 tries", "1 try", "0 tries"]) {
    await unlockWith(page, "not it");
    await expect(page.locator("#status")).toContainText(`${left} left`);
  }
  await unlockWith(page, PASSPHRASE);
  await expect(page.locator("#status")).toContainText("Too many wrong passphrases");
  expect(isMounted()).toBe(false);
});

test("an app that hasn't started within 10 minutes can be started again", async () => {
  const { page } = phone;
  await page.route("**/api/unlock", (route) => (route.request().method() === "POST" ? route.fulfill({ json: { state: "starting" } }) : route.continue()));
  await page.clock.install();
  await openLocked(page);
  await unlockWith(page, "x");
  await expect(page.locator("#status")).toContainText("Starting the phone app");
  await page.clock.runFor("09:50");
  await expect(page.locator("#start-go")).toBeHidden();
  await page.clock.runFor("00:20");
  await expect(page.locator("#status")).toContainText("hasn't started within 10 minutes");
  await expect(page.locator("#start-go")).toBeEnabled();
  await page.unroute("**/api/unlock");
});

test("the passphrase leaves the screen even if the passkey is never asked for", async () => {
  const { page } = phone;
  await openLocked(page);
  await page.route("**/api/unlock/options", (route) => route.fulfill({ status: 503, json: { error: "No passkeys." } }), { times: 1 });
  await unlockWith(page, "typed");
  await expect(page.locator("#status")).toContainText("No passkeys.");
  await expect(page.locator("#passphrase")).toHaveValue("");
});

test("the passphrase is in none of the logs", async () => {
  const logs = root("sh", "-c", "journalctl --no-pager; for c in $(docker ps -aq); do docker logs $c 2>&1; done");
  expect(logs).toContain("unlock_listening");
  expect(logs.includes(PASSPHRASE)).toBe(false);
});
