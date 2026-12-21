import type { TwilioConfig, VoiceConfig } from "../../src/config.js";
import type { Fetch } from "../../src/twilio.js";

/** Made-up Twilio settings for tests; nothing here is a real account or key. */
export const TWILIO: TwilioConfig = {
  accountSid: `AC${"1".repeat(32)}`,
  phoneNumber: "+15005550006",
  apiKeySid: `SK${"2".repeat(32)}`,
  apiKeySecret: "test-api-key-secret",
  webhookKeyId: "webhooks_sharedkey_TEST1234",
  webhookKeySecret: "test-shared-key-secret",
};

/** Made-up calling settings: a Standard API key and a TwiML App. */
export const VOICE: VoiceConfig = {
  keySid: `SK${"3".repeat(32)}`,
  keySecret: "test-voice-key-secret",
  twimlAppSid: `AP${"4".repeat(32)}`,
};

/** For tests that never send a text: any call to Twilio fails the test. */
export const NO_TWILIO: Fetch = async () => {
  throw new Error("this test must not reach Twilio");
};

/** A file Twilio keeps for a message. Holds made-up bytes only. */
export interface FakeFile {
  readonly sid: string;
  readonly contentType: string;
  readonly data: Buffer;
}

/**
 * Twilio's media endpoints and message status, as this app calls them: list, fetch and
 * delete a message's files, and read a message's status. `files` is what Twilio still
 * keeps, by message SID; a delete removes the file from it. `fail` answers a call with a
 * status of its own instead.
 */
export function twilioMedia(opts: {
  files: Record<string, FakeFile[]>;
  status?: Record<string, string>;
  fail?: (method: string, url: string) => number | null;
}) {
  const calls: { method: string; url: string; authorization: string | undefined }[] = [];
  const base = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.accountSid}/Messages/`;
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetchFn: Fetch = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, authorization: init.headers.authorization });
    const failed = opts.fail?.(method, url) ?? null;
    if (failed !== null) return new Response("{}", { status: failed });
    if (!url.startsWith(base)) throw new Error(`unexpected Twilio call ${method} ${url}`);
    const rest = url.slice(base.length);
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^(\w+)\.json$/.exec(rest))) return json({ sid: m[1], status: opts.status?.[m[1]!] ?? "delivered" });
    if (method === "GET" && (m = /^(\w+)\/Media\.json\?PageSize=100$/.exec(rest))) {
      const list = (opts.files[m[1]!] ?? []).map((f) => ({ sid: f.sid, content_type: f.contentType, parent_sid: m![1] }));
      return json({ media_list: list, next_page_uri: null });
    }
    if (method === "GET" && (m = /^(\w+)\/Media\/(\w+)$/.exec(rest))) {
      const file = opts.files[m[1]!]?.find((f) => f.sid === m![2]);
      return file === undefined ? new Response("{}", { status: 404 }) : new Response(new Uint8Array(file.data), { status: 200, headers: { "content-type": file.contentType } });
    }
    if (method === "DELETE" && (m = /^(\w+)\/Media\/(\w+)\.json$/.exec(rest))) {
      const list = opts.files[m[1]!] ?? [];
      const i = list.findIndex((f) => f.sid === m![2]);
      if (i < 0) return new Response("{}", { status: 404 });
      list.splice(i, 1);
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected Twilio call ${method} ${url}`);
  };
  return { fetch: fetchFn, calls };
}
