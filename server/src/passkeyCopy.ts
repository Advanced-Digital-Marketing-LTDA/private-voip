import { readFile, rename, writeFile } from "node:fs/promises";
import type pg from "pg";
import type { SavedPasskey } from "./auth.js";

// The database is on the encrypted volume, so the unlock service checks passkeys against
// this copy. It holds public keys only: they check a passkey's answer and can't make one.

let last: Promise<unknown> = Promise.resolve();

/** Copies one after another, so passkeys added at the same time can't undo each other's copy. */
export function copyPasskeys(db: pg.Pool, path: string): Promise<void> {
  const copied = last.then(() => replaceCopy(db, path));
  // Its caller is told of a failure; the next copy starts either way.
  last = copied.catch(() => undefined);
  return copied;
}

/** Replaces the copy whole, so a reader never sees half of one. */
async function replaceCopy(db: pg.Pool, path: string): Promise<void> {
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
  if (!Array.isArray(copy)) throw new TypeError("the passkey copy isn't a list");
  if (!copy.every(isEntry)) throw new TypeError("the passkey copy has a malformed entry");
  return copy.map((p) => ({ ...p, publicKey: new Uint8Array(Buffer.from(p.publicKey, "base64url")) }));
}

type Entry = Omit<SavedPasskey, "publicKey"> & { readonly publicKey: string };

function isEntry(value: unknown): value is Entry {
  const p = value as Partial<Entry> | null;
  return [typeof p?.id === "string", typeof p?.publicKey === "string", typeof p?.counter === "number", Array.isArray(p?.transports)].every(Boolean);
}
