// The browser side of Web Push: the service worker (/sw.js) and the page script that
// turns notifications on and off (/push.js). No third-party code.
//
// A push says only what kind of thing arrived; the notification shows "New text" or
// "Incoming call" and nothing else. Reading what arrived means opening the app, which
// fetches the sealed history and opens it with the device's key.

import { LOCKED_CHECK } from "./pages.js";

export const SERVICE_WORKER_SCRIPT = `"use strict";
const TITLES = { text: "New text", call: "Incoming call" };

self.addEventListener("push", (event) => {
  const kind = event.data.json().kind;
  event.waitUntil((async () => {
    await self.registration.showNotification(TITLES[kind], {
      tag: kind,
      renotify: true,
      requireInteraction: kind === "call",
    });
    // An open app reloads its history, so the tab a notification focuses is current.
    for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) c.postMessage({ arrived: kind });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const app = open.find((c) => new URL(c.url).pathname === "/");
    if (app !== undefined) return app.focus();
    return self.clients.openWindow("/");
  })());
});
`;

export const PUSH_SCRIPT = `"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $("push-status").textContent = text; };
${LOCKED_CHECK}
  async function post(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    leaveIfLocked(res, data);
    if (!res.ok) throw new Error(data.error ?? "Request failed (" + res.status + ")");
    return data;
  }

  async function serverKey() {
    const res = await fetch("/api/push/key", { credentials: "same-origin" });
    const data = await res.json();
    leaveIfLocked(res, data);
    if (!res.ok) throw new Error(data.error ?? "Request failed (" + res.status + ")");
    // As bytes: every browser takes a BufferSource; not all take the base64url string.
    const b64 = data.publicKey.replaceAll("-", "+").replaceAll("_", "/");
    return Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
  }

  const registration = () => navigator.serviceWorker.register("/sw.js", { scope: "/" });

  function showState(subscribed) {
    $("push-on").hidden = subscribed;
    $("push-off").hidden = !subscribed;
    say(subscribed
      ? "Notifications are on for this browser. They say only that a text or call came in."
      : "Notifications are off for this browser.");
  }

  async function turnOn() {
    if (await Notification.requestPermission() !== "granted") throw new Error("Notifications are blocked for this site in the browser's settings.");
    const reg = await registration();
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: await serverKey() });
    await post("/api/push/subscribe", sub.toJSON());
    showState(true);
  }

  async function turnOff() {
    const reg = await registration();
    const sub = await reg.pushManager.getSubscription();
    await post("/api/push/unsubscribe", {});
    if (sub !== null) await sub.unsubscribe();
    showState(false);
  }

  // The server forgets a subscription the push service drops, so tell it again on each visit.
  async function start() {
    $("notifications").hidden = false;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      say("This browser can't receive notifications from the app.");
      return;
    }
    try {
      const sub = await (await registration()).pushManager.getSubscription();
      showState(sub !== null);
      if (sub !== null) await post("/api/push/subscribe", sub.toJSON());
    } catch (err) {
      // Turning notifications on again registers and subscribes afresh, so it's the way to retry.
      showState(false);
      throw err;
    }
  }

  // moveFocus: after a button press, focus the button now shown, since the pressed one hides.
  const act = (step, moveFocus) => {
    for (const id of ["push-on", "push-off"]) $(id).disabled = true;
    step().catch((err) => say(err.message)).finally(() => {
      for (const id of ["push-on", "push-off"]) $(id).disabled = false;
      if (moveFocus) for (const id of ["push-on", "push-off"]) if (!$(id).hidden) $(id).focus();
    });
  };

  document.addEventListener("private-voip:approved", () => act(start, false), { once: true });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data?.arrived !== undefined) document.dispatchEvent(new CustomEvent("private-voip:arrived"));
    });
  }
  $("push-on").addEventListener("click", () => act(turnOn, true));
  $("push-off").addEventListener("click", () => act(turnOff, true));
})();
`;
