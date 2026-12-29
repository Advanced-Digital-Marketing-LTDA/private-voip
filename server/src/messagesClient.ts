// The page side of texts, served as /messages.js after /keys.js. WebCrypto only, no
// third-party code.
//
// The server hands out texts still sealed; this script opens them with the account key
// (window.PrivateVoipKeys), groups them into conversations and sends new texts. Text from
// a message is only ever set with textContent, never parsed as HTML.
//
// A picture message's files are fetched one by one, still sealed, and opened here too.
// Only plain raster pictures are shown inline; anything else (SVG and HTML included) is
// offered as a download of opaque bytes, so a file can never run as a page of this app.
//
// The steps (window.PrivateVoipMessages) take the API, the keys script and the key as
// arguments, so the tests run this same script in node:vm against a real server.

import { LOCKED_CHECK } from "./pages.js";

export const MESSAGES_SCRIPT = `"use strict";
(() => {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const E164 = /^\\+[1-9]\\d{6,14}$/;
  const MAX_BODY_CHARS = 1600;
  const MAX_FILES = 10;
  const MAX_FILES_BYTES = 5 * 1024 * 1024;
  const SENDABLE_TYPES = ["image/jpeg", "image/png", "image/gif"];
  const INLINE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"];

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

  /** Throws unless these files ({ contentType, size }) fit Twilio's MMS limits. */
  function checkFiles(files) {
    if (files.length > MAX_FILES) throw new Error("Attach at most " + MAX_FILES + " pictures.");
    if (files.some((f) => !SENDABLE_TYPES.includes(f.contentType))) throw new Error("Only JPEG, PNG and GIF pictures can be sent.");
    if (files.reduce((n, f) => n + f.size, 0) > MAX_FILES_BYTES) throw new Error("Pictures may be 5 MB in all.");
  }

  /** Files are { contentType, data: Uint8Array }: JPEG, PNG or GIF, 10 at most, 5 MB in all. */
  async function send(api, to, body, files = []) {
    const number = normalizeNumber(to);
    if ([...body].length > MAX_BODY_CHARS || (files.length === 0 && body.trim() === "")) {
      throw new Error("The message must have 1 to " + MAX_BODY_CHARS + " characters, or a picture.");
    }
    checkFiles(files.map((f) => ({ contentType: f.contentType, size: f.data.length })));
    const request = { to: number, body };
    if (files.length > 0) request.media = files.map((f) => ({ contentType: f.contentType, data: PrivateVoipKeys.b64url(f.data) }));
    return api.post("/api/messages/send", request);
  }

  /**
   * File n of a text, opened: { contentType, data }. Null while the server hasn't stored
   * it yet (an inbound file still being fetched from Twilio).
   */
  async function loadMedia(api, keys, key, state, sid, n) {
    let page;
    try {
      page = await api.get("/api/media?sid=" + encodeURIComponent(sid) + "&n=" + n);
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
    const plain = await keys.openMedia(key, state, keys.unb64url(page.sealed), enc.encode(sid + "|" + n));
    const typeLength = plain[0];
    const contentType = dec.decode(plain.subarray(1, 1 + typeLength));
    return { contentType, data: plain.subarray(1 + typeLength) };
  }

  /** Whether a file's content type may be shown as a picture; anything else is a download. */
  const showsInline = (contentType) => INLINE_TYPES.includes(contentType);

  globalThis.PrivateVoipMessages = Object.freeze({ loadHistory, conversations, normalizeNumber, send, loadMedia, showsInline });

  if (typeof document === "undefined" || document.body.dataset.page !== "home") return;

  // ---- The home page ----
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $("messages-status").textContent = text; };
${LOCKED_CHECK}
  async function call(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    leaveIfLocked(res, data);
    if (!res.ok) throw Object.assign(new Error(data.error ?? "Request failed (" + res.status + ")"), { status: res.status });
    return data;
  }
  const http = { get: (path) => call("GET", path), post: (path, body) => call("POST", path, body) };

  let key = null;
  let state = null;
  let open = null;
  let convos = [];
  /**
   * Opened files as object URLs, by "<sid>|<n>", oldest first. A file is fetched and opened
   * only when its place in the thread scrolls near the screen; at most MAX_OPEN_FILES stay
   * open, and opening another conversation revokes the rest, so decrypted files never pile
   * up in memory.
   */
  const fileUrls = new Map();
  const MAX_OPEN_FILES = 30;
  /** The thread's attachment places, by id, so an evicted file can load again when seen. */
  const slots = new Map();
  /** Ids of the places near the screen now; their files are never evicted. */
  const near = new Set();
  const observer = new IntersectionObserver((seen) => {
    for (const e of seen) {
      const id = e.target.dataset.sid + "|" + e.target.dataset.n;
      if (!e.isIntersecting) {
        near.delete(id);
        continue;
      }
      near.add(id);
      if (e.target.dataset.state === "waiting") loadSlot(e.target);
      else if (fileUrls.has(id)) touch(id);
    }
  }, { rootMargin: "400px 0px" });
  const EXTENSIONS = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp", "video/mp4": ".mp4", "audio/mpeg": ".mp3", "application/pdf": ".pdf", "text/vcard": ".vcf" };

  /** Files of the conversation on screen; a load that finishes for any other is dropped. */
  let shownFiles = new Set();

  function keepFilesOf(texts) {
    observer.disconnect();
    slots.clear();
    near.clear();
    shownFiles = new Set(texts.flatMap((t) => Array.from({ length: t.numMedia }, (_, n) => t.sid + "|" + n)));
    for (const [id, entry] of fileUrls) {
      if (!shownFiles.has(id)) {
        URL.revokeObjectURL(entry.url);
        fileUrls.delete(id);
      }
    }
  }

  /** Marks an open file as just seen, so eviction takes the file unseen for longest. */
  function touch(id) {
    const entry = fileUrls.get(id);
    fileUrls.delete(id);
    fileUrls.set(id, entry);
    return entry;
  }

  /** Loads in progress, by id, so showing a conversation twice never opens a file twice. */
  const loading = new Map();

  function fileUrl(sid, n) {
    const id = sid + "|" + n;
    if (fileUrls.has(id)) return Promise.resolve(touch(id));
    if (!loading.has(id)) loading.set(id, openFile(sid, n, id).finally(() => loading.delete(id)));
    return loading.get(id);
  }

  async function openFile(sid, n, id) {
    const file = await loadMedia(http, PrivateVoipKeys, key, state, sid, n);
    if (file === null) return null;
    // Another conversation opened while this file loaded: keep nothing of it.
    if (!shownFiles.has(id)) return { stale: true };
    // Anything not shown inline becomes opaque bytes, so the browser never renders it.
    const type = showsInline(file.contentType) ? file.contentType : "application/octet-stream";
    const entry = {
      url: URL.createObjectURL(new Blob([file.data], { type })),
      inline: type !== "application/octet-stream",
      extension: Object.hasOwn(EXTENSIONS, file.contentType) ? EXTENSIONS[file.contentType] : "",
    };
    fileUrls.set(id, entry);
    // Oldest first, but never one near the screen: when more than MAX_OPEN_FILES are in
    // view at once they all stay open, rather than evicting and reloading each other.
    for (const [oldId, old] of fileUrls) {
      if (fileUrls.size <= MAX_OPEN_FILES) break;
      if (near.has(oldId) || oldId === id) continue;
      URL.revokeObjectURL(old.url);
      fileUrls.delete(oldId);
      const slot = slots.get(oldId);
      if (slot !== undefined) {
        // Keep its height, so the thread below doesn't jump when it closes.
        slot.style.minHeight = slot.offsetHeight + "px";
        waitForSight(slot);
      }
    }
    return entry;
  }

  /** Shows a place for the file; it loads once it next comes near the screen. */
  function waitForSight(slot) {
    slot.dataset.state = "waiting";
    slot.setAttribute("aria-busy", "true");
    slot.textContent = "Attachment " + (Number(slot.dataset.n) + 1) + " opens when you scroll to it.";
  }

  function showFile(item, sid, n) {
    const slot = document.createElement("p");
    slot.dataset.sid = sid;
    slot.dataset.n = String(n);
    item.append(slot);
    slots.set(sid + "|" + n, slot);
    waitForSight(slot);
    observer.observe(slot);
  }

  function loadSlot(slot) {
    const sid = slot.dataset.sid;
    const n = Number(slot.dataset.n);
    slot.dataset.state = "loading";
    slot.textContent = "Opening attachment " + (n + 1) + "…";
    fileUrl(sid, n).then((file) => {
      if (file?.stale) return;
      // Evicted before it could be shown: wait to be seen again rather than show a revoked link.
      if (file !== null && !fileUrls.has(sid + "|" + n)) {
        waitForSight(slot);
        return;
      }
      slot.dataset.state = "done";
      slot.setAttribute("aria-busy", "false");
      if (file === null) {
        slot.textContent = "Attachment " + (n + 1) + " isn't downloaded from Twilio yet; press Refresh later.";
      } else if (file.inline) {
        const img = document.createElement("img");
        img.src = file.url;
        img.alt = "Picture " + (n + 1);
        img.style.maxWidth = "100%";
        slot.replaceChildren(img);
      } else {
        const link = document.createElement("a");
        link.href = file.url;
        link.download = "attachment-" + (n + 1) + file.extension;
        link.textContent = "Download attachment " + (n + 1);
        slot.replaceChildren(link);
      }
    }, (err) => {
      slot.dataset.state = "done";
      slot.setAttribute("aria-busy", "false");
      slot.textContent = "Attachment " + (n + 1) + " couldn't be opened: " + err.message;
    });
  }

  // fillRecipient: false keeps whatever is being typed in "To" (a refresh the person didn't ask for).
  function showThread(number, fillRecipient = true) {
    open = number;
    if (fillRecipient) $("send-to").value = number;
    const convo = convos.find((c) => c.number === number);
    keepFilesOf(convo?.texts ?? []);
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
      for (let n = 0; n < t.numMedia; n++) showFile(item, t.sid, n);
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
      const preview = last.body === "" && last.numMedia > 0 ? "Picture" : last.body.slice(0, 60);
      button.textContent = c.number + ": " + (last.direction === "outbound" ? "You: " : "") + preview;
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

  async function reload(fillRecipient = true) {
    convos = conversations(await loadHistory(http, PrivateVoipKeys, key, state));
    showList();
    if (open !== null) showThread(open, fillRecipient);
  }

  let busy = false;
  // A push that came in during another action; refreshed once that action ends.
  let arrivedWhileBusy = false;
  async function act(step) {
    busy = true;
    say("");
    for (const b of document.querySelectorAll("#messages button")) b.disabled = true;
    try {
      await step();
    } catch (err) {
      say(err.message);
    } finally {
      for (const b of document.querySelectorAll("#messages button")) b.disabled = false;
      busy = false;
    }
    if (arrivedWhileBusy) {
      arrivedWhileBusy = false;
      await act(() => reload(false));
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
  // push.js says a push came in while this tab is open. The refresh leaves the text being
  // written alone; during another action it runs once that action ends, since the action's
  // own reload may have read the history before the new text was stored.
  document.addEventListener("private-voip:arrived", () => {
    if (key === null) return;
    if (busy) arrivedWhileBusy = true;
    else act(() => reload(false));
  });
  $("send-form").addEventListener("submit", (event) => {
    event.preventDefault();
    act(async () => {
      const picked = [...$("send-files").files];
      // Checked by their sizes first, so a big selection is never read into memory.
      checkFiles(picked.map((f) => ({ contentType: f.type, size: f.size })));
      const files = await Promise.all(
        picked.map(async (f) => ({ contentType: f.type, data: new Uint8Array(await f.arrayBuffer()) })),
      );
      const sent = await send(http, $("send-to").value, $("send-body").value, files);
      $("send-body").value = "";
      $("send-files").value = "";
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
