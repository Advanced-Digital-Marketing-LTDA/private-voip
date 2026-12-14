import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import pg from "pg";

// Runs against the same Postgres server as dbSafety.test.ts (see .github/workflows/infra.yml).
function env(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} must be set to run the database tests`);
  return value;
}

const adminUrl = env("TEST_ADMIN_URL");
const appUrl = env("TEST_APP_URL");
const mainPath = fileURLToPath(new URL("../src/main.js", import.meta.url));

async function freePort(): Promise<number> {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const address = s.address();
  assert.ok(address !== null && typeof address === "object");
  s.close();
  await once(s, "close");
  return address.port;
}

async function startApp(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [mainPath], {
    env: { ...process.env, PORT: String(port), DATABASE_URL: appUrl, APP_ORIGIN: "https://phone.example.com" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('"event":"listening"')) resolve();
    });
    child.once("exit", (code) => reject(new Error(`app exited with ${code} before listening`)));
  });
  return child;
}

let app: ChildProcess | undefined;
after(() => {
  app?.kill("SIGKILL");
});

test("the app keeps running and recovers when the database drops an idle connection", async () => {
  const port = await freePort();
  app = await startApp(port);
  const health = `http://127.0.0.1:${port}/healthz`;
  assert.equal((await fetch(health)).status, 200);

  // The health query's connection now sits idle in the pool; end it from the server side.
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const ended = await admin.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where usename = 'voip_app'",
    );
    assert.ok(ended.rows.length > 0);
  } finally {
    await admin.end();
  }
  await new Promise((r) => setTimeout(r, 500));

  assert.equal(app.exitCode, null, "the app exited after the dropped connection");
  assert.equal((await fetch(health)).status, 200);
});
