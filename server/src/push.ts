// Web Push to approved browsers and to the Android app, with nothing readable in it.
//
// A push carries only {"kind":"text"} or {"kind":"call"}, and to the Android app also a
// call's random id and {"kind":"call-over"}: never a sender, a number or a body. The
// browser's service worker (/sw.js) or the Android app shows "New text" or
// "Incoming call" and the device opens the app to read the sealed history itself.
//
// Payloads are encrypted for the device as RFC 8291 says (aes128gcm, RFC 8188). The server
// signs in to a browser's push service with VAPID (RFC 8292, ES256), and to its own ntfy,
// which carries the Android app's pushes (UnifiedPush), with a password. node:crypto only.
import {
  createECDH,
  createCipheriv,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import type pg from "pg";
import { isPublicKey } from "./sealed.js";

/** "call-over" stops the ringing of a call that was answered elsewhere or has ended. */
export type PushKind = "text" | "call" | "call-over";

/** How the app reaches push services; the global fetch in production. */
export type PushFetch = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: Uint8Array<ArrayBuffer>; redirect: "error"; signal: AbortSignal },
) => Promise<Response>;

/** How long a push service keeps a push for a browser that's offline, and how urgent it is. */
const DELIVERY: Readonly<Record<PushKind, { ttl: number; urgency: "normal" | "high" }>> = {
  text: { ttl: 24 * 60 * 60, urgency: "normal" },
  // A ring that arrives after the call has ended is no use.
  call: { ttl: 30, urgency: "high" },
  "call-over": { ttl: 30, urgency: "high" },
};

export const AUTH_SECRET_BYTES = 16;
const RECORD_SIZE = 4096;
const SALT_BYTES = 16;
const JWT_TTL_S = 12 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
export const MAX_ENDPOINT_CHARS = 2048;

/**
 * The push services browsers use. Endpoints come from browsers, so the app only ever
 * posts to these hosts, never to an address of someone else's choosing.
 */
const PUSH_HOSTS: ReadonlySet<string> = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);
const PUSH_HOST_SUFFIXES: readonly string[] = [".notify.windows.com"];

/** The address the ntfy app makes for one app's pushes: a topic of "up" and 12 characters. */
const UNIFIED_PUSH_PATH = /^\/up[A-Za-z0-9]{12}\?up=1$/;

const isNtfyEndpoint = (value: string, ntfyOrigin: string): boolean =>
  value.startsWith(ntfyOrigin) && UNIFIED_PUSH_PATH.test(value.slice(ntfyOrigin.length));

export function isPushEndpoint(value: string, ntfyOrigin: string): boolean {
  if (isNtfyEndpoint(value, ntfyOrigin)) return true;
  if (value.length > MAX_ENDPOINT_CHARS) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return false;
  return PUSH_HOSTS.has(url.hostname) || PUSH_HOST_SUFFIXES.some((s) => url.hostname.endsWith(s));
}

/** The app's VAPID key pair; browsers only accept pushes signed with it. */
export interface VapidKey {
  readonly privateKey: KeyObject;
  /** Uncompressed P-256 point, 65 bytes: the browser's applicationServerKey. */
  readonly publicKey: Buffer;
}

/** Reads a P-256 private key in PEM, as `openssl ecparam -name prime256v1 -genkey -noout` writes it. */
export function vapidKeyFromPem(pem: string): VapidKey {
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("the VAPID key must be a P-256 (prime256v1) EC private key");
  }
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  return { privateKey, publicKey };
}

const b64url = (b: Uint8Array | string): string => Buffer.from(b).toString("base64url");

/** The Authorization header value for one push service (RFC 8292). */
export function vapidAuthorization(key: VapidKey, endpoint: string, subject: string, now: Date): string {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64url(
    JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now.getTime() / 1000) + JWT_TTL_S, sub: subject }),
  );
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${b64url(key.publicKey)}`;
}

/** The sender's side of one encryption; random unless a test fixes it. */
export interface EncryptionInputs {
  readonly senderPrivateKey: Buffer;
  readonly salt: Buffer;
}

const randomInputs = (): EncryptionInputs => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { senderPrivateKey: ecdh.getPrivateKey(), salt: randomBytes(SALT_BYTES) };
};

/** Encrypts a push message for one browser subscription (RFC 8291 section 3.4), as one aes128gcm record. */
export function encryptPayload(
  plaintext: Buffer,
  browserPublicKey: Buffer,
  authSecret: Buffer,
  inputs: EncryptionInputs = randomInputs(),
): Buffer {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(inputs.senderPrivateKey);
  const senderPublicKey = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(browserPublicKey);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), browserPublicKey, senderPublicKey]);
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, inputs.salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, inputs.salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  // The only record is the last one: padding delimiter 0x02, no padding.
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.of(2)])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(SALT_BYTES + 4 + 1);
  inputs.salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, SALT_BYTES);
  header.writeUInt8(senderPublicKey.length, SALT_BYTES + 4);
  return Buffer.concat([header, senderPublicKey, body]);
}

/** One browser's subscription, as the page sends it. */
export interface Subscription {
  readonly endpoint: string;
  readonly p256dh: Buffer;
  readonly auth: Buffer;
}

export class SubscriptionError extends Error {}

/** Checks a PushSubscription's JSON ({endpoint, keys: {p256dh, auth}}). */
export function parseSubscription(input: Record<string, unknown>, ntfyOrigin: string): Subscription {
  const { endpoint, keys } = input;
  if (typeof endpoint !== "string" || !isPushEndpoint(endpoint, ntfyOrigin)) {
    throw new SubscriptionError(`The push address must be on ${ntfyOrigin} or a browser's push service`);
  }
  const { p256dh, auth } = (keys ?? {}) as Record<string, unknown>;
  const raw = (v: unknown): Buffer | null => (typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v) ? Buffer.from(v, "base64url") : null);
  const pub = raw(p256dh);
  const secret = raw(auth);
  if (pub === null || !isPublicKey(pub)) throw new SubscriptionError("keys.p256dh must be a P-256 public key, base64url");
  if (secret === null || secret.length !== AUTH_SECRET_BYTES) throw new SubscriptionError("keys.auth must be 16 bytes, base64url");
  return { endpoint, p256dh: pub, auth: secret };
}

