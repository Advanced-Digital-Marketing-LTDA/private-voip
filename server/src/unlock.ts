import type { IncomingMessage, ServerResponse } from "node:http";
import { cookie, FLOW_COOKIE, HttpError, json, parseCookies, readJson, send, type App } from "./app.js";
import { askForPasskey, assetLinks, checkPasskeyAnswer, FLOW_TTL_MS, type RelyingParty, type SavedPasskey } from "./auth.js";
import { UNLOCK_SCRIPT, unlockPage } from "./unlockClient.js";
import type { Helper, HelperCommand } from "./unlockHelper.js";

// Answers at the app's own address while the app isn't running, which it can't while the
// encrypted volume is locked: the proxy sends requests here only when no app container
// takes them (docker-compose.yml). It has no database, no secret and no right on the
// server but to ask the unlock helper, which does the unlocking and counts wrong tries.

/** How long one answer about the volume serves every visitor. */
const STATUS_TTL_MS = 5_000;
/** cryptsetup's own limit for a passphrase typed in a terminal. */
const MAX_PASSPHRASE_BYTES = 512;

type VolumeState = "locked" | "open";
type Outcome = VolumeState | "starting";

const SEE_WHY = "See why on the server with: journalctl -u 'private-voip-unlock*'";
/** What to do when the helper gave no usable answer, by what it was asked. */
const NO_ANSWER: Record<HelperCommand, string> = {
  status: `The unlock helper on the server doesn't answer. Unlock with deploy/luks/unlock.sh in a terminal. ${SEE_WHY}`,
  unlock: `The unlock helper on the server gave no answer, so the volume may be open or still locked. ${SEE_WHY}`,
  start: `The unlock helper on the server failed. Restart the phone app in Coolify. ${SEE_WHY}`,
};

const counted = (n: string, one: string, many: string): string => `${n} ${n === "1" ? one : many}`;

/** What the helper's answer to "unlock" or "start" means; only its good answers return. */
function outcome(command: "unlock" | "start", answer: string): Outcome {
  if (answer === "starting" || answer === (command === "unlock" ? "open" : "locked")) return answer;
  if (answer === "failed") {
    throw new HttpError(500, "The volume couldn't be opened, and it isn't the passphrase. Run deploy/luks/unlock.sh in a terminal to see why.", "unlock_failed");
  }
  const [, word, value = ""] = /^(wrong|limited|refused) (\d+)$/.exec(answer) ?? [];
  switch (word) {
    case "wrong":
      throw new HttpError(403, `Wrong passphrase. ${counted(value, "try", "tries")} left this hour.`, "wrong_passphrase");
    case "limited":
      throw new HttpError(429, `Too many wrong passphrases. Try again in ${counted(value, "minute", "minutes")}.`, "too_many_tries");
    case "refused":
      throw new HttpError(
        502,
        `The server is unlocked, but the phone app wasn't started: ${value === "000" ? "Coolify couldn't be reached" : `Coolify answered ${value}`}.`,
        "start_refused",
      );
    default:
      throw new Error(`unexpected answer from the unlock helper: ${JSON.stringify(answer)}`);
  }
}

function checkedPassphrase(value: unknown): string {
  // The helper reads one line, and no terminal can type these characters either.
  if (typeof value !== "string" || value === "" || /[\n\r\0]/.test(value) || Buffer.byteLength(value) > MAX_PASSPHRASE_BYTES) {
    throw new HttpError(400, "Enter the passphrase, on one line");
  }
  return value;
}

