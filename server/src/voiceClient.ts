// The browser side of calls (/voice.js), on top of the Twilio Voice SDK's bundle, which
// this app serves itself as /voice-sdk.js. Only an approved device gets a calling pass.
//
// The SDK's call-quality reporting to Twilio (publishEvents) is off, so the browser
// sends Twilio nothing beyond the call itself. The SDK fetches its ring and keypad
// sounds from Twilio's sdk.twilio.com.

export const VOICE_SCRIPT = String.raw`"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $("call-status").textContent = text; };
  const E164 = /^\+[1-9]\d{6,14}$/;
  let device = null;
  let call = null;

  async function token() {
    const res = await fetch("/api/voice/token", { credentials: "same-origin" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "Request failed (" + res.status + ")");
    return data.token;
  }

  // Which controls show: idle (dial), ringing (answer or decline), or on a call.
  function show(mode) {
    $("call-form").hidden = mode !== "idle";
    $("call-incoming").hidden = mode !== "ringing";
    $("call-active").hidden = mode !== "active";
    $("call-mute").textContent = "Mute";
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
    device.on("tokenWillExpire", () => token().then((t) => device.updateToken(t), (err) => say(err.message)));
    device.on("registered", () => { lastError = ""; if (call === null) say("Ready. Calls ring here while this page is open."); });
    device.on("unregistered", () => { if (call === null) say(("Not receiving calls. " + lastError).trim()); });
    device.on("incoming", (c) => {
      follow(c);
      $("call-from").textContent = c.parameters.From ?? "an unknown number";
      show("ringing");
      say("Incoming call.");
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
    device.connect({ params: { To: to } }).then(follow, (err) => { show("idle"); say(err.message); });
  });
  $("call-answer").addEventListener("click", () => { say("Connecting..."); call?.accept(); });
  $("call-decline").addEventListener("click", () => call?.reject());
  $("call-hangup").addEventListener("click", () => call?.disconnect());
  $("call-mute").addEventListener("click", () => call?.mute(!call.isMuted()));

  // A failed register() rejects with nothing; the device's "error" event has already said why.
  document.addEventListener("private-voip:approved", () => start().catch((err) => { if (err !== undefined) say(err.message); }), { once: true });
})();
`;