/** Keeps one subscription per device: a newer one replaces the device's older one. */
export async function saveSubscription(db: pg.Pool, deviceId: string, sub: Subscription): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("begin");
    // Two subscribes from one device at once take turns, so the second replaces the first.
    await client.query("select 1 from app.devices where id = $1 for update", [deviceId]);
    await client.query("delete from app.push_subscriptions where device_id = $1 and endpoint <> $2", [deviceId, sub.endpoint]);
    await client.query(
      `insert into app.push_subscriptions (endpoint, p256dh, auth, device_id) values ($1, $2, $3, $4)
         on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, device_id = excluded.device_id`,
      [sub.endpoint, sub.p256dh, sub.auth, deviceId],
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

export async function deleteSubscriptions(db: pg.Pool, deviceId: string): Promise<void> {
  await db.query("delete from app.push_subscriptions where device_id = $1", [deviceId]);
}

export interface Pusher {
  /** The VAPID public key, base64url: the browser's applicationServerKey. */
  readonly publicKey: string;
  /** Throws a ReachError if this server can't push to that address now, as far as it can tell without a push. */
  checkReach(endpoint: string): Promise<void>;
  /** Pushes to every subscribed device; "call-over" only to phones, since browsers don't ring by push. Never throws: failures are logged. */
  notify(kind: PushKind, call?: string): Promise<void>;
}

/** Why this server can't push to a phone, said to the person who holds it. */
export class ReachError extends Error {}

/** This server's own ntfy, and the password of its user `server` there. */
export interface Ntfy {
  readonly origin: string;
  readonly password: string;
}

/** `subject` is the app's origin: the contact push services see in the VAPID token. */
export function pusher(db: pg.Pool, key: VapidKey, subject: string, ntfy: Ntfy, fetchFn: PushFetch, now: () => Date = () => new Date()): Pusher {
  const ntfyAuthorization = "Basic " + Buffer.from(`server:${ntfy.password}`).toString("base64");

  async function sendOne(sub: Subscription, kind: PushKind, call?: string): Promise<void> {
    const { ttl, urgency } = DELIVERY[kind];
    const toNtfy = isNtfyEndpoint(sub.endpoint, ntfy.origin);
    const res = await fetchFn(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: toNtfy ? ntfyAuthorization : vapidAuthorization(key, sub.endpoint, subject, now()),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(ttl),
        urgency,
        // A newer push of the same kind replaces one the browser hasn't received yet.
        topic: kind,
        // ntfy keeps every message equally long, whatever its TTL, so it isn't to keep a call at all.
        ...(toNtfy && kind !== "text" ? { cache: "no" } : {}),
      },
      body: new Uint8Array(encryptPayload(Buffer.from(JSON.stringify({ kind, ...(toNtfy ? { call } : {}) })), sub.p256dh, sub.auth)),
      redirect: "error",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    // Without ntfy running, as in a deploy, the proxy in front of it answers 404 for it.
    if (res.status === 410 || (res.status === 404 && !toNtfy)) {
      // The device dropped the subscription; so does the app.
      await db.query("delete from app.push_subscriptions where endpoint = $1", [sub.endpoint]);
      console.log(JSON.stringify({ event: "push_subscription_gone", status: res.status }));
    } else if (!res.ok) {
      console.error(JSON.stringify({ event: "push_refused", kind, status: res.status }));
    }
  }

  return {
    publicKey: b64url(key.publicKey),
    async checkReach(endpoint) {
      if (!isNtfyEndpoint(endpoint, ntfy.origin)) return;
      let res: Response;
      try {
        res = await fetchFn(`${ntfy.origin}/v1/account`, {
          method: "GET",
          headers: { authorization: ntfyAuthorization },
          redirect: "error",
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch (err) {
        throw new ReachError(`This server can't reach ntfy: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (res.status === 401) {
        throw new ReachError("ntfy refused this server's password. The file ntfy-server-password and NTFY_SERVER_HASH must be for the same one.");
      }
      if (!res.ok) throw new ReachError(`ntfy answered this server with an error (${res.status}).`);
    },
    async notify(kind, call) {
      try {
        const rows = await db.query<{ endpoint: string; p256dh: Buffer; auth: Buffer }>(
          "select endpoint, p256dh, auth from app.push_subscriptions",
        );
        const subs = kind === "call-over" ? rows.rows.filter((sub) => isNtfyEndpoint(sub.endpoint, ntfy.origin)) : rows.rows;
        const results = await Promise.allSettled(subs.map((sub) => sendOne(sub, kind, call)));
        let failed = 0;
        for (const r of results) {
          if (r.status === "rejected") {
            failed++;
            console.error(JSON.stringify({ event: "push_failed", kind, message: r.reason instanceof Error ? r.reason.message : String(r.reason) }));
          }
        }
        console.log(JSON.stringify({ event: "push_done", kind, devices: subs.length, failed }));
      } catch (err) {
        console.error(JSON.stringify({ event: "push_failed", kind, message: err instanceof Error ? err.message : String(err) }));
      }
    },
  };
}
