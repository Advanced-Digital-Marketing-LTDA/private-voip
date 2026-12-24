// Calls with the Twilio Voice SDKs, in the browser and in the Android app.
//
// Access Tokens (Twilio "Access Tokens", the same layout as AccessToken in the twilio npm
// package): a JWT signed with HS256 by a Standard API key's secret, with the header field
// cty "twilio-fpa;v=1", iss the key's SID, sub the account SID, and a Voice grant. The
// server signs it itself; making one never calls Twilio.
//
// Every open page registers under one identity, so a call to it rings all of them. The
// Android app makes its calls under the same identity, and rings by push (src/calls.ts).
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TwilioConfig, VoiceConfig } from "./config.js";

export const CLIENT_IDENTITY = "phone";
/** Twilio sends the browser's calls to the TwiML App's URL with this From. */
export const CLIENT_FROM = `client:${CLIENT_IDENTITY}`;
export const TOKEN_TTL_SECONDS = 60 * 60;

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** An Access Token that lets a browser make calls through the TwiML App and receive calls. */
export function accessToken(twilio: Pick<TwilioConfig, "accountSid">, voice: VoiceConfig, now: Date): string {
  const iat = Math.floor(now.getTime() / 1000);
  const header = b64({ alg: "HS256", typ: "JWT", cty: "twilio-fpa;v=1" });
  const payload = b64({
    jti: `${voice.keySid}-${randomBytes(16).toString("hex")}`,
    iss: voice.keySid,
    sub: twilio.accountSid,
    iat,
    exp: iat + TOKEN_TTL_SECONDS,
    grants: {
      identity: CLIENT_IDENTITY,
      voice: { incoming: { allow: true }, outgoing: { application_sid: voice.twimlAppSid } },
    },
  });
  const signature = createHmac("sha256", voice.keySecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

const xml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.codePointAt(0)};`);
const twiml = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;

/** Connects a browser's call to `to`, showing this app's number as the caller. */
export function outboundTwiml(callerId: string, to: string): string {
  return twiml(`<Dial callerId="${xml(callerId)}" answerOnBridge="true"><Number>${xml(to)}</Number></Dial>`);
}

/** The conference of one call, which its caller and the device that answers share; either one leaving ends it. */
function conferenceTwiml(id: string, origin: string, starts: boolean, wait: string): string {
  return twiml(
    `<Dial><Conference startConferenceOnEnter="${starts}" endConferenceOnExit="true" beep="false" record="do-not-record" maxParticipants="2"${wait}` +
      ` statusCallback="${origin}/twilio/voice/conference" statusCallbackEvent="end join leave">${id}</Conference></Dial>`,
  );
}

/** The caller waits, hearing ringing, until a device answers. */
export const callerTwiml = (id: string, origin: string): string =>
  conferenceTwiml(id, origin, false, ` waitUrl="${origin}/twilio/voice/wait" waitMethod="POST"`);

/** The device that answered is put through to the caller. */
export const answerTwiml = (id: string, origin: string): string => conferenceTwiml(id, origin, true, "");

/** Twelve seconds of ringing, then Twilio asks again, so that a caller nobody will answer is noticed. */
export const waitTwiml = (origin: string): string =>
  twiml(`<Play loop="2">${origin}/twilio/voice/ringback.wav</Play><Redirect method="POST">${origin}/twilio/voice/wait</Redirect>`);

export const HANG_UP = twiml("<Hangup/>");

/** Whom Twilio calls to ring every open page, which gets the caller's number and the call's id with it. */
export const browsersOf = (id: string, from: string): string => `${CLIENT_FROM}?${new URLSearchParams({ from, call: id }).toString()}`;

/**
 * The SDK's browser bundle, served from this app so the page loads no outside code. The
 * package's exports name only its modules, so the bundle is found next to them.
 */
export function loadVoiceSdk(): string {
  return readFileSync(new URL("../dist/twilio.min.js", import.meta.resolve("@twilio/voice-sdk")), "utf8");
}