export function createUnlockApp(rp: RelyingParty, readPasskeys: () => Promise<SavedPasskey[]>, helper: Helper): Pick<App, "handle"> {
  /** Challenges already answered, until they would have expired. */
  const used = new Map<string, number>();
  let status: { readonly until: number; readonly state: Promise<VolumeState> } | undefined;

  /** Asks the helper and reads its answer; an answer that `read` refuses with a plain error is as good as none. */
  async function askHelper<T>(command: HelperCommand, read: (answer: string) => T, passphrase?: string): Promise<T> {
    try {
      return read(await helper(command, passphrase));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      console.error(JSON.stringify({ event: "unlock_helper_failed", message: String(err) }));
      throw new HttpError(503, NO_ANSWER[command], "helper_unavailable");
    }
  }

  function volumeState(): Promise<VolumeState> {
    if (status === undefined || status.until <= Date.now()) {
      const state = askHelper("status", (answer) => {
        if (answer !== "locked" && answer !== "open") throw new Error(`unexpected status ${JSON.stringify(answer)}`);
        return answer;
      });
      status = { until: Date.now() + STATUS_TTL_MS, state };
      // A failure isn't kept: the next visitor asks again.
      state.catch(() => {
        status = undefined;
      });
    }
    return status.state;
  }

  async function passkeys(): Promise<SavedPasskey[]> {
    let saved: SavedPasskey[] = [];
    try {
      saved = await readPasskeys();
    } catch (err) {
      // No copy yet: the app hasn't started since the unlock service was added.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(JSON.stringify({ event: "passkey_copy_unreadable", message: String(err) }));
        throw new HttpError(503, "The saved passkeys can't be read; the unlock container's log says why. Unlock with deploy/luks/unlock.sh in a terminal.", "passkeys_unreadable");
      }
    }
    if (saved.length === 0) {
      throw new HttpError(503, "The app hasn't saved a passkey for unlocking yet. Unlock with deploy/luks/unlock.sh in a terminal.", "no_passkeys");
    }
    return saved;
  }

  async function requirePasskey(req: IncomingMessage, response: unknown): Promise<void> {
    const saved = await passkeys();
    const answer = await checkPasskeyAnswer(rp, parseCookies(req.headers.cookie).get(FLOW_COOKIE), response, async (id) => saved.find((p) => p.id === id));
    for (const [challenge, expiresAt] of used) if (expiresAt <= Date.now()) used.delete(challenge);
    if (answer === null || used.has(answer.challenge)) throw new HttpError(403, "The passkey wasn't accepted; try again", "passkey_refused");
    used.set(answer.challenge, answer.expiresAt);
  }

  /** Runs a command that may change the volume's state, so nobody is told the old one after it. */
  async function run(command: "unlock" | "start", passphrase?: string): Promise<Outcome> {
    try {
      return await askHelper(command, (answer) => outcome(command, answer), passphrase);
    } finally {
      status = undefined;
    }
  }

  async function post(path: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (path !== "/api/unlock/options" && path !== "/api/unlock" && path !== "/api/unlock/start") return false;
    // As in the app: a change must come from the app's own pages.
    if (req.headers.origin !== rp.appOrigin) throw new HttpError(403, "request from another site");
    if (path === "/api/unlock/options") {
      const { options, flowToken } = await askForPasskey(rp, await passkeys());
      json(res, 200, options, { "set-cookie": cookie(FLOW_COOKIE, flowToken, FLOW_TTL_MS) });
      return true;
    }
    const body = await readJson(req);
    const passphrase = path === "/api/unlock" ? checkedPassphrase(body.passphrase) : undefined;
    await requirePasskey(req, body.response);
    json(res, 200, { state: await run(passphrase === undefined ? "start" : "unlock", passphrase) });
    return true;
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (req.method === "POST" && (await post(path, req, res))) return;
    if (req.method === "GET") {
      if (path === "/.well-known/assetlinks.json") return json(res, 200, assetLinks(rp));
      if (path === "/unlock.js") return send(res, 200, "text/javascript; charset=utf-8", UNLOCK_SCRIPT);
      if (path === "/api/unlock") return json(res, 200, { state: await volumeState() });
      if ((req.headers.accept ?? "").includes("text/html")) return send(res, 503, "text/html; charset=utf-8", unlockPage);
    }
    // Everything else is the app's, and must not look as if the app had answered.
    throw (await volumeState()) === "locked"
      ? new HttpError(503, "The server is locked. Open the app's page again to unlock it.", "locked")
      : new HttpError(503, "The server is unlocked, but the phone app isn't running yet.", "not_running");
  }

  return {
    handle(req, res) {
      dispatch(req, res).catch((err: unknown) => {
        if (err instanceof HttpError) {
          json(res, err.status, { error: err.message, ...(err.code === undefined ? {} : { code: err.code }) });
          return;
        }
        console.error(JSON.stringify({ event: "request_error", message: String(err) }));
        json(res, 500, { error: "server error" });
      });
    },
  };
}
