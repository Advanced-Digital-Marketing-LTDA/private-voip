import type { Device } from "./device.js";

export type CallState = "ringing" | "joining" | "answered" | "missed" | "caller_hung_up" | "declined" | "push_failed" | "join_failed" | "ended";

export type PushPayload =
  | { readonly t: "ring"; readonly id: string; readonly from: string; readonly ttlMs: number }
  | { readonly t: "cancel"; readonly id: string };

export const APP_EVENTS = [
  "push_received",
  "fgs_started",
  "telecom_added",
  "ringing",
  "answer_tapped",
  "token_received",
  "connected",
  "declined",
  "timeout",
  "cancelled",
  "error",
] as const;
export type AppEvent = (typeof APP_EVENTS)[number];

export interface CallDeps {
  now(): number;
  setTimer(ms: number, fn: () => void): () => void;
  newId(): string;
  sendPush(device: Device, payload: PushPayload): Promise<void>;
  endCall(callSid: string): Promise<void>;
  log(entry: Record<string, unknown>): void;
}

export interface CallView {
  readonly id: string;
  readonly from: string;
  readonly state: CallState;
  readonly ringTimeoutMs: number;
  readonly ringMs: number | null;
}

interface CallRecord {
  readonly id: string;
  readonly callSid: string;
  readonly from: string;
  readonly t0: number;
  readonly device: Device;
  readonly ringTimeoutMs: number;
  state: CallState;
  ringMs: number | null;
  /** The app's Voice SDK leg, once it asked to join. */
  appCallSid: string | null;
  cancelTimer: () => void;
}

/** How long an ended call is kept, so Twilio's retries of its webhook still find it. */
export const ENDED_CALL_RETENTION_MS = 10 * 60 * 1000;

/** How long the app leg has, after asking to join, to show up in the conference. */
export const JOIN_TIMEOUT_MS = 10_000;

export type IncomingResult = { readonly kind: "conference"; readonly id: string } | { readonly kind: "hangup" };

/**
 * One record per inbound call. The first app leg to ask wins and the call counts
 * as answered once Twilio reports that leg in the conference; a timeout, a decline,
 * the caller hanging up, a failed wake-up or an app leg that never arrives ends it.
 */
export class CallBook {
  readonly #deps: CallDeps;
  readonly #byId = new Map<string, CallRecord>();
  readonly #bySid = new Map<string, CallRecord>();

  constructor(deps: CallDeps) {
    this.#deps = deps;
  }

