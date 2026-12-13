import assert from "node:assert/strict";
import { test } from "node:test";
import { DeviceError, parseDevice } from "../src/device.js";
import { deviceKeys } from "./helpers.js";

const ntfy = "https://ntfy.test";

test("a real P-256 key is accepted and a 65-byte value off the curve is refused", () => {
  const keys = deviceKeys();
  const base = { endpoint: "https://ntfy.test/upAbc", auth: keys.auth, ringTimeoutSeconds: 15 };
  assert.equal(parseDevice({ ...base, p256dh: keys.p256dh }, ntfy).p256dh, keys.p256dh);
  const offCurve = Buffer.alloc(65, 1);
  offCurve[0] = 0x04;
  assert.throws(() => parseDevice({ ...base, p256dh: offCurve.toString("base64url") }, ntfy), DeviceError);
});
