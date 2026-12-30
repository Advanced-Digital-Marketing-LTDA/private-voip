import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../deploy/unlock/helper.sh", import.meta.url));
const APP = "abcdefghijklmnopqrstuvwx";
const TOKEN = "7|made-up-token";

/** A server with a locked volume, an unlock.sh that takes one passphrase, and a Coolify that answers `status`. */
async function server(t, { status = 200, open = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "unlock-"));
  const mount = join(dir, "mount");
  await mkdir(mount);
  const marker = join(mount, ".private-voip-encrypted");
  if (open) await writeFile(marker, "");
  // As unlock.sh with cryptsetup: the passphrase is the rest of standard input's line, and a wrong one exits with 2.
  const unlock = join(dir, "unlock.sh");
  await writeFile(unlock, `#!/bin/sh
IFS= read -r p || true
printf '%s' "$p" > "${dir}/got"
echo "unlock.sh talks to people"
case "$p" in "right  one \\\\n") touch "${marker}";; broken) exit 1;; *) exit 2;; esac
`);
  const requests = [];
  const coolify = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.statusCode = status;
    res.end('{"message":"from Coolify"}');
  });
  await new Promise((r) => coolify.listen(0, "127.0.0.1", r));
  t.after(() => coolify.close());
  const envFile = join(dir, "unlock.env");
  await writeFile(envFile, `COOLIFY_URL='http://127.0.0.1:${coolify.address().port}'\nCOOLIFY_APP_UUID='${APP}'\nCOOLIFY_TOKEN='${TOKEN}'\n`);
  const env = { ...process.env, MOUNT: mount, ENV_FILE: envFile, STATE_DIR: dir, UNLOCK_SH: unlock };
  const ask = (input) =>
    new Promise((resolve) => {
      const child = spawn("sh", [script], { env });
      let out = "";
      let log = "";
      child.stdout.on("data", (c) => { out += c; });
      child.stderr.on("data", (c) => { log += c; });
      child.on("close", (code) => resolve({ code, out, log }));
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    });
  return { dir, ask, requests, coolify, unlock, tries: join(dir, "tries"), got: () => readFile(join(dir, "got"), "utf8"), wasAsked: () => existsSync(join(dir, "got")) };
}

const restart = { method: "POST", url: `/api/v1/applications/${APP}/restart`, authorization: `Bearer ${TOKEN}` };

test("status says whether the encrypted volume is there", async (t) => {
  const locked = await server(t);
  assert.equal((await locked.ask("status\n")).out, "locked\n");
  const open = await server(t, { open: true });
  assert.equal((await open.ask("status\n")).out, "open\n");
  for (const s of [locked, open]) assert.deepEqual(s.requests, []);
});

test("the right passphrase, byte for byte, unlocks and restarts only this app in Coolify", async (t) => {
  const s = await server(t);
  const { out, code } = await s.ask("unlock\nright  one \\n\n");
  assert.equal(await s.got(), "right  one \\n");
  assert.deepEqual([out, code], ["starting\n", 0]);
  assert.deepEqual(s.requests, [restart]);
});

test("the fifth wrong passphrase within an hour is the last one tried", async (t) => {
  const s = await server(t);
  const answers = [];
  for (let i = 0; i < 5; i++) answers.push((await s.ask("unlock\nnope\n")).out);
  assert.deepEqual(answers, ["wrong 4\n", "wrong 3\n", "wrong 2\n", "wrong 1\n", "wrong 0\n"]);
  await writeFile(join(s.dir, "got"), "");
  assert.match((await s.ask("unlock\nright  one \\n\n")).out, /^limited (59|60)\n$/);
  assert.equal(await s.got(), "");
  assert.deepEqual(s.requests, []);
});

test("a wrong passphrase stops counting after an hour, and an unlock forgets them all", async (t) => {
  const s = await server(t);
  const now = Math.floor(Date.now() / 1000);
  await writeFile(s.tries, [now - 3700, now - 3605, now - 3000, now - 20, now - 10].join("\n") + "\n");
  assert.equal((await s.ask("unlock\nnope\n")).out, "wrong 1\n");
  await writeFile(s.tries, [now - 3000, now - 40, now - 30, now - 20, now - 10].join("\n") + "\n");
  assert.equal((await s.ask("unlock\nnope\n")).out, "limited 10\n");
  // Under a minute is still a minute to wait, not none.
  await writeFile(s.tries, [now - 3570, now - 40, now - 30, now - 20, now - 10].join("\n") + "\n");
  assert.equal((await s.ask("unlock\nnope\n")).out, "limited 1\n");
  await writeFile(s.tries, [now - 40, now - 30, now - 20, now - 10].join("\n") + "\n");
  assert.equal((await s.ask("unlock\nright  one \\n\n")).out, "starting\n");
  assert.equal(existsSync(s.tries), false);
});

