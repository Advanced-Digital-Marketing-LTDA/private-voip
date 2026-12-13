import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Device, parseDevice } from "./device.js";

/** Keeps the single spike device on disk so a redeploy keeps the registration. */
export class DeviceStore {
  readonly #path: string;
  readonly #ntfyOrigin: string;
  #device: Device | null = null;
  #saving: Promise<void> = Promise.resolve();

  constructor(dataDir: string, ntfyOrigin: string) {
    this.#path = join(dataDir, "device.json");
    this.#ntfyOrigin = ntfyOrigin;
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#device = null;
        return;
      }
      throw error;
    }
    this.#device = parseDevice(JSON.parse(text), this.#ntfyOrigin);
  }

  get(): Device | null {
    return this.#device;
  }

  /** Saves run one at a time, so two registrations never share the temporary file. */
  save(device: Device): Promise<void> {
    const run = this.#saving.then(async () => {
      const tmp = `${this.#path}.tmp`;
      await writeFile(tmp, JSON.stringify(device), { mode: 0o600 });
      await rename(tmp, this.#path);
      this.#device = device;
    });
    this.#saving = run.catch(() => undefined);
    return run;
  }
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Appends one JSON line per timing event. Caller numbers are never written. */
export function jsonlLogger(dataDir: string): (entry: Record<string, unknown>) => void {
  const path = join(dataDir, "timings.jsonl");
  return (entry) => {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    process.stdout.write(`${line}\n`);
    appendFile(path, `${line}\n`).catch((error: unknown) => {
      process.stderr.write(`timings.jsonl write failed: ${String(error)}\n`);
    });
  };
}