  incoming(callSid: string, from: string, device: Device | null): IncomingResult {
    const known = this.#bySid.get(callSid);
    if (known !== undefined) {
      return known.state === "ringing" || known.state === "joining" || known.state === "answered"
        ? { kind: "conference", id: known.id }
        : { kind: "hangup" };
    }
    if (device === null) {
      this.#deps.log({ event: "no_device", callSid });
      return { kind: "hangup" };
    }
    const id = this.#deps.newId();
    const ringTimeoutMs = device.ringTimeoutSeconds * 1000;
    const record: CallRecord = {
      id,
      callSid,
      from,
      t0: this.#deps.now(),
      device,
      ringTimeoutMs,
      state: "ringing",
      ringMs: null,
      appCallSid: null,
      cancelTimer: () => {},
    };
    this.#byId.set(id, record);
    this.#bySid.set(callSid, record);
    record.cancelTimer = this.#deps.setTimer(ringTimeoutMs, () => this.#timeout(record));
    this.#deps.log({ event: "call_arrived", id, callSid, ringTimeoutMs });
    this.#deps
      .sendPush(device, { t: "ring", id, from, ttlMs: ringTimeoutMs })
      .then(() => this.#deps.log({ event: "push_sent", id, ms: this.#elapsed(record) }))
      .catch((error: unknown) => {
        this.#deps.log({ event: "push_failed", id, ms: this.#elapsed(record), error: String(error) });
        if (record.state === "ringing") {
          this.#finish(record, "push_failed");
          this.#end(record);
        }
      });
    return { kind: "conference", id };
  }

  /**
   * The app's Voice SDK leg asks to join. Only a ringing call can be taken, once; a retry
   * of the same leg's request is let in again. The call counts as answered only when
   * Twilio reports the leg in the conference ([conferenceEvent]).
   */
  join(id: string, appCallSid: string): boolean {
    const record = this.#byId.get(id);
    if (record !== undefined && record.state === "joining" && record.appCallSid === appCallSid) {
      return true;
    }
    if (record === undefined || record.state !== "ringing") {
      this.#deps.log({ event: "join_refused", id, state: record?.state ?? "unknown" });
      return false;
    }
    record.cancelTimer();
    record.state = "joining";
    record.appCallSid = appCallSid;
    record.cancelTimer = this.#deps.setTimer(JOIN_TIMEOUT_MS, () => this.#joinFailed(record, "timeout"));
    this.#deps.log({ event: "call_joining", id, ms: this.#elapsed(record) });
    return true;
  }

  /** Conference status callback: the app leg joining answers the call; leaving before that fails it. */
  conferenceEvent(id: string, event: string, callSid: string | undefined): void {
    const record = this.#byId.get(id);
    if (record === undefined || record.state !== "joining" || callSid !== record.appCallSid) {
      return;
    }
    if (event === "participant-join") {
      this.#finish(record, "answered");
    } else if (event === "participant-leave") {
      this.#joinFailed(record, "app leg left");
    }
  }

  /** The app gives up before its leg is in the conference. */
  decline(id: string): boolean {
    const record = this.#byId.get(id);
    if (record === undefined || (record.state !== "ringing" && record.state !== "joining")) {
      return false;
    }
    const appCallSid = record.appCallSid;
    this.#finish(record, "declined");
    this.#end(record);
    this.#endApp(record, appCallSid);
    return true;
  }

  /** Status callback for the caller's leg. */
  callerStatus(callSid: string, callStatus: string): void {
    const record = this.#bySid.get(callSid);
    if (record === undefined || !["completed", "busy", "no-answer", "canceled", "failed"].includes(callStatus)) {
      return;
    }
    if (record.state === "ringing") {
      this.#finish(record, "caller_hung_up");
      this.#cancelPush(record);
    } else if (record.state === "joining") {
      this.#finish(record, "caller_hung_up");
      this.#endApp(record, record.appCallSid);
    } else if (record.state === "answered") {
      this.#finish(record, "ended");
    }
  }

  /** [ageMs] is how long the phone held the event before sending it, so queued telemetry doesn't count as ring time. */
  appEvent(id: string, event: AppEvent, detail: string | undefined, ageMs = 0): number | null {
    const record = this.#byId.get(id);
    if (record === undefined) {
      return null;
    }
    const ms = this.#elapsed(record) - ageMs;
    if (event === "ringing" && record.ringMs === null) {
      record.ringMs = ms;
    }
    this.#deps.log({ event: `app_${event}`, id, ms, ...(detail === undefined ? {} : { detail }) });
    return ms;
  }

  view(id: string): CallView | null {
    const record = this.#byId.get(id);
    if (record === undefined) {
      return null;
    }
    return { id: record.id, from: record.from, state: record.state, ringTimeoutMs: record.ringTimeoutMs, ringMs: record.ringMs };
  }

  #timeout(record: CallRecord): void {
    if (record.state !== "ringing") {
      return;
    }
    this.#finish(record, "missed");
    this.#cancelPush(record);
    this.#end(record);
  }

  #joinFailed(record: CallRecord, reason: string): void {
    if (record.state !== "joining") {
      return;
    }
    this.#deps.log({ event: "join_failed", id: record.id, reason });
    this.#finish(record, "join_failed");
    this.#end(record);
    this.#endApp(record, record.appCallSid);
  }

  #finish(record: CallRecord, state: CallState): void {
    record.cancelTimer();
    record.state = state;
    this.#deps.log({ event: `call_${state}`, id: record.id, ms: this.#elapsed(record), ringMs: record.ringMs });
    if (state !== "answered") {
      this.#deps.setTimer(ENDED_CALL_RETENTION_MS, () => {
        this.#byId.delete(record.id);
        this.#bySid.delete(record.callSid);
      });
    }
  }

  #cancelPush(record: CallRecord): void {
    this.#deps.sendPush(record.device, { t: "cancel", id: record.id }).catch((error: unknown) => {
      this.#deps.log({ event: "cancel_push_failed", id: record.id, error: String(error) });
    });
  }

  #end(record: CallRecord): void {
    this.#deps.endCall(record.callSid).catch((error: unknown) => {
      this.#deps.log({ event: "end_call_failed", id: record.id, error: String(error) });
    });
  }

  #endApp(record: CallRecord, appCallSid: string | null): void {
    if (appCallSid === null) {
      return;
    }
    this.#deps.endCall(appCallSid).catch((error: unknown) => {
      this.#deps.log({ event: "end_app_leg_failed", id: record.id, error: String(error) });
    });
  }

  #elapsed(record: CallRecord): number {
    return this.#deps.now() - record.t0;
  }
}