test("a try waits for the one before it, so both are counted", async (t) => {
  const s = await server(t);
  const other = spawn("flock", [join(s.dir, "lock"), "sh", "-c", "echo held; read done"], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => other.stdin.end());
  await once(other.stdout, "data");
  const answer = s.ask("unlock\nnope\n");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(s.wasAsked(), false);
  // The other try is counted meanwhile.
  await writeFile(s.tries, `${Math.floor(Date.now() / 1000)}\n`);
  other.stdin.end("\n");
  assert.equal((await answer).out, "wrong 3\n");
});

test("a failure that isn't the passphrase says so, isn't counted, and starts nothing", async (t) => {
  const s = await server(t);
  assert.equal((await s.ask("unlock\nbroken\n")).out, "failed\n");
  assert.equal((await s.ask("unlock\nnope\n")).out, "wrong 4\n");
  assert.deepEqual(s.requests, []);
});

test("an unlock.sh that claims success without the volume there has failed", async (t) => {
  const s = await server(t);
  await writeFile(s.unlock, "#!/bin/sh\nexit 0\n");
  assert.equal((await s.ask("unlock\nanything\n")).out, "failed\n");
  assert.deepEqual(s.requests, []);
});

test("an open volume asks for no passphrase, and can start the app again", async (t) => {
  const s = await server(t, { open: true });
  assert.equal((await s.ask("unlock\nnope\n")).out, "open\n");
  assert.equal(s.wasAsked(), false);
  assert.deepEqual(s.requests, []);
  assert.equal((await s.ask("start\n")).out, "starting\n");
  assert.deepEqual(s.requests, [restart]);
});

test("a locked volume starts nothing", async (t) => {
  const s = await server(t);
  assert.equal((await s.ask("start\n")).out, "locked\n");
  assert.deepEqual(s.requests, []);
});

test("Coolify's refusal is passed on, and so is Coolify being gone", async (t) => {
  const refused = await server(t, { open: true, status: 401 });
  assert.equal((await refused.ask("start\n")).out, "refused 401\n");
  const moved = await server(t, { open: true, status: 302 });
  assert.equal((await moved.ask("start\n")).out, "refused 302\n");
  const gone = await server(t, { open: true });
  await new Promise((r) => gone.coolify.close(r));
  assert.equal((await gone.ask("start\n")).out, "refused 000\n");
});

test("neither the passphrase nor the token is ever printed or logged", async (t) => {
  const s = await server(t, { status: 500 });
  const runs = [await s.ask("unlock\nwr0ng-secret\n"), await s.ask("unlock\nright  one \\n\n"), await s.ask("start\n")];
  assert.deepEqual(runs.map((r) => r.out), ["wrong 4\n", "refused 500\n", "refused 500\n"]);
  const text = runs.map((r) => r.out + r.log).join("");
  for (const secret of ["wr0ng-secret", "right  one", "made-up-token"]) assert.ok(!text.includes(secret), secret);
});

test("anything but the three commands is an error with no answer", async (t) => {
  const s = await server(t);
  for (const input of ["", "\n", "status", "lock\n", "unlock now\nright  one \\n\n", "status; id\n"]) {
    const { out, code } = await s.ask(input);
    assert.equal(out, "", JSON.stringify(input));
    assert.notEqual(code, 0);
  }
  assert.equal(s.wasAsked(), false);
  assert.equal((await s.ask("status\n")).out, "locked\n");
});

test("a count that can't be saved is an error, never a free try", async (t) => {
  const s = await server(t);
  assert.equal((await s.ask("unlock\nnope\n")).out, "wrong 4\n");
  await rm(s.tries);
  await rm(join(s.dir, "got"));
  await mkdir(s.tries);
  await chmod(s.tries, 0o700);
  const { out, code } = await s.ask("unlock\nnope\n");
  assert.equal(out, "");
  assert.notEqual(code, 0);
  assert.equal(s.wasAsked(), false);
});
