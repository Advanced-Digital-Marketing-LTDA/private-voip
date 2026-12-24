import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import * as fc from "fast-check";
import { CallBook, JOIN_MS, KEEP_MS, ringbackWav } from "../src/calls.js";

const CALLER = `CA${"1".repeat(32)}`;
const BROWSER = `CA${"2".repeat(32)}`;
const PHONE = `CA${"3".repeat(32)}`;
const FROM = "+15551230000";
const RING_S = 20;

let logs: Record<string, unknown>[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  logs = [];
  const keep = (line: string) => void logs.push(JSON.parse(line) as Record<string, unknown>);
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Twilio and the push service, stood in for: what they were asked, in order. */
function outside(ring: () => Promise<string> = async () => BROWSER, end: () => Promise<void> = async () => {}) {
  const pushed: string[][] = [];
  const rung: unknown[] = [];
  const ended: string[] = [];
  const book = new CallBook({
    notify: async (kind, call) => void pushed.push([kind, call]),
    ringBrowsers: (id, from, seconds) => {
      rung.push({ id, from, seconds });
      return ring();
    },
    end: (sid) => {
      ended.push(sid);
      return end();
    },
  });
  return { book, pushed, rung, ended };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

async function ringing(...args: Parameters<typeof outside>) {
  const o = outside(...args);
  const id = o.book.incoming(CALLER, FROM, RING_S);
  assert.ok(id !== null);
  await settle();
  return { ...o, id };
}

const reasons = () => logs.filter((l) => l.event === "call_over").map((l) => l.reason);

test("a call rings the phones and the browsers, and says who is calling and how long it still rings", async () => {
  const { book, id, pushed, rung, ended } = await ringing();
  assert.match(id, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(pushed, [["call", id]]);
  assert.deepEqual(rung, [{ id, from: FROM, seconds: RING_S }]);
  assert.deepEqual(ended, []);
  assert.deepEqual(book.view(id), { from: FROM, ringing: true, msLeft: RING_S * 1000 });
  await vi.advanceTimersByTimeAsync(5000);
  assert.deepEqual(book.view(id), { from: FROM, ringing: true, msLeft: RING_S * 1000 - 5000 });
  assert.equal(book.view("unknown"), null);
});

test("Twilio's retry of the same call rings nothing twice, and is turned away once the call is over", async () => {
  const { book, id, pushed, rung } = await ringing();
  assert.equal(book.incoming(CALLER, FROM, RING_S), id);
  await settle();
  assert.deepEqual([pushed.length, rung.length], [1, 1]);
  book.decline(id);
  assert.equal(book.incoming(CALLER, FROM, RING_S), null);
});

test("the phone's answer stops the browsers and the other phones at once, and later legs are turned away", async () => {
  const { book, id, pushed, ended } = await ringing();
  assert.equal(book.join(id, PHONE), true);
  await settle();
  assert.deepEqual(pushed.at(-1), ["call-over", id]);
  assert.deepEqual(ended, [BROWSER]);
  assert.equal(book.join(id, PHONE), true, "Twilio's retry for the same leg");
  assert.equal(book.join(id, BROWSER), false);
  assert.equal(book.join("unknown", PHONE), false);
  assert.deepEqual(book.view(id), { from: FROM, ringing: false, msLeft: 0 });
  book.conference(id, "participant-join", PHONE);
  await vi.advanceTimersByTimeAsync(RING_S * 1000 + JOIN_MS);
  assert.deepEqual(ended, [BROWSER], "an answered call isn't cut off");
  assert.equal(book.join(id, PHONE), false);
});

test("a browser's answer stops the phones and keeps that browser's own leg", async () => {
  const { book, id, pushed, ended } = await ringing();
  assert.equal(book.join(id, BROWSER), true);
  await settle();
  assert.deepEqual(pushed.at(-1), ["call-over", id]);
  assert.deepEqual(ended, []);
});

test("an unanswered call ends when the ring time is up, not before", async () => {
  const { book, id, pushed, ended } = await ringing();
  await vi.advanceTimersByTimeAsync(RING_S * 1000 - 1);
  assert.deepEqual(ended, []);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(ended.toSorted(), [CALLER, BROWSER]);
  assert.deepEqual(pushed.at(-1), ["call-over", id]);
  assert.deepEqual(reasons(), ["missed"]);
  assert.equal(book.join(id, PHONE), false);
});

test("a decline ends the call only while it rings: once one device answers, no other can end it", async () => {
  const first = await ringing();
  assert.equal(first.book.decline(first.id), true);
  await settle();
  assert.deepEqual(first.ended.toSorted(), [CALLER, BROWSER]);
  assert.equal(first.book.decline(first.id), false);

  const second = await ringing();
  second.book.join(second.id, PHONE);
  assert.equal(second.book.decline(second.id), false);
  await settle();
  assert.deepEqual(second.ended, [BROWSER]);

  const third = await ringing();
  third.book.join(third.id, PHONE);
  third.book.conference(third.id, "participant-join", PHONE);
  assert.equal(third.book.decline(third.id), false);
  assert.equal(third.book.decline("unknown"), false);
  assert.deepEqual(reasons(), ["declined"]);
});

test("once a call is over, neither its timers nor late news about it do anything more", async () => {
  const { book, id, pushed, ended } = await ringing();
  book.join(id, PHONE);
  book.conference(id, "participant-leave", PHONE);
  await settle();
  const [ends, pushes] = [ended.length, pushed.length];
  book.conference(id, "participant-leave", PHONE);
  book.conference(id, "participant-join", PHONE);
  book.conference(id, "conference-end", null);
  book.callerLeft(CALLER);
  await vi.advanceTimersByTimeAsync(RING_S * 1000 + JOIN_MS);
  assert.deepEqual([ended.length, pushed.length], [ends, pushes]);
  assert.deepEqual(reasons(), ["didn't connect"]);
  assert.equal(book.view(id)?.ringing, false);
});

test("the caller hanging up stops every ring, and a leg still connecting", async () => {
  for (const event of ["participant-leave", "conference-end"]) {
    const o = await ringing();
    o.book.conference(o.id, event, event === "conference-end" ? null : CALLER);
    await settle();
    assert.deepEqual(o.ended, [BROWSER], event);
    assert.deepEqual(o.pushed.at(-1), ["call-over", o.id], event);
    assert.equal(o.book.join(o.id, PHONE), false);
  }
  const reported = await ringing();
  reported.book.callerLeft("CAunknown");
  assert.equal(reported.book.view(reported.id)?.ringing, true);
  reported.book.callerLeft(CALLER);
  reported.book.callerLeft(CALLER);
  await settle();
  assert.deepEqual(reported.ended, [BROWSER]);
  assert.equal(reported.pushed.length, 2);
  const connecting = await ringing();
  connecting.book.join(connecting.id, PHONE);
  await settle();
  connecting.book.conference(connecting.id, "participant-leave", CALLER);
  await settle();
  assert.deepEqual(connecting.ended, [BROWSER, PHONE]);
  assert.deepEqual(reasons(), Array(4).fill("caller hung up"));
});

test("a leg that doesn't reach the conference in time, or leaves before the call is answered, ends the call", async () => {
  const late = await ringing();
  late.book.join(late.id, PHONE);
  await vi.advanceTimersByTimeAsync(JOIN_MS - 1);
  assert.deepEqual(late.ended, [BROWSER]);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(late.ended, [BROWSER, CALLER, PHONE]);

  const left = await ringing();
  left.book.join(left.id, PHONE);
  left.book.conference(left.id, "participant-leave", PHONE);
  await settle();
  assert.deepEqual(left.ended.toSorted(), [CALLER, BROWSER, PHONE]);
  assert.deepEqual(reasons(), ["no word that the answer connected", "didn't connect"]);
});

test("an answered call is over when either side leaves, and a caller who leaves never leaves the phone in it alone", async () => {
  const endings: [(book: CallBook, id: string) => void, string[]][] = [
    [(book, id) => book.conference(id, "participant-leave", CALLER), [BROWSER, PHONE]],
    [(book, id) => book.conference(id, "participant-leave", PHONE), [BROWSER]],
    [(book, id) => book.conference(id, "conference-end", null), [BROWSER, PHONE]],
    [(book) => book.callerLeft(CALLER), [BROWSER, PHONE]],
  ];
  for (const [end, hungUp] of endings) {
    const { book, id, ended } = await ringing();
    book.join(id, PHONE);
    book.conference(id, "participant-join", PHONE);
    await settle();
    end(book, id);
    await settle();
    assert.deepEqual(ended, hungUp);
  }
  assert.deepEqual(reasons(), ["ended", "ended", "ended", "ended"]);
});

test("conference news about the caller joining, a stranger or an unknown call changes nothing", async () => {
  const { book, id } = await ringing();
  book.conference(id, "participant-join", CALLER);
  book.conference(id, "participant-leave", PHONE);
  book.conference(id, "conference-start", null);
  book.conference("unknown", "participant-leave", CALLER);
  assert.equal(book.view(id)?.ringing, true);
  book.join(id, PHONE);
  book.conference(id, "participant-join", CALLER);
  await vi.advanceTimersByTimeAsync(JOIN_MS);
  assert.deepEqual(reasons(), ["no word that the answer connected"]);
});

test("browsers whose ringing starts only after the call was answered are stopped too", async () => {
  let started: (sid: string) => void = () => {};
  const { book, id, ended } = await ringing(() => new Promise((resolve) => (started = resolve)));
  book.join(id, PHONE);
  await settle();
  assert.deepEqual(ended, []);
  started(BROWSER);
  await settle();
  assert.deepEqual(ended, [BROWSER]);
});

test("Twilio's refusals are logged without the caller's number, and the phone still rings", async () => {
  const { book, id, pushed, ended } = await ringing(
    async () => Promise.reject(new Error("no permission")),
    async () => Promise.reject(new Error("no answer")),
  );
  assert.deepEqual(pushed, [["call", id]]);
  assert.deepEqual(logs.filter((l) => l.event === "browser_ring_failed"), [{ event: "browser_ring_failed", id, message: "no permission" }]);
  book.decline(id);
  await settle();
  assert.deepEqual(ended, [CALLER]);
  assert.deepEqual(logs.filter((l) => l.event === "hang_up_failed"), [{ event: "hang_up_failed", sid: CALLER, message: "no answer" }]);
  assert.ok(!JSON.stringify(logs).includes(FROM.slice(1)));
});

test("a caller who still waits for a call that is over, or that this server doesn't know, is hung up on every time", async () => {
  const { book, id, ended } = await ringing();
  book.waiting(CALLER);
  assert.deepEqual(ended, []);
  book.join(id, PHONE);
  book.waiting(CALLER);
  await settle();
  assert.deepEqual(ended, [BROWSER]);
  const unanswered = await ringing(undefined, async () => Promise.reject(new Error("no answer")));
  unanswered.book.decline(unanswered.id);
  await settle();
  for (const n of [1, 2]) {
    unanswered.book.waiting(CALLER);
    await settle();
    assert.equal(unanswered.ended.filter((sid) => sid === CALLER).length, 1 + n);
  }
  const restarted = outside();
  restarted.book.waiting(CALLER);
  assert.deepEqual(restarted.ended, [CALLER]);
  assert.deepEqual(logs.at(-1), { event: "caller_left_waiting", sid: CALLER });
});

test("a finished call is forgotten after a while, so its caller's number isn't kept", async () => {
  const { book, id } = await ringing();
  book.decline(id);
  await vi.advanceTimersByTimeAsync(KEEP_MS - 1);
  assert.equal(book.view(id)?.from, FROM);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(book.view(id), null);
  assert.notEqual(book.incoming(CALLER, FROM, RING_S), null);
});

test("whatever happens in whatever order, one leg at most gets the caller, and nobody is left ringing", async () => {
  const step = fc.oneof(
    fc.record({ do: fc.constant("join" as const), sid: fc.constantFrom(PHONE, BROWSER) }),
    fc.record({ do: fc.constantFrom("decline" as const, "conference-end" as const, "caller left" as const) }),
    fc.record({ do: fc.constant("event" as const), event: fc.constantFrom("participant-join", "participant-leave"), sid: fc.constantFrom(CALLER, PHONE, BROWSER) }),
    fc.record({ do: fc.constant("wait" as const), ms: fc.integer({ min: 0, max: RING_S * 1000 }) }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
      const { book, id, ended, pushed } = await ringing();
      const admitted = new Set<string>();
      let callerLeft = false;
      let answered = false;
      for (const s of steps) {
        if (s.do === "join" && book.join(id, s.sid)) admitted.add(s.sid);
        if (s.do === "decline") book.decline(id);
        if (s.do === "conference-end") book.conference(id, s.do, null);
        if (s.do === "caller left") book.callerLeft(CALLER);
        if (s.do === "conference-end" || s.do === "caller left") callerLeft = true;
        if (s.do === "event") {
          if (s.sid === CALLER && s.event === "participant-leave") callerLeft = true;
          if (admitted.has(s.sid) && s.event === "participant-join") answered = true;
          book.conference(id, s.event, s.sid);
        }
        if (s.do === "wait") await vi.advanceTimersByTimeAsync(s.ms);
      }
      await vi.advanceTimersByTimeAsync(RING_S * 1000 + JOIN_MS);
      assert.ok(admitted.size <= 1);
      assert.equal(book.view(id)?.ringing ?? false, false);
      assert.deepEqual(pushed.map(([kind]) => kind), ["call", "call-over"], "the phones are told once");
      assert.ok(answered || callerLeft || ended.includes(CALLER), "the caller is left waiting");
      assert.ok(admitted.has(BROWSER) || ended.includes(BROWSER), "the browsers are left ringing");
    }),
  );
});

test("the ringing sound is two seconds of the 440 and 480 Hz ringback tone, then four of silence", () => {
  const wav = ringbackWav();
  assert.equal(wav.toString("ascii", 0, 4) + wav.toString("ascii", 8, 16), "RIFFWAVEfmt ");
  const [format, channels] = [wav.readUInt16LE(20), wav.readUInt16LE(22)];
  const rate = wav.readUInt32LE(24);
  assert.deepEqual([format, channels, rate, wav.readUInt32LE(28), wav.readUInt16LE(32), wav.readUInt16LE(34)], [1, 1, 8000, 16000, 2, 16]);
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  const samples = Array.from({ length: (wav.length - 44) / 2 }, (_, i) => wav.readInt16LE(44 + i * 2));
  assert.equal(samples.length, 6 * rate);
  /** How strong a frequency is in the first second. */
  const strength = (hz: number) => {
    let re = 0;
    let im = 0;
    for (let i = 0; i < rate; i++) {
      re += samples[i]! * Math.cos((2 * Math.PI * hz * i) / rate);
      im += samples[i]! * Math.sin((2 * Math.PI * hz * i) / rate);
    }
    return Math.hypot(re, im) / rate;
  };
  assert.ok(strength(440) > 3000 && strength(480) > 3000 && strength(460) < 10);
  assert.ok(samples.slice(2 * rate - 200, 2 * rate).some((s) => Math.abs(s) > 1000));
  assert.ok(samples.slice(2 * rate).every((s) => s === 0));
});
