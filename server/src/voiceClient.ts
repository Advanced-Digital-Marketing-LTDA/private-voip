// The browser side of calls (/voice.js), on top of the Twilio Voice SDK's bundle, which
// this app serves itself as /voice-sdk.js. Only an approved device gets a calling pass.
//
// The SDK's call-quality reporting to Twilio (publishEvents) is off, so the browser
// sends Twilio nothing beyond the call itself. The SDK fetches its ring and keypad
// sounds from Twilio's sdk.twilio.com.

import { LOCKED_CHECK } from "./pages.js";

export const VOICE_SCRIPT = String.raw`"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $("call-status").textContent = text; };
${LOCKED_CHECK}  const E164 = /^\+[1-9]\d{6,14}$/;
  let device = null;
  let call = null;
  // Hang up pressed while an outgoing call was still being set up.
  let hangUpOnConnect = false;

  async function token() {
    const res = await fetch("/api/voice/token", { credentials: "same-origin" });
    const data = await res.json().catch(() => ({}));
    leaveIfLocked(res, data);
    if (!res.ok) throw Object.assign(new Error(data.error ?? "Request failed (" + res.status + ")"), { status: res.status });
    return data.token;
  }

  // Renews the calling pass, retrying every 30 seconds while the page is open, and
  // registers again if the old pass ran out first. A refusal (signed out, device no
  // longer approved) ends it: a reload is needed then.
  async function renew() {
    for (;;) {
      try {
        device.updateToken(await token());
        if (device.state === "unregistered") await device.register();
        return;
      } catch (err) {
        if (err?.status === 401 || err?.status === 403) {
          say("Calls stopped: " + err.message + ". Reload the page.");
          return;
        }
        if (err !== undefined) say("Couldn't renew the calling pass: " + err.message + ". Trying again in 30 seconds.");
        await new Promise((resolve) => setTimeout(resolve, 30000));
      }
    }
  }

  // Which controls show: idle (dial), ringing (answer or decline), or on a call.
  function show(mode) {
    $("call-form").hidden = mode !== "idle";
    $("call-incoming").hidden = mode !== "ringing";
    $("call-active").hidden = mode !== "active";
    $("call-mute").textContent = call?.isMuted() ? "Unmute" : "Mute";
  }

  function follow(c) {
    call = c;
    c.on("accept", () => { show("active"); say("On a call."); $("call-hangup").focus(); });
    c.on("mute", (muted) => { $("call-mute").textContent = muted ? "Unmute" : "Mute"; });
    const ended = (text) => () => {
      if (call !== c) return;
      call = null;
      show("idle");
      say(text);
      // The pressed button is hidden now; put focus where the next call starts.
      $("call-to").focus();
    };
    c.on("disconnect", ended("Call ended."));
    c.on("cancel", ended("Missed call."));
    c.on("reject", ended("Call declined."));
    c.on("error", (err) => say(err.message));
  }

  async function start() {
    $("calls").hidden = false;
    if (!Twilio.Device.isSupported) {
      say("This browser can't make calls.");
      return;
    }
    device = new Twilio.Device(await token(), {
      publishEvents: false,
      closeProtection: "A call is in progress. Leave the page and end it?",
      codecPreferences: ["opus", "pcmu"],
    });
    let lastError = "";
    device.on("error", (err) => { lastError = err.message; say(err.message); });
    device.on("tokenWillExpire", () => void renew());
    device.on("registered", () => { lastError = ""; if (call === null) say("Ready. Calls ring here while this page is open."); });
    device.on("unregistered", () => { if (call === null) say(("Not receiving calls. " + lastError).trim()); });
    device.on("incoming", (c) => {
      // One call at a time: a second caller is turned away here while the first rings or talks.
      if (call !== null) {
        c.reject();
        return;
      }
      follow(c);
      const from = c.customParameters.get("from");
      $("call-from").textContent = from;
      show("ringing");
      say("Incoming call from " + from + ".");
      $("call-answer").focus();
    });
    show("idle");
    say("Connecting...");
    await device.register();
  }

  $("call-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const to = $("call-to").value.trim();
    if (!E164.test(to)) {
      say("Enter the number with its country code, such as +15551234567.");
      return;
    }
    say("Calling...");
    show("active");
    hangUpOnConnect = false;
    device.connect({ params: { To: to } }).then((c) => {
      follow(c);
      if (hangUpOnConnect) c.disconnect();
    }, (err) => { show("idle"); say(err.message); });
  });
  // Once answered, Decline no longer applies; Hang up works while the call connects.
  $("call-answer").addEventListener("click", () => {
    show("active");
    say("Connecting...");
    $("call-hangup").focus();
    call?.accept();
  });
  // Ends the call for the caller too, not only this page's ringing.
  $("call-decline").addEventListener("click", async () => {
    const id = call.customParameters.get("call");
    call.reject();
    const res = await fetch("/api/calls/decline", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
      credentials: "same-origin",
    }).catch((err) => { say("Couldn't end the call for the caller: " + err.message); });
    // 409: the caller has already gone.
    if (res && !res.ok && res.status !== 409) say("Couldn't end the call for the caller (" + res.status + ").");
  });
  $("call-hangup").addEventListener("click", () => {
    if (call === null) hangUpOnConnect = true;
    else call.disconnect();
  });
  $("call-mute").addEventListener("click", () => call?.mute(!call.isMuted()));

  // A failed register() rejects with nothing; the device's "error" event has already said why.
  document.addEventListener("private-voip:approved", () => start().catch((err) => { if (err !== undefined) say(err.message); }), { once: true });
})();
`;
