import assert from "node:assert/strict";
import { test } from "node:test";
import { CallBook, type CallDeps, ENDED_CALL_RETENTION_MS, JOIN_TIMEOUT_MS, type PushPayload } from "../src/calls.js";
import type { Device } from "../src/device.js";
import { device } from "./helpers.js";

interface Harness {
  book: CallBook;
  advance(ms: number): void;
  pushes: PushPayload[];
  ended: string[];
  logs: Record<string, unknown>[];
  flush(): Promise<void>;
}

function harness(options: { pushFails?: boolean } = {}): Harness {
  let now = 1_000_000;
  let timers: { at: number; fn: () => void; active: boolean }[] = [];
  const pushes: PushPayload[] = [];
  const ended: string[] = [];
  const logs: Record<string, unknown>[] = [];
  let seq = 0;
  const deps: CallDeps = {
    now: () => now,
    setTimer: (ms, fn) => {
      const timer = { at: now + ms, fn, active: true };
      timers.push(timer);
      return () => {
        timer.active = false;
      };
    },
    newId: () => `call-${++seq}`,
    sendPush: async (_device: Device, payload) => {
      pushes.push(payload);
      if (options.pushFails === true && payload.t === "ring") {
        throw new Error("ntfy down");
      }
    },
    endCall: async (sid) => {
      ended.push(sid);
    },
    log: (entry) => logs.push(entry),
  };
  return {
    book: new CallBook(deps),
    advance(ms) {
      now += ms;
      const due = timers.filter((t) => t.active && t.at <= now);
      timers = timers.filter((t) => !due.includes(t));
      for (const t of due) {
        t.active = false;
        t.fn();
      }
    },
    pushes,
    ended,
    logs,
    flush: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

test("no registered device hangs up without a push", () => {
  const h = harness();
  assert.deepEqual(h.book.incoming("CA1", "+15550001111", null), { kind: "hangup" });
  assert.equal(h.pushes.length, 0);
});

test("incoming call sends one ring push carrying the ring timeout from the app setting", async () => {
  const h = harness();
  const result = h.book.incoming("CA1", "+15550001111", device({ ringTimeoutSeconds: 20 }));
  assert.deepEqual(result, { kind: "conference", id: "call-1" });
  await h.flush();
  assert.deepEqual(h.pushes, [{ t: "ring", id: "call-1", from: "+15550001111", ttlMs: 20_000 }]);
});

test("unanswered call ends at the timeout with a cancel push, not before", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device({ ringTimeoutSeconds: 15 }));
  h.advance(14_999);
  assert.deepEqual(h.ended, []);
  h.advance(1);
  await h.flush();
  assert.deepEqual(h.ended, ["CA1"]);
  assert.deepEqual(h.pushes.at(-1), { t: "cancel", id: "call-1" });
  assert.equal(h.book.view("call-1")?.state, "missed");
});

test("answering before the timeout stops the timer and the call is not ended", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.advance(5_000);
  assert.equal(h.book.join("call-1", "CAapp"), true);
  h.book.conferenceEvent("call-1", "participant-join", "CAapp");
  h.advance(60_000);
  await h.flush();
  assert.deepEqual(h.ended, []);
  assert.equal(h.book.view("call-1")?.state, "answered");
});

test("first join wins; a second join and a join after the timeout are refused", () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  assert.equal(h.book.join("call-1", "CAapp"), true);
  assert.equal(h.book.join("call-1", "CAother"), false);
  assert.equal(h.book.join("call-1", "CAapp"), true, "a retry of the same leg's request is let in");
  h.book.incoming("CA2", "+15550001111", device());
  h.advance(15_000);
  assert.equal(h.book.join("call-2", "CAapp2"), false);
  assert.equal(h.book.join("nope", "CAapp3"), false);
});

test("caller hanging up while ringing cancels the ring and stops the timer", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.callerStatus("CA1", "completed");
  h.advance(60_000);
  await h.flush();
  assert.equal(h.book.view("call-1")?.state, "caller_hung_up");
  assert.deepEqual(h.ended, []);
  assert.deepEqual(h.pushes.at(-1), { t: "cancel", id: "call-1" });
});

test("non-final caller statuses change nothing", () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.callerStatus("CA1", "in-progress");
  h.book.callerStatus("CA1", "ringing");
  assert.equal(h.book.view("call-1")?.state, "ringing");
});

test("decline ends the call once", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  assert.equal(h.book.decline("call-1"), true);
  assert.equal(h.book.decline("call-1"), false);
  assert.equal(h.book.join("call-1", "CAapp"), false);
  await h.flush();
  assert.deepEqual(h.ended, ["CA1"]);
});

test("a failed wake-up push ends the call right away", async () => {
  const h = harness({ pushFails: true });
  h.book.incoming("CA1", "+15550001111", device());
  await h.flush();
  assert.equal(h.book.view("call-1")?.state, "push_failed");
  assert.deepEqual(h.ended, ["CA1"]);
});

