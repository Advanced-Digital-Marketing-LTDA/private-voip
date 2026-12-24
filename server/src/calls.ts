// Incoming calls. The caller waits in a conference of their own, hearing ringing, while every
// phone (by push) and every open browser (called by Twilio) rings; the first to answer gets
// the caller. Kept in memory only: nothing about a call is stored, and its number is never logged.
import { randomBytes } from "node:crypto";
import type pg from "pg";

/** How long an answering phone or browser has to reach the conference. */
export const JOIN_MS = 10_000;
/** How long a finished call is remembered, so a late retry from Twilio or a late phone finds it over. */
export const KEEP_MS = 10 * 60 * 1000;

export const MIN_RING_SECONDS = 15;
export const MAX_RING_SECONDS = 60;

/** What the calls need from outside. */
export interface CallDeps {
  /** Pushes to the devices. Never throws: failures are logged there. */
  notify(kind: "call" | "call-over", call: string): Promise<void>;
  /** Calls the open browsers; answers with the SID of that call. */
  ringBrowsers(id: string, from: string, seconds: number): Promise<string>;
  /** Hangs up one leg; one that is already over is no error. */
  end(sid: string): Promise<void>;
}

/** What a device may know of a call. */
export interface CallView {
  readonly from: string;
  readonly ringing: boolean;
  readonly msLeft: number;
}

interface Call {
  readonly id: string;
  readonly callerSid: string;
  readonly from: string;
  readonly ringsUntil: number;
  /** The SID of the call to the browsers; null if Twilio didn't make it. */
  readonly browsers: Promise<string | null>;
  state: "ringing" | "joining" | "answered" | "over";
  /** The leg that answered. */
  leg: string | null;
  timer: NodeJS.Timeout;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class CallBook {
  readonly #deps: CallDeps;
  readonly #byId = new Map<string, Call>();
  readonly #bySid = new Map<string, Call>();

  constructor(deps: CallDeps) {
    this.#deps = deps;
  }

  /** Starts ringing for a caller; answers with the call's id, or null if that call is already over. */
  incoming(callerSid: string, from: string, seconds: number): string | null {
    const known = this.#bySid.get(callerSid);
    if (known !== undefined) return known.state === "over" ? null : known.id;
    const id = randomBytes(16).toString("base64url");
    const call: Call = {
      id,
      callerSid,
      from,
      ringsUntil: Date.now() + seconds * 1000,
      browsers: this.#ringBrowsers(id, from, seconds),
      state: "ringing",
      leg: null,
      timer: setTimeout(() => this.#hangUp(call, "missed"), seconds * 1000).unref(),
    };
    this.#byId.set(id, call);
    this.#bySid.set(callerSid, call);
    void this.#deps.notify("call", id);
    return id;
  }

  /** A phone or browser answers. Only the first gets the caller; Twilio's retry for the same leg gets the same answer. */
  join(id: string, sid: string): boolean {
    const call = this.#byId.get(id);
    if (call?.state === "joining" && call.leg === sid) return true;
    if (call?.state !== "ringing") {
      console.log(JSON.stringify({ event: "call_join_refused", id, state: call?.state ?? "unknown" }));
      return false;
    }
    call.state = "joining";
    call.leg = sid;
    clearTimeout(call.timer);
    call.timer = setTimeout(() => this.#hangUp(call, "no word that the answer connected"), JOIN_MS).unref();
    this.#stopRinging(call);
    return true;
  }

  /**
   * Ends a call that still rings; false if there's none. Once a device answers, its own leg says how that
   * went: another device that answered too late, and gives up, must not take the caller from it.
   */
  decline(id: string): boolean {
    const call = this.#byId.get(id);
    if (call?.state !== "ringing") return false;
    this.#hangUp(call, "declined");
    return true;
  }

  /** What Twilio says happened in a call's conference; `sid` is the leg it happened to, if it was one. */
  conference(id: string, event: string, sid: string | null): void {
    const call = this.#byId.get(id);
    if (call === undefined || call.state === "over") return;
    if (event === "conference-end") this.#callerGone(call);
    if (sid === null) return;
    if (event === "participant-join") this.#joined(call, sid);
    if (event === "participant-leave") this.#left(call, sid);
  }

  #joined(call: Call, sid: string): void {
    if (sid !== call.leg) return;
    call.state = "answered";
    clearTimeout(call.timer);
    console.log(JSON.stringify({ event: "call_answered", id: call.id }));
  }

  #left(call: Call, sid: string): void {
    if (sid === call.callerSid) this.#callerGone(call);
    else if (sid !== call.leg) return;
    else if (call.state === "answered") this.#over(call, "ended");
    else this.#hangUp(call, "didn't connect");
  }

  /** Twilio says the caller's own call is over. */
  callerLeft(callerSid: string): void {
    const call = this.#bySid.get(callerSid);
    if (call !== undefined && call.state !== "over") this.#callerGone(call);
  }

  /** Twilio says a caller still waits. If the call is over, or from before a restart, the hang-up didn't reach them. */
  waiting(callerSid: string): void {
    const call = this.#bySid.get(callerSid);
    if (call !== undefined && call.state !== "over") return;
    console.error(JSON.stringify({ event: "caller_left_waiting", sid: callerSid }));
    void this.#end(callerSid);
  }

  view(id: string): CallView | null {
    const call = this.#byId.get(id);
    if (call === undefined) return null;
    const ringing = call.state === "ringing";
    return { from: call.from, ringing, msLeft: ringing ? call.ringsUntil - Date.now() : 0 };
  }

  async #ringBrowsers(id: string, from: string, seconds: number): Promise<string | null> {
    try {
      return await this.#deps.ringBrowsers(id, from, seconds);
    } catch (err) {
      console.error(JSON.stringify({ event: "browser_ring_failed", id, message: message(err) }));
      return null;
    }
  }

