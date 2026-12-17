// Files being sent as MMS. Twilio only takes outbound media as a URL it fetches itself,
// after it has accepted the text, so each file waits here, in memory only, behind a
// random link: https://APP_HOST/twilio/media?t=<token>. The link stops working once
// Twilio has finished with the text (cleanup sees a final status) or after LINK_TTL_MS,
// whichever comes first. Nothing here is ever written to disk, the database or the logs.
import { randomBytes } from "node:crypto";

export const LINK_TTL_MS = 15 * 60 * 1000;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;

interface Held {
  readonly contentType: string;
  readonly data: Buffer;
  readonly expiresAt: number;
  readonly timer: { clear(): void };
  messageSid: string | null;
}

export interface MediaHost {
  /** Holds the files; one token each, in the same order. */
  add(files: readonly { contentType: string; data: Buffer }[]): string[];
  /** Ties held files to the text Twilio accepted, so cleanup can drop them. */
  attach(tokens: readonly string[], messageSid: string): void;
  /** A held file, or undefined once it's dropped or expired. */
  get(token: string): { contentType: string; data: Buffer } | undefined;
  /** Drops these files now, such as when Twilio refused the text. */
  drop(tokens: readonly string[]): void;
  /** Drops every file of this text: Twilio is done with it. */
  release(messageSid: string): void;
}

/** Runs `drop` once `ms` have passed, without keeping the process alive for it. */
export type Schedule = (drop: () => void, ms: number) => { clear(): void };

const timeout: Schedule = (drop, ms) => {
  const t = setTimeout(drop, ms);
  t.unref();
  return { clear: () => clearTimeout(t) };
};

export function mediaHost(now: () => number = Date.now, schedule: Schedule = timeout): MediaHost {
  const held = new Map<string, Held>();
  // Not zeroed: a response to Twilio may still be writing the same buffer.
  const forget = (token: string): void => {
    held.get(token)?.timer.clear();
    held.delete(token);
  };
  const sweep = (): void => {
    for (const [token, file] of held) if (file.expiresAt <= now()) forget(token);
  };
  return {
    add(files) {
      sweep();
      return files.map(({ contentType, data }) => {
        const token = randomBytes(32).toString("base64url");
        // Each file goes at its expiry on its own, even if nothing else happens here again.
        const timer = schedule(() => forget(token), LINK_TTL_MS);
        held.set(token, { contentType, data, expiresAt: now() + LINK_TTL_MS, timer, messageSid: null });
        return token;
      });
    },
    attach(tokens, messageSid) {
      for (const token of tokens) {
        const file = held.get(token);
        if (file !== undefined) file.messageSid = messageSid;
      }
    },
    get(token) {
      sweep();
      const file = held.get(token);
      return file === undefined ? undefined : { contentType: file.contentType, data: file.data };
    },
    drop(tokens) {
      for (const token of tokens) forget(token);
    },
    release(messageSid) {
      for (const [token, file] of held) if (file.messageSid === messageSid) forget(token);
      sweep();
    },
  };
}