test("a retried webhook for the same CallSid reuses the call and sends no second push", async () => {
  const h = harness();
  const first = h.book.incoming("CA1", "+15550001111", device());
  const second = h.book.incoming("CA1", "+15550001111", device());
  await h.flush();
  assert.deepEqual(first, second);
  assert.equal(h.pushes.length, 1);
});

test("ring latency is the first 'ringing' event measured from call arrival", () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.advance(1_200);
  assert.equal(h.book.appEvent("call-1", "push_received", undefined), 1_200);
  h.advance(2_300);
  assert.equal(h.book.appEvent("call-1", "ringing", undefined), 3_500);
  h.advance(500);
  h.book.appEvent("call-1", "ringing", undefined);
  assert.equal(h.book.view("call-1")?.ringMs, 3_500);
  assert.equal(h.book.appEvent("unknown", "ringing", undefined), null);
});

test("an event's age on the phone is taken off its time, so queued telemetry doesn't count as ring time", () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.advance(9_000);
  assert.equal(h.book.appEvent("call-1", "ringing", undefined, 6_500), 2_500);
  assert.equal(h.book.view("call-1")?.ringMs, 2_500);
});

test("timing log never contains the caller number", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.appEvent("call-1", "ringing", undefined);
  h.advance(15_000);
  await h.flush();
  assert.ok(h.logs.length > 0);
  assert.ok(!JSON.stringify(h.logs).includes("+15550001111"));
});

test("an ended call is kept for webhook retries, then forgotten with its caller number", () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  assert.equal(h.book.join("call-1", "CAapp"), true);
  h.book.conferenceEvent("call-1", "participant-join", "CAapp");
  h.book.callerStatus("CA1", "completed");
  h.advance(ENDED_CALL_RETENTION_MS - 1);
  assert.deepEqual(h.book.incoming("CA1", "+15550001111", device()), { kind: "hangup" });
  assert.equal(h.book.view("call-1")?.state, "ended");
  h.advance(1);
  assert.equal(h.book.view("call-1"), null);
});

test("an answered call is not forgotten while it is still in progress", () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.join("call-1", "CAapp");
  h.book.conferenceEvent("call-1", "participant-join", "CAapp");
  h.advance(ENDED_CALL_RETENTION_MS * 3);
  assert.equal(h.book.view("call-1")?.state, "answered");
});

test("a call counts as answered only when Twilio reports the app leg in the conference", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device({ ringTimeoutSeconds: 15 }));
  h.advance(5_000);
  h.book.join("call-1", "CAapp");
  assert.equal(h.book.view("call-1")?.state, "joining");
  h.book.conferenceEvent("call-1", "participant-join", "CA1");
  assert.equal(h.book.view("call-1")?.state, "joining", "the caller's own join changes nothing");
  h.advance(JOIN_TIMEOUT_MS - 1);
  h.book.conferenceEvent("call-1", "participant-join", "CAapp");
  assert.equal(h.book.view("call-1")?.state, "answered");
  h.advance(60_000);
  await h.flush();
  assert.deepEqual(h.ended, []);
});

test("an app leg that never reaches the conference ends both legs at the join timeout", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.join("call-1", "CAapp");
  h.advance(JOIN_TIMEOUT_MS - 1);
  await h.flush();
  assert.deepEqual(h.ended, []);
  h.advance(1);
  await h.flush();
  assert.equal(h.book.view("call-1")?.state, "join_failed");
  assert.deepEqual(h.ended, ["CA1", "CAapp"]);
  h.book.conferenceEvent("call-1", "participant-join", "CAapp");
  assert.equal(h.book.view("call-1")?.state, "join_failed");
});

test("the app leg leaving before it joined ends both legs", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.join("call-1", "CAapp");
  h.book.conferenceEvent("call-1", "participant-leave", "CAapp");
  await h.flush();
  assert.equal(h.book.view("call-1")?.state, "join_failed");
  assert.deepEqual(h.ended, ["CA1", "CAapp"]);
});

test("a decline while joining ends both legs; after the join it is refused", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.join("call-1", "CAapp");
  assert.equal(h.book.decline("call-1"), true);
  await h.flush();
  assert.deepEqual(h.ended, ["CA1", "CAapp"]);
  h.book.incoming("CA2", "+15550001111", device());
  h.book.join("call-2", "CAapp2");
  h.book.conferenceEvent("call-2", "participant-join", "CAapp2");
  assert.equal(h.book.decline("call-2"), false);
});

test("the caller hanging up while the app joins ends the app leg", async () => {
  const h = harness();
  h.book.incoming("CA1", "+15550001111", device());
  h.book.join("call-1", "CAapp");
  h.book.callerStatus("CA1", "completed");
  h.advance(JOIN_TIMEOUT_MS);
  await h.flush();
  assert.equal(h.book.view("call-1")?.state, "caller_hung_up");
  assert.deepEqual(h.ended, ["CAapp"]);
});