  /** The conference ends by itself with the caller, but a leg that got there after them would wait in it alone. */
  #callerGone(call: Call): void {
    const { state, leg } = call;
    if (leg !== null) void this.#end(leg);
    if (state === "ringing") this.#stopRinging(call);
    this.#over(call, state === "answered" ? "ended" : "caller hung up");
  }

  /** Ends a call nobody has talked on, for everyone in it. */
  #hangUp(call: Call, reason: string): void {
    if (call.state === "ringing") this.#stopRinging(call);
    void this.#end(call.callerSid);
    if (call.leg !== null) void this.#end(call.leg);
    this.#over(call, reason);
  }

  #over(call: Call, reason: string): void {
    clearTimeout(call.timer);
    call.state = "over";
    console.log(JSON.stringify({ event: "call_over", id: call.id, reason }));
    setTimeout(() => {
      this.#byId.delete(call.id);
      this.#bySid.delete(call.callerSid);
    }, KEEP_MS).unref();
  }

  #stopRinging(call: Call): void {
    void this.#deps.notify("call-over", call.id);
    void call.browsers.then((sid) => (sid === null || sid === call.leg ? undefined : this.#end(sid)));
  }

  async #end(sid: string): Promise<void> {
    try {
      await this.#deps.end(sid);
    } catch (err) {
      console.error(JSON.stringify({ event: "hang_up_failed", sid, message: message(err) }));
    }
  }
}

/** How long a call rings, in seconds, on every device. */
export async function ringSeconds(db: pg.Pool): Promise<number> {
  const row = (await db.query<{ ring_seconds: number }>("select ring_seconds from app.call_settings")).rows[0];
  if (row === undefined) throw new Error("app.call_settings has no row");
  return row.ring_seconds;
}

export const isRingSeconds = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= MIN_RING_SECONDS && (value as number) <= MAX_RING_SECONDS;

export async function saveRingSeconds(db: pg.Pool, seconds: number): Promise<void> {
  await db.query("update app.call_settings set ring_seconds = $1", [seconds]);
}

const SAMPLE_RATE = 8000;
const TONE_SECONDS = 2;
const CYCLE_SECONDS = 6;

/** What a caller hears while it rings: one cycle of North American ringback, as 8 kHz mono 16-bit WAV. */
export function ringbackWav(): Buffer {
  const bytes = SAMPLE_RATE * CYCLE_SECONDS * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(bytes, 40);
  for (let i = 0; i < SAMPLE_RATE * TONE_SECONDS; i++) {
    const t = (2 * Math.PI * i) / SAMPLE_RATE;
    wav.writeInt16LE(Math.round(8191 * (Math.sin(440 * t) + Math.sin(480 * t))), 44 + i * 2);
  }
  return wav;
}
