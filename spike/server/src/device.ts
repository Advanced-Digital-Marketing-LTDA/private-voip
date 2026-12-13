import { ECDH } from "node:crypto";
export interface Device {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly ringTimeoutSeconds: number;
}

export const MIN_RING_TIMEOUT_SECONDS = 5;
export const MAX_RING_TIMEOUT_SECONDS = 60;

export class DeviceError extends Error {}

/** Web Push encryption fails on a point that isn't on the curve, so check it here. */
function isP256Point(key: Buffer): boolean {
  try {
    ECDH.convertKey(key, "prime256v1", undefined, undefined, "uncompressed");
    return true;
  } catch {
    return false;
  }
}

function base64urlBytes(value: unknown, name: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new DeviceError(`${name} must be base64url`);
  }
  return Buffer.from(value, "base64url");
}

/**
 * Validates what the app sends after UnifiedPush gives it an endpoint.
 * The endpoint must be on our own ntfy server, so the server never posts anywhere else.
 */
export function parseDevice(body: unknown, ntfyOrigin: string): Device {
  if (typeof body !== "object" || body === null) {
    throw new DeviceError("body must be a JSON object");
  }
  const { endpoint, p256dh, auth, ringTimeoutSeconds } = body as Record<string, unknown>;
  if (typeof endpoint !== "string") {
    throw new DeviceError("endpoint must be a string");
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new DeviceError("endpoint must be a URL");
  }
  if (url.origin !== ntfyOrigin || !/^\/up[A-Za-z0-9_-]+$/.test(url.pathname) || url.username !== "" || url.password !== "") {
    throw new DeviceError("endpoint must be an up* topic on the configured ntfy server");
  }
  const key = base64urlBytes(p256dh, "p256dh");
  if (key.length !== 65 || key[0] !== 0x04 || !isP256Point(key)) {
    throw new DeviceError("p256dh must be an uncompressed P-256 public key");
  }
  if (base64urlBytes(auth, "auth").length !== 16) {
    throw new DeviceError("auth must be 16 bytes");
  }
  if (
    typeof ringTimeoutSeconds !== "number" ||
    !Number.isInteger(ringTimeoutSeconds) ||
    ringTimeoutSeconds < MIN_RING_TIMEOUT_SECONDS ||
    ringTimeoutSeconds > MAX_RING_TIMEOUT_SECONDS
  ) {
    throw new DeviceError(`ringTimeoutSeconds must be a whole number from ${MIN_RING_TIMEOUT_SECONDS} to ${MAX_RING_TIMEOUT_SECONDS}`);
  }
  return { endpoint: url.href, p256dh: p256dh as string, auth: auth as string, ringTimeoutSeconds };
}
