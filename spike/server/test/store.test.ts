import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DeviceStore } from "../src/store.js";
import { device } from "./helpers.js";

test("overlapping saves all succeed and the last one wins on disk and in memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "store-"));
  const store = new DeviceStore(dir, "https://ntfy.test");
  const saved = Array.from({ length: 8 }, (_, i) => device({ ringTimeoutSeconds: 10 + i }));
  await Promise.all(saved.map((d) => store.save(d)));
  assert.equal(store.get()?.ringTimeoutSeconds, 17);
  const reloaded = new DeviceStore(dir, "https://ntfy.test");
  await reloaded.load();
  assert.deepEqual(reloaded.get(), saved[7]);
  assert.deepEqual(await readdir(dir), ["device.json"]);
});
