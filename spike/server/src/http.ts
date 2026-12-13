import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_EVENTS, type AppEvent, type CallBook } from "./calls.js";
import type { Config } from "./config.js";
import { DeviceError, parseDevice } from "./device.js";
import type { DeviceStore } from "./store.js";
import { APP_IDENTITY } from "./token.js";
import * as twiml from "./twiml.js";
import { formParams, isSignedByTwilio, type TwilioParams } from "./twilioSignature.js";

/** Longest the phone may hold an event before sending it (its request timeouts are 5 s each). */
const MAX_EVENT_AGE_MS = 120_000;

const MAX_BODY_BYTES = 16 * 1024;

export interface AppDeps {
  readonly config: Config;
  readonly calls: CallBook;
  readonly store: DeviceStore;
  readonly ringback: Buffer;
  makeToken(): string;
  log(entry: Record<string, unknown>): void;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "body too large"));
        // Drain the rest instead of destroying the socket, so the 413 answer can still be sent.
        req.removeAllListeners("data");
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

function sendXml(res: ServerResponse, xml: string): void {
  send(res, 200, "text/xml; charset=utf-8", xml);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? undefined : value;
}

function single(params: TwilioParams, name: string): string {
  const value = params[name];
  if (typeof value !== "string") {
    throw new HttpError(400, `${name} missing`);
  }
  return value;
}

function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function createHandler(deps: AppDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { config, calls, store } = deps;
  const sharedKey = { sid: config.twilioSharedKeySid, secret: config.twilioSharedKeySecret };

  async function twilioParams(req: IncomingMessage): Promise<TwilioParams> {
    if (!header(req, "content-type")?.startsWith("application/x-www-form-urlencoded")) {
      throw new HttpError(415, "form body expected");
    }
    const params = formParams(await readBody(req));
    const url = `${config.publicBaseUrl}${req.url ?? ""}`;
    if (!isSignedByTwilio(sharedKey, header(req, "x-twilio-signature"), header(req, "x-twilio-webhooks-signature-settings"), url, params)) {
      throw new HttpError(403, "bad signature");
    }
    if (single(params, "AccountSid") !== config.twilioAccountSid) {
      throw new HttpError(403, "wrong account");
    }
    return params;
  }

  function requireApp(req: IncomingMessage): void {
    const auth = header(req, "authorization");
    if (auth === undefined || !auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), config.deviceSecret)) {
      throw new HttpError(401, "unauthorized");
    }
  }

  async function jsonBody(req: IncomingMessage): Promise<unknown> {
    if (!header(req, "content-type")?.startsWith("application/json")) {
      throw new HttpError(415, "JSON body expected");
    }
    try {
      return JSON.parse(await readBody(req));
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      throw new HttpError(400, "invalid JSON");
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", config.publicBaseUrl);
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/healthz") {
      return send(res, 200, "text/plain", "ok");
    }
    if (method === "GET" && path === "/ringback.wav") {
      return send(res, 200, "audio/wav", deps.ringback);
    }

    if (method === "POST" && path === "/twilio/voice/incoming") {
      const params = await twilioParams(req);
      if (single(params, "To") !== config.twilioNumber || single(params, "Direction") !== "inbound") {
        throw new HttpError(403, "not our number");
      }
      const result = calls.incoming(single(params, "CallSid"), single(params, "From"), store.get());
      if (result.kind === "hangup") {
        return sendXml(res, twiml.hangup());
      }
      return sendXml(
        res,
        twiml.callerConference(result.id, `${config.publicBaseUrl}/twilio/voice/wait`, `${config.publicBaseUrl}/twilio/voice/conference`),
      );
    }
    if (method === "POST" && path === "/twilio/voice/wait") {
      await twilioParams(req);
      return sendXml(res, twiml.ringbackLoop(`${config.publicBaseUrl}/ringback.wav`));
    }
    if (method === "POST" && path === "/twilio/voice/status") {
      const params = await twilioParams(req);
      calls.callerStatus(single(params, "CallSid"), single(params, "CallStatus"));
      return send(res, 204, "text/plain", "");
    }
    if (method === "POST" && path === "/twilio/voice/conference") {
      const params = await twilioParams(req);
      const callSid = params.CallSid;
      calls.conferenceEvent(
        single(params, "FriendlyName"),
        single(params, "StatusCallbackEvent"),
        typeof callSid === "string" ? callSid : undefined,
      );
      return send(res, 204, "text/plain", "");
    }
    if (method === "POST" && path === "/twilio/voice/client") {
      const params = await twilioParams(req);
      if (single(params, "From") !== `client:${APP_IDENTITY}`) {
        throw new HttpError(403, "unknown client");
      }
      const id = single(params, "callId");
      if (!calls.join(id, single(params, "CallSid"))) {
        return sendXml(res, twiml.hangup());
      }
      return sendXml(res, twiml.appConference(id, `${config.publicBaseUrl}/twilio/voice/conference`));
    }

    if (path.startsWith("/app/")) {
      requireApp(req);
      if (method === "PUT" && path === "/app/device") {
        let device;
        try {
          device = parseDevice(await jsonBody(req), config.ntfyBaseUrl);
        } catch (error) {
          if (error instanceof DeviceError) {
            throw new HttpError(400, error.message);
          }
          throw error;
        }
        await store.save(device);
        deps.log({ event: "device_registered", ringTimeoutSeconds: device.ringTimeoutSeconds });
        return sendJson(res, 200, { ok: true });
      }
      if (method === "GET" && path === "/app/token") {
        return sendJson(res, 200, { token: deps.makeToken() });
      }
      const match = /^\/app\/calls\/([A-Za-z0-9-]{1,64})(\/events|\/decline)?$/.exec(path);
      if (match !== null) {
        const id = match[1] as string;
        const action = match[2];
        if (method === "GET" && action === undefined) {
          const view = calls.view(id);
          return view === null ? sendJson(res, 404, { error: "unknown call" }) : sendJson(res, 200, view);
        }
        if (method === "POST" && action === "/events") {
          const body = await jsonBody(req);
          const { event, detail, ageMs } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
          if (typeof event !== "string" || !(APP_EVENTS as readonly string[]).includes(event)) {
            throw new HttpError(400, "unknown event");
          }
          if (detail !== undefined && (typeof detail !== "string" || detail.length > 500)) {
            throw new HttpError(400, "detail must be a short string");
          }
          if (ageMs !== undefined && !(Number.isInteger(ageMs) && (ageMs as number) >= 0 && (ageMs as number) <= MAX_EVENT_AGE_MS)) {
            throw new HttpError(400, "ageMs must be a whole number of milliseconds up to 120000");
          }
          const ms = calls.appEvent(id, event as AppEvent, detail, (ageMs as number | undefined) ?? 0);
          return ms === null ? sendJson(res, 404, { error: "unknown call" }) : sendJson(res, 200, { ms });
        }
        if (method === "POST" && action === "/decline") {
          return calls.decline(id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 409, { error: "call is not ringing" });
        }
      }
    }
    throw new HttpError(404, "not found");
  }

  return (req, res) => {
    route(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) {
        if (error.status === 403) {
          deps.log({ event: "webhook_refused", path: req.url, reason: error.message });
        }
        if (!res.headersSent) {
          sendJson(res, error.status, { error: error.message });
        }
        return;
      }
      deps.log({ event: "server_error", path: req.url, error: String(error) });
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal error" });
      }
    });
  };
}
