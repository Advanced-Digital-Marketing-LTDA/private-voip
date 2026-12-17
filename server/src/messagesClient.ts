// The page side of texts, served as /messages.js after /keys.js. WebCrypto only, no
// third-party code.
//
// The server hands out texts still sealed; this script opens them with the account key
// (window.PrivateVoipKeys), groups them into conversations and sends new texts. Text from
// a message is only ever set with textContent, never parsed as HTML.
//
// The steps (window.PrivateVoipMessages) take the API, the keys script and the key as
// arguments, so the tests run this same script in node:vm against a real server.

export const MESSAGES_SCRIPT = `"use strict";
(() => {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const E164 = /^\\+[1-9]\\d{6,14}$/;
  const MAX_BODY_CHARS = 1600;

  /** Opens one sealed text; throws if it doesn't open or isn't what the server said it was. */
  async function openText(keys, key, state, m) {
    const plain = await keys.openMessage(key, state, keys.unb64url(m.sealed), enc.encode(m.sid + "|" + m.direction));
    const t = JSON.parse(dec.decode(plain));
    if (t.v !== 1 || t.sid !== m.sid) throw new Error("Text " + m.sid + " doesn't match what the server listed.");
    return { sid: m.sid, direction: m.direction, from: t.from, to: t.to, body: t.body, numMedia: t.numMedia, arrivedAt: m.arrivedAt };
  }

  /** Every stored text, opened, newest first. */
  async function loadHistory(api, keys, key, state) {
    const texts = [];
    let before = null;
    for (;;) {
      const page = await api.get("/api/messages" + (before === null ? "" : "?before=" + encodeURIComponent(before)));
      for (const m of page.messages) texts.push(await openText(keys, key, state, m));
      if (!page.more) return texts;
      before = page.messages[page.messages.length - 1].sid;
    }
  }

  /** Texts grouped by the other person's number; the latest conversation first, each oldest text first. */
  function conversations(texts) {
    const byNumber = new Map();
    for (const t of texts) {
      const number = t.direction === "inbound" ? t.from : t.to;
      const list = byNumber.get(number) ?? [];
      list.push(t);
      byNumber.set(number, list);
    }
    const order = (a, b) => (a.arrivedAt < b.arrivedAt ? -1 : a.arrivedAt > b.arrivedAt ? 1 : a.sid < b.sid ? -1 : 1);
    const result = [...byNumber].map(([number, list]) => ({ number, texts: list.sort(order) }));
    return result.sort((a, b) => -order(a.texts[a.texts.length - 1], b.texts[b.texts.length - 1]));
  }

  /** A number as typed ("+1 (555) 123-4567") in E.164 form; throws if it can't be one. */
  function normalizeNumber(typed) {
    const number = String(typed).replace(/[\\s().-]/g, "");
    if (!E164.test(number)) throw new Error("Enter the number with its country code, such as +15551234567.");
    return number;
  }

  async function send(api, to, body) {
    const number = normalizeNumber(to);
    if (body.trim() === "" || [...body].length > MAX_BODY_CHARS) throw new Error("The message must have 1 to " + MAX_BODY_CHARS + " characters.");
    return api.post("/api/messages/send", { to: number, body });
  }

  globalThis.PrivateVoipMessages = Object.freeze({ loadHistory, conversations, normalizeNumber, send });

  if (typeof document === "undefined" || document.body.dataset.page !== "home") return;

  // ---- The home page ----
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $("messages-status").textContent = text; };

  async function call(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "Request failed (" + res.status + ")");
    return data;
  }
  const http = { get: (path) => call("GET", path), post: (path, body) => call("POST", path, body) };

  let key = null;
  let state = null;
  let open = null;
  let convos = [];

  function showThread(number) {
    open = number;
    $("send-to").value = number;
    const convo = convos.find((c) => c.number === number);
    const thread = $("thread");
    thread.replaceChildren();
    const title = $("thread-title");
    title.textContent = number;
    title.hidden = false;
    for (const b of document.querySelectorAll("#convo-list button")) {
      if (b.dataset.number === number) b.setAttribute("aria-current", "true");
      else b.removeAttribute("aria-current");
    }
    for (const t of convo?.texts ?? []) {
      const item = document.createElement("li");
      item.className = t.direction;
      const when = document.createElement("small");
      when.textContent = (t.direction === "inbound" ? "Received " : "Sent ") + new Date(t.arrivedAt).toLocaleString();
      const text = document.createElement("p");
      text.textContent = t.body;
      // Set through the DOM, not a style attribute, so a strict CSP still allows it.
      text.style.overflowWrap = "anywhere";
      item.append(when, text);
      if (t.numMedia > 0) {
        const media = document.createElement("small");
        media.textContent = t.numMedia + " attachment(s) not shown yet";
        item.append(media);
      }
      thread.append(item);
    }
  }

  function showList() {
    const list = $("convo-list");
    list.replaceChildren();
    for (const c of convos) {
      const last = c.texts[c.texts.length - 1];
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = c.number + ": " + (last.direction === "outbound" ? "You: " : "") + last.body.slice(0, 60);
      button.dataset.number = c.number;
      button.addEventListener("click", () => {
        showThread(c.number);
        $("thread-title").focus();
      });
      item.append(button);
      list.append(item);
    }
    if (convos.length === 0) list.append("No texts yet.");
  }

  async function reload() {
    convos = conversations(await loadHistory(http, PrivateVoipKeys, key, state));
    showList();
    if (open !== null) showThread(open);
  }

  async function act(step) {
    say("");
    for (const b of document.querySelectorAll("#messages button")) b.disabled = true;
    try {
      await step();
    } catch (err) {
      say(err.message);
    } finally {
      for (const b of document.querySelectorAll("#messages button")) b.disabled = false;
    }
  }

  // keys.js says when this device can read history.
  document.addEventListener("private-voip:approved", (event) => act(async () => {
    state = event.detail.state;
    key = await PrivateVoipKeys.accountKey(event.detail.device, state);
    $("messages").hidden = false;
    await reload();
  }));

  $("messages-refresh").addEventListener("click", () => act(reload));
  $("send-form").addEventListener("submit", (event) => {
    event.preventDefault();
    act(async () => {
      const sent = await send(http, $("send-to").value, $("send-body").value);
      $("send-body").value = "";
      open = PrivateVoipMessages.normalizeNumber($("send-to").value);
      // The text is sent at this point; a failed reload must not read as a failed send.
      say("Sent (" + sent.sid + ").");
      try {
        await reload();
      } catch (err) {
        throw new Error("Sent (" + sent.sid + "), but the history couldn't be loaded: " + err.message);
      }
    });
  });
})();
`;
