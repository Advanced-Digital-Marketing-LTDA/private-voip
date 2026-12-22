import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { SESSION_COOKIE } from "../../src/app.js";
import { hashToken, newToken } from "../../src/auth.js";
import { ORIGIN } from "./server.js";

export class HttpFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: unknown,
  ) {
    super(message);
  }
}

/** A signed-in browser session, as the page scripts' API: JSON in, JSON out, HttpFailure on an error. */
export async function signedInApi(admin: pg.Pool, base: string) {
  const token = newToken();
  const passkey = randomBytes(16).toString("base64url");
  await admin.query("insert into app.passkeys (id, public_key, label) values ($1, $2, 'test')", [passkey, Buffer.of(0)]);
  await admin.query("insert into app.sessions (token_hash, passkey_id, expires_at) values ($1, $2, now() + interval '1 hour')", [
    hashToken(token),
    passkey,
  ]);
  async function call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { cookie: `${SESSION_COOKIE}=${token}` };
    if (method === "POST") Object.assign(headers, { origin: ORIGIN, "content-type": "application/json" });
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new HttpFailure(res.status, String(data.error), data.code);
    return data;
  }
  return { get: (path: string) => call("GET", path), post: (path: string, body: unknown = {}) => call("POST", path, body) };
}

/** A device key store kept in memory, like one browser's IndexedDB. */
export function memoryStore() {
  let saved: unknown;
  return {
    get: () => Promise.resolve(saved),
    put(device: unknown) {
      saved = device;
      return Promise.resolve();
    },
  };
}

export const rejectsWith = (p: Promise<unknown>, status: number) =>
  assert.rejects(p, (err: unknown) => err instanceof HttpFailure && err.status === status);
