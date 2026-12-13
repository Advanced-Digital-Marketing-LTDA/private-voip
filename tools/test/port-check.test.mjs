import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { probe } from "../port-check.mjs";

function listen() {
  return new Promise((resolve) => {
    const server = createServer((s) => s.end());
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("a closed port counts as refused", async () => {
  const server = await listen();
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  assert.equal(await probe("127.0.0.1", port), "refused");
});

test("an open port counts as connected", async () => {
  const server = await listen();
  try {
    assert.equal(await probe("127.0.0.1", server.address().port), "connected");
  } finally {
    server.close();
  }
});


test("the command refuses a domain name instead of an IP address", async () => {
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(process.execPath, [new URL("../port-check.mjs", import.meta.url).pathname], {
    env: { ...process.env, SERVER_ADDRESS: "example.com" },
  });
  assert.equal(run.status, 2);
});
