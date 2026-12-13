import { createECDH, createHmac, randomBytes } from "node:crypto";
import type { Device } from "../src/device.js";

/** Independent re-implementation of Twilio's HMAC_SHA256 signature, from the documented recipe. */
export function sign(secret: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha256", secret).update(data, "utf8").digest("base64");
}

export function deviceKeys(): { p256dh: string; auth: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

export function device(overrides: Partial<Device> = {}): Device {
  return { endpoint: "https://ntfy.test/upAbc123?up=1", ...deviceKeys(), ringTimeoutSeconds: 15, ...overrides };
}

/** Deterministic pseudo-random generator so property runs are repeatable. */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
