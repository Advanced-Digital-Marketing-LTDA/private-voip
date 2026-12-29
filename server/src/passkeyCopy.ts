import { readFile, rename, writeFile } from "node:fs/promises";
import type pg from "pg";
import type { SavedPasskey } from "./auth.js";

// The database is on the encrypted volume, so the unlock service checks passkeys against
// this copy. It holds public keys only: they check a passkey's answer and can't make one.

/** Replaces the copy whole, so a reader never sees half of one. */
export async function copyPasskeys(db: pg.Pool, path: string): Promise<void> {
  const saved = await db.query<{ id: string; public_key: Buffer; counter: string; transports: string[] }>(
    "select id, public_key, counter, transports from passkeys",
  );
  const copy = saved.rows.map((p) => ({
    id: p.id,
    publicKey: p.public_key.toString("base64url"),
    counter: Number(p.counter),
    transports: p.transports,
  }));
  const next = `${path}.next`;
  await writeFile(next, JSON.stringify(copy), { mode: 0o600 });
  await rename(next, path);
}

export async function readPasskeyCopy(path: string): Promise<SavedPasskey[]> {
  const copy: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(copy)) throw new Error("the passkey copy isn't a list");
  return copy.map((p: Record<string, unknown> | null) => {
    if (typeof p?.id !== "string" || typeof p.publicKey !== "string" || typeof p.counter !== "number" || !Array.isArray(p.transports)) {
      throw new Error("the passkey copy has a malformed entry");
    }
    return { id: p.id, publicKey: new Uint8Array(Buffer.from(p.publicKey, "base64url")), counter: p.counter, transports: p.transports as string[] };
  });
}
