// The sign-in pages. Plain HTML plus same-origin scripts; the only third-party code is the
// Twilio Voice SDK on the home page, served from this app.
// They decode options with the browser's own PublicKeyCredential.parse...FromJSON and
// encode the answer themselves: credential.toJSON() fails on some phones (Vanadium on
// GrapheneOS: "could not get authenticatorData"), and the server needs only the raw fields.

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function page(name: string, title: string, body: string, scripts: readonly string[] = ["/auth.js"]): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<!-- Added to the Home Screen, it opens as an app; iOS and iPadOS 16.4 to 18 allow notifications only then. -->
<meta name="apple-mobile-web-app-capable" content="yes">
<title>${escapeHtml(title)}</title>
${scripts.map((src) => `<script src="${src}" defer></script>`).join("\n")}
</head>
<body data-page="${name}">
${body}
<p id="status" role="status"></p>
</body>
</html>
`;
}

export const LOGIN_PAGE = page(
  "login",
  "Sign in",
  `<h1>Sign in</h1>
<button id="go" type="button">Sign in with a passkey</button>`,
);

export const ENROLL_PAGE = page(
  "enroll",
  "Add a passkey",
  `<h1>Add a passkey</h1>
<label>Name for this passkey <input id="label" maxlength="60" autocomplete="off"></label>
<button id="go" type="button">Add passkey</button>`,
);

export function homePage(label: string): string {
  return page(
    "home",
    "Private phone",
    `<h1>Private phone</h1>
<p>Signed in with the passkey "${escapeHtml(label)}".</p>
<button id="go" type="button">Sign out</button>
<section id="keys">
<h2>Device keys</h2>
<p id="keys-status">Checking this device's keys...</p>
<p id="keys-error" role="alert"></p>
<div id="keys-setup" hidden>
<button id="setup-start" type="button">Set up encryption</button>
</div>
<div id="keys-recovery" hidden>
<p>This is your recovery key. Save it in your password manager now: it's shown only once, and without it or an approved device your history can't be read.</p>
<p><code id="recovery-text"></code></p>
<label>Paste the recovery key back to confirm you saved it <input id="recovery-confirm" autocomplete="off" spellcheck="false"></label>
<button id="setup-finish" type="button">Finish setup</button>
</div>
<div id="keys-pending" hidden>
<p>This device's code is <strong id="my-code"></strong>. On a device that can already read your history, approve the device with this code. Or enter your recovery key here.</p>
<label>Recovery key <input id="recovery-input" autocomplete="off" spellcheck="false"></label>
<button id="recover-go" type="button">Use recovery key</button>
<button id="pending-refresh" type="button">Check again</button>
</div>
<div id="keys-approved" hidden>
<h3>Devices waiting for approval</h3>
<ul id="pending-list"></ul>
</div>
</section>
<section id="messages" hidden>
<h2>Messages</h2>
<p id="messages-status" role="status"></p>
<button id="messages-refresh" type="button">Refresh</button>
<ul id="convo-list"></ul>
<h3 id="thread-title" tabindex="-1" hidden></h3>
<ol id="thread"></ol>
<form id="send-form">
<label>To <input id="send-to" type="tel" autocomplete="off" placeholder="+15551234567" required></label>
<label>Message <textarea id="send-body" rows="3"></textarea></label>
<label>Pictures (up to 10 JPEG, PNG or GIF, 5 MB in all) <input id="send-files" type="file" accept="image/jpeg,image/png,image/gif" multiple></label>
<button id="send-go" type="submit">Send</button>
</form>
</section>
<section id="notifications" hidden>
<h2>Notifications</h2>
<p id="push-status" role="status"></p>
<button id="push-on" type="button" hidden>Turn on notifications</button>
<button id="push-off" type="button" hidden>Turn off notifications</button>
</section>
<section id="calls" hidden>
<h2>Calls</h2>
<p id="call-status" role="status"></p>
<form id="call-form" hidden>
<label>Number <input id="call-to" type="tel" autocomplete="off" placeholder="+15551234567" required></label>
<button id="call-go" type="submit">Call</button>
</form>
<div id="call-incoming" hidden>
<p>Incoming call from <strong id="call-from"></strong></p>
<button id="call-answer" type="button">Answer</button>
<button id="call-decline" type="button">Decline</button>
</div>
<div id="call-active" hidden>
<button id="call-hangup" type="button">Hang up</button>
<button id="call-mute" type="button">Mute</button>
</div>
</section>`,
    ["/auth.js", "/keys.js", "/messages.js", "/push.js", "/voice-sdk.js", "/voice.js"],
  );
}

export const UNAUTHORIZED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in needed</title></head>
<body><p>Sign in needed. <a href="/login">Sign in</a></p></body>
</html>
`;

