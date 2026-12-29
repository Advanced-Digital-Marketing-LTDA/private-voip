// The page and script of the unlock screen (src/unlock.ts). No third-party code.
import { page, PASSKEY_HELPERS } from "./pages.js";

export const unlockPage = page(
  "unlock",
  "Private phone",
  `<h1>Private phone</h1>
<div id="locked" hidden>
<p>The server is locked. It restarted, and your phone app's data stays encrypted until you enter the passphrase.</p>
<form id="unlock-form">
<label>Passphrase <input id="passphrase" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
<button id="unlock-go" type="submit">Unlock</button>
</form>
</div>
<div id="open" hidden>
<p>The server is unlocked, but the phone app isn't running. This page opens it as soon as it is.</p>
<button id="start-go" type="button">Start the phone app</button>
</div>`,
  ["/unlock.js"],
);

export const UNLOCK_SCRIPT = `"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const show = (text) => { $("status").textContent = text; };
  const POLL_MS = 3000;
  const SLOW_MS = 10 * 60 * 1000;
  let startedAt = null;

${PASSKEY_HELPERS}
  function showState(state) {
    $("locked").hidden = state !== "locked";
    $("open").hidden = state !== "open";
  }

  async function readState() {
    const res = await fetch("/api/unlock", { credentials: "same-origin" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "Request failed (" + res.status + ")");
    showState(data.state);
  }

  async function askPasskey() {
    const options = await post("/api/unlock/options");
    show("Waiting for your passkey...");
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    });
    if (credential === null) throw new Error("The passkey app returned no passkey.");
    return encode(credential);
  }

  function starting(state) {
    if (state !== "starting") {
      showState(state);
      show("");
      return;
    }
    showState("starting");
    startedAt = Date.now();
    show("Unlocked. Starting the phone app; this page opens it when it's ready...");
  }

  async function unlock() {
    const passphrase = $("passphrase").value;
    const response = await askPasskey();
    show("Unlocking...");
    // The field is emptied whatever comes back, so the passphrase doesn't stay on the screen.
    $("passphrase").value = "";
    starting((await post("/api/unlock", { passphrase, response })).state);
  }

  async function start() {
    const response = await askPasskey();
    show("Asking Coolify to start the phone app...");
    starting((await post("/api/unlock/start", { response })).state);
  }

  function run(button, action) {
    button.disabled = true;
    show("");
    action()
      .catch(async (err) => {
        const problem = err.name && err.name !== "Error" ? err.name + ": " + err.message : err.message;
        // The volume can be open although the step failed, when only the start was refused.
        const unknown = await readState().then(() => "", (also) => " The server's state is unknown: " + also.message);
        show(problem + unknown);
      })
      .finally(() => { button.disabled = false; });
  }

  $("unlock-form").addEventListener("submit", (event) => {
    event.preventDefault();
    run($("unlock-go"), unlock);
  });
  $("start-go").addEventListener("click", () => run($("start-go"), start));

  // Only the app itself answers this with 200. While it restarts, nothing may answer at all.
  setInterval(async () => {
    const res = await fetch("/healthz", { cache: "no-store" }).catch(() => null);
    if (res !== null && res.status === 200) location.assign("/");
    else if (startedAt !== null && Date.now() - startedAt > SLOW_MS) {
      startedAt = null;
      showState("open");
      show("The phone app hasn't started within 10 minutes. Look at its deployment log in Coolify.");
    }
  }, POLL_MS);

  readState().catch((err) => show(err.message));
})();
`;
