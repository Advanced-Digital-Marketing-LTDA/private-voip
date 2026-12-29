import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../deploy/reminder/unlock-reminder.sh", import.meta.url));

async function pushServer(status) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, requests, url: `http://127.0.0.1:${server.address().port}` };
}

async function run({ marker, status = 200, appUrl = "https://phone.example.com" }) {
  const dir = await mkdtemp(join(tmpdir(), "reminder-"));
  const mount = join(dir, "mount");
  await mkdir(mount);
  if (marker) await writeFile(join(mount, ".private-voip-encrypted"), "");
  const push = await pushServer(status);
  const envFile = join(dir, "reminder.env");
  await writeFile(envFile, `NTFY_URL=${push.url}/\nNTFY_REMINDER_PASSWORD=s3cret-pw\n`);
  const unlockEnvFile = join(dir, "unlock.env");
  await writeFile(unlockEnvFile, appUrl === null ? "" : `APP_URL='${appUrl}'\n`);
  const code = await new Promise((resolve) => {
    execFile("sh", [script], { env: { ...process.env, MOUNT: mount, ENV_FILE: envFile, UNLOCK_ENV_FILE: unlockEnvFile } },
      (err) => resolve(err ? err.code : 0));
  });
  push.server.close();
  return { code, requests: push.requests };
}

test("locked volume: one high-priority push to the unlock topic as user reminder", async () => {
  const { code, requests } = await run({ marker: false });
  assert.equal(code, 0);
  assert.equal(requests.length, 1);
  const [r] = requests;
  assert.equal(r.method, "POST");
  assert.equal(r.url, "/unlock");
  assert.equal(r.headers.authorization, `Basic ${Buffer.from("reminder:s3cret-pw").toString("base64")}`);
  assert.equal(r.headers.priority, "high");
  // Tapping the push opens the app's own address, which shows the unlock screen.
  assert.equal(r.headers.click, "https://phone.example.com/");
});

test("no app address to open: the run fails instead of sending a push that leads nowhere", async () => {
  const { code, requests } = await run({ marker: false, appUrl: null });
  assert.equal(code !== 0, true);
  assert.equal(requests.length, 0);
});

test("unlocked volume: no push", async () => {
  const { code, requests } = await run({ marker: true });
  assert.equal(code, 0);
  assert.equal(requests.length, 0);
});

test("push refused by ntfy: the run fails so systemd shows it", async () => {
  const { code, requests } = await run({ marker: false, status: 403 });
  assert.equal(requests.length, 1);
  assert.notEqual(code, 0);
});