/**
 * What the unlock service (src/unlock.ts) answers in the app's place: an open page then
 * loads again, which shows the unlock screen. It stays while that would throw away something
 * typed, a recovery key not saved yet or a call; the error then says what happened.
 */
export const LOCKED_CHECK = `  const isBusy = () =>
    ["send-body", "send-files", "recovery-input", "label"].some((id) => document.getElementById(id)?.value)
    || ["keys-recovery", "call-incoming", "call-active"].some((id) => document.getElementById(id)?.hidden === false);
  const leaveIfLocked = (res, data) => {
    if (!isBusy() && res.status === 503 && (data.code === "locked" || data.code === "not_running")) location.reload();
  };
`;

/** What the page scripts that ask for a passkey share. */
export const PASSKEY_HELPERS = `${LOCKED_CHECK}
  async function post(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    leaveIfLocked(res, data);
    if (!res.ok) throw new Error(data.error ?? "Request failed (" + res.status + ")");
    return data;
  }

  const b64url = (buf) =>
    btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

  // The JSON the server expects, read straight from the credential's raw fields.
  function encode(credential) {
    const r = credential.response;
    const response = { clientDataJSON: b64url(r.clientDataJSON) };
    if ("attestationObject" in r) {
      response.attestationObject = b64url(r.attestationObject);
      response.transports = typeof r.getTransports === "function" ? r.getTransports() : [];
    } else {
      response.authenticatorData = b64url(r.authenticatorData);
      response.signature = b64url(r.signature);
    }
    return {
      id: credential.id,
      rawId: b64url(credential.rawId),
      type: credential.type,
      response,
      clientExtensionResults: credential.getClientExtensionResults(),
      authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    };
  }

`;

export const AUTH_SCRIPT = `"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const show = (text) => { $("status").textContent = text; };

${PASSKEY_HELPERS}  async function login() {
    show("Asking the server to start sign-in...");
    const options = await post("/api/auth/login/options");
    show("Waiting for your passkey...");
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    });
    if (credential === null) throw new Error("The passkey app returned no passkey.");
    show("Passkey received, checking it with the server...");
    await post("/api/auth/login/verify", { response: encode(credential) });
    show("Signed in, opening the app...");
    location.assign("/");
  }

  async function enroll() {
    const token = location.hash.slice(1);
    if (token === "") throw new Error("Open the full link that the enroll command printed.");
    const options = await post("/api/auth/register/options", { token });
    const credential = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
    });
    await post("/api/auth/register/verify", { response: encode(credential), label: $("label").value });
    history.replaceState(null, "", "/enroll");
    location.assign("/");
  }

  async function logout() {
    await post("/api/auth/logout");
    location.assign("/login");
  }

  const actions = { login, enroll, home: logout };
  const button = $("go");
  button.addEventListener("click", () => {
    button.disabled = true;
    show("");
    actions[document.body.dataset.page]().catch((err) => {
      show(err.name && err.name !== "Error" ? err.name + ": " + err.message : err.message);
      button.disabled = false;
    });
  });
})();
`;
