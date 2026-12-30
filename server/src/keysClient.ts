// The page side of device keys, served as /keys.js. WebCrypto only, no third-party code.
//
// Each browser makes a device key pair whose private half can't be exported, kept in
// IndexedDB. The first device also makes the account key pair and the recovery key; the
// account private key leaves that page only sealed to a device key or wrapped with the
// recovery key. Sealed boxes match src/sealed.ts byte for byte.
//
// The crypto and the steps (window.PrivateVoipKeys) take the API and the key store as
// arguments, so the tests run this same script in node:vm against a real server.

import { LOCKED_CHECK } from "./pages.js";

export const KEYS_SCRIPT = `"use strict";
(() => {
  const subtle = crypto.subtle;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const ECDH = { name: "ECDH", namedCurve: "P-256" };
  const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const RECOVERY_BYTES = 32;
  const RECOVERY_CHARS = 53; // 32 key bytes and 1 check byte, 5 bits a character

  function b64url(buf) {
    const b = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  }

  function unb64url(text) {
    const s = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((text.length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  }

  function concat(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  const info = (purpose) => enc.encode("private-voip/v1/" + purpose);
  const sha256 = async (bytes) => new Uint8Array(await subtle.digest("SHA-256", bytes));

  function hkdfKey(ikm) {
    return subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey", "deriveBits"]);
  }

  async function aesKey(ikm, salt, purpose) {
    return subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: info(purpose) },
      await hkdfKey(ikm),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }

  /** Seals bytes to a raw P-256 public key; see src/sealed.ts for the format. */
  async function seal(recipientRaw, plaintext, purpose, aad) {
    const recipient = await subtle.importKey("raw", recipientRaw, ECDH, false, []);
    const eph = await subtle.generateKey(ECDH, false, ["deriveBits"]);
    const ephRaw = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));
    const secret = await subtle.deriveBits({ name: "ECDH", public: recipient }, eph.privateKey, 256);
    const key = await aesKey(secret, concat(ephRaw, recipientRaw), purpose);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, plaintext));
    return concat(Uint8Array.of(1), ephRaw, iv, body);
  }

  /** Opens a box sealed to (privateKey, ownRaw). Throws if anything doesn't match. */
  async function open(privateKey, ownRaw, box, purpose, aad) {
    if (box.length < 1 + 65 + 12 + 16 || box[0] !== 1) throw new Error("not a sealed box");
    const ephRaw = box.slice(1, 66);
    const eph = await subtle.importKey("raw", ephRaw, ECDH, false, []);
    const secret = await subtle.deriveBits({ name: "ECDH", public: eph }, privateKey, 256);
    const key = await aesKey(secret, concat(ephRaw, ownRaw), purpose);
    return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: box.slice(66, 78), additionalData: aad }, key, box.slice(78)));
  }

  /** Eight characters both devices show for one device key; matches deviceCode() on the server. */
  async function deviceCode(publicRaw) {
    const h = await sha256(publicRaw);
    let value = 0;
    for (let i = 0; i < 5; i++) value = value * 256 + h[i];
    let code = "";
    for (let i = 7; i >= 0; i--) code += BASE32[Math.floor(value / 2 ** (i * 5)) % 32];
    return code.slice(0, 4) + "-" + code.slice(4);
  }

  // The recovery key as text: 53 characters in groups of four, with a check byte so a typo
  // is caught before anything else happens.
  // CRC-8 (polynomial 0x07) as the check byte. Unlike a byte of a hash, which misses 1 typo
  // in 256, it catches every error of up to 8 bits in a row, so one mistyped character
  // (5 bits) is always caught.
  function crc8(bytes) {
    let c = 0;
    for (const b of bytes) {
      c ^= b;
      for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 255 : (c << 1) & 255;
    }
    return c;
  }

  async function recoveryText(key) {
    const bytes = concat(key, Uint8Array.of(crc8(key)));
    let bits = 0, n = 0, out = "";
    for (const b of bytes) {
      bits = (bits << 8) | b; n += 8;
      while (n >= 5) { out += BASE32[(bits >> (n - 5)) & 31]; n -= 5; }
      bits &= (1 << n) - 1;
    }
    if (n > 0) out += BASE32[(bits << (5 - n)) & 31];
    return out.match(/.{1,4}/g).join("-");
  }

  async function parseRecovery(text) {
    const chars = String(text).toUpperCase().replaceAll("O", "0").replaceAll("I", "1").replaceAll("L", "1").replace(/[^0-9A-Z]/g, "");
    const bad = new Error("That isn't a complete recovery key; check it and try again.");
    if (chars.length !== RECOVERY_CHARS) throw bad;
    const bytes = [];
    let bits = 0, n = 0;
    for (const c of chars) {
      const v = BASE32.indexOf(c);
      if (v < 0) throw bad;
      bits = (bits << 5) | v; n += 5;
      if (n >= 8) { bytes.push((bits >> (n - 8)) & 255); n -= 8; bits &= (1 << n) - 1; }
    }
    if (bits !== 0) throw bad;
    const key = Uint8Array.from(bytes.slice(0, RECOVERY_BYTES));
    if (crc8(key) !== bytes[RECOVERY_BYTES]) throw bad;
    return key;
  }

  async function recoveryVerifier(key) {
    const bits = await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: info("recovery-verifier") }, await hkdfKey(key), 256);
    return new Uint8Array(bits);
  }

  async function wrapWithRecovery(key, pkcs8, accountRaw) {
    const k = await aesKey(key, new Uint8Array(0), "recovery-wrap");
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: accountRaw }, k, pkcs8));
    return concat(Uint8Array.of(1), iv, body);
  }

  async function unwrapWithRecovery(key, wrap, accountRaw) {
    if (wrap[0] !== 1) throw new Error("unknown recovery wrap");
    const k = await aesKey(key, new Uint8Array(0), "recovery-wrap");
    try {
      return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: wrap.slice(1, 13), additionalData: accountRaw }, k, wrap.slice(13)));
    } catch {
      throw new Error("That recovery key doesn't match this account.");
    }
  }

  async function newDeviceKey() {
    const pair = await subtle.generateKey(ECDH, false, ["deriveBits"]);
    return { privateKey: pair.privateKey, publicRaw: new Uint8Array(await subtle.exportKey("raw", pair.publicKey)) };
  }

  /** The page's device key (made on first use), with this session tied to it. */
  async function loadDevice(api, store, label) {
    let device = await store.get();
    if (device === undefined) {
      device = await newDeviceKey();
      await store.put(device);
    }
    let state = await api.get("/api/keys");
    const mine = b64url(device.publicRaw);
    if (state.setUp && (state.device === null || state.device.publicKey !== mine)) {
      const hello = await api.post("/api/devices/hello", { publicKey: mine, label });
      if (hello.prove !== undefined) {
        const p = hello.prove;
        const token = await open(device.privateKey, device.publicRaw, unb64url(p.sealedToken), "device-proof", enc.encode(p.deviceId));
        await api.post("/api/devices/prove", { deviceId: p.deviceId, token: dec.decode(token), ticket: p.ticket });
      }
      state = await api.get("/api/keys");
    }
    return { device, state, code: await deviceCode(device.publicRaw) };
  }

  /** Makes the account key and the recovery key. Nothing is sent until finishSetup. */
  async function startSetup(device) {
    const account = await subtle.generateKey(ECDH, true, ["deriveBits"]);
    const accountRaw = new Uint8Array(await subtle.exportKey("raw", account.publicKey));
    const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", account.privateKey));
    const recovery = crypto.getRandomValues(new Uint8Array(RECOVERY_BYTES));
    const payload = {
      accountPublicKey: b64url(accountRaw),
      devicePublicKey: b64url(device.publicRaw),
      wrappedAccountKey: b64url(await seal(device.publicRaw, pkcs8, "account-key", device.publicRaw)),
      recoveryWrap: b64url(await wrapWithRecovery(recovery, pkcs8, accountRaw)),
      recoveryVerifier: b64url(await recoveryVerifier(recovery)),
    };
    pkcs8.fill(0);
    return { recoveryText: await recoveryText(recovery), payload };
  }

  /** Sends the setup once the recovery key has been typed or pasted back. */
  async function finishSetup(api, started, typed, label) {
    const again = await recoveryText(await parseRecovery(typed));
    if (again !== started.recoveryText) throw new Error("That doesn't match the recovery key shown; check it and try again.");
    await api.post("/api/keys/setup", { ...started.payload, label });
  }

  async function accountPkcs8(device, state) {
    if (state.device === null || state.device.wrappedAccountKey === null) throw new Error("This device isn't approved yet.");
    return open(device.privateKey, device.publicRaw, unb64url(state.device.wrappedAccountKey), "account-key", device.publicRaw);
  }

  /** The account private key for reading history; can't be exported from the page. */
  async function accountKey(device, state) {
    const pkcs8 = await accountPkcs8(device, state);
    try {
      return await subtle.importKey("pkcs8", pkcs8, ECDH, false, ["deriveBits"]);
    } finally {
      pkcs8.fill(0);
    }
  }

  /** Gives a pending device its copy of the account key. */
  async function approve(api, device, state, target) {
    const targetRaw = unb64url(target.publicKey);
    const pkcs8 = await accountPkcs8(device, state);
    try {
      const wrapped = await seal(targetRaw, pkcs8, "account-key", targetRaw);
      await api.post("/api/devices/approve", { deviceId: target.id, wrappedAccountKey: b64url(wrapped) });
    } finally {
      pkcs8.fill(0);
    }
  }

  /** Approves this pending device with the recovery key. */
  async function recover(api, device, state, typed) {
    const key = await parseRecovery(typed);
    const pkcs8 = await unwrapWithRecovery(key, unb64url(state.recoveryWrap), unb64url(state.accountPublicKey));
    try {
      await api.post("/api/devices/recover", {
        recoveryVerifier: b64url(await recoveryVerifier(key)),
        wrappedAccountKey: b64url(await seal(device.publicRaw, pkcs8, "account-key", device.publicRaw)),
      });
    } finally {
      pkcs8.fill(0);
      key.fill(0);
    }
  }

  /** Opens a text the server sealed to the account key. */
  function openMessage(key, state, box, aad) {
    return open(key, unb64url(state.accountPublicKey), box, "message", aad);
  }

  /** Opens a file of a text the server sealed to the account key. */
  function openMedia(key, state, box, aad) {
    return open(key, unb64url(state.accountPublicKey), box, "media", aad);
  }

  const api = { b64url, unb64url, seal, open, deviceCode, recoveryText, parseRecovery, newDeviceKey, loadDevice, startSetup, finishSetup, accountKey, approve, recover, openMessage, openMedia };
  globalThis.PrivateVoipKeys = Object.freeze(api);

  if (typeof document === "undefined" || document.body.dataset.page !== "home") return;

  // ---- The home page ----
  const $ = (id) => document.getElementById(id);
  const show = (id, on) => { $(id).hidden = !on; };
  const say = (text) => { $("keys-error").textContent = text; };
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
    if (!res.ok) throw new Error(data.error ?? "Request failed (" + res.status + ")");
    return data;
  }
  const http = { get: (path) => call("GET", path), post: (path, body) => call("POST", path, body ?? {}) };

  const store = {
    db: () => new Promise((resolve, reject) => {
      const req = indexedDB.open("private-voip-keys", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("device");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }),
    async run(mode, work) {
      const db = await this.db();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("device", mode);
        const req = work(tx.objectStore("device"));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
      });
    },
    get() { return this.run("readonly", (s) => s.get("current")); },
    put(device) { return this.run("readwrite", (s) => s.put(device, "current")); },
  };

  const label = () => (navigator.userAgentData?.platform || "Browser") + " added " + new Date().toISOString().slice(0, 10);
  let started = null;
  let announced = false;

  async function render() {
    for (const id of ["keys-setup", "keys-recovery", "keys-pending", "keys-approved"]) show(id, false);
    const { device, state, code } = await PrivateVoipKeys.loadDevice(http, store, label());
    if (!state.setUp) {
      $("keys-status").textContent = "Encryption isn't set up yet. This device will be the first one.";
      show("keys-setup", true);
      return { device, state };
    }
    $("my-code").textContent = code;
    if (state.device === null || state.device.status !== "approved") {
      $("keys-status").textContent = "This device can't read your history yet.";
      show("keys-pending", true);
      return { device, state };
    }
    $("keys-status").textContent = "This device can read your history.";
    const list = $("pending-list");
    list.replaceChildren();
    const devices = await http.get("/api/devices");
    for (const d of devices.filter((x) => x.status === "pending")) {
      const item = document.createElement("li");
      const theirCode = await PrivateVoipKeys.deviceCode(PrivateVoipKeys.unb64url(d.publicKey));
      item.append(d.label + ", code " + theirCode + " ");
      const yes = document.createElement("button");
      yes.type = "button";
      yes.textContent = "Approve";
      yes.addEventListener("click", () => act(async () => {
        if (!confirm("Approve only if the other device shows the code " + theirCode + ". Approve it?")) return;
        await PrivateVoipKeys.approve(http, device, state, d);
      }));
      const no = document.createElement("button");
      no.type = "button";
      no.textContent = "Reject";
      no.addEventListener("click", () => act(() => http.post("/api/devices/reject", { deviceId: d.id })));
      item.append(yes, " ", no);
      list.append(item);
    }
    if (list.children.length === 0) list.append("No devices are waiting.");
    show("keys-approved", true);
    // messages.js opens the history once this device can read it.
    if (!announced) {
      announced = true;
      document.dispatchEvent(new CustomEvent("private-voip:approved", { detail: { device, state } }));
    }
    return { device, state };
  }

  let current = null;
  async function act(step, rerender = true) {
    say("");
    for (const b of document.querySelectorAll("#keys button")) b.disabled = true;
    try {
      await step();
      if (rerender) current = await render();
    } catch (err) {
      say(err.message);
    } finally {
      for (const b of document.querySelectorAll("#keys button")) b.disabled = false;
    }
  }

  $("setup-start").addEventListener("click", () => act(async () => {
    started = await PrivateVoipKeys.startSetup(current.device);
    $("recovery-text").textContent = started.recoveryText;
    show("keys-setup", false);
    show("keys-recovery", true);
  }, false));
  $("setup-finish").addEventListener("click", () => act(async () => {
    await PrivateVoipKeys.finishSetup(http, started, $("recovery-confirm").value, label());
    started = null;
    $("recovery-text").textContent = "";
    $("recovery-confirm").value = "";
  }));
  $("recover-go").addEventListener("click", () => act(async () => {
    await PrivateVoipKeys.recover(http, current.device, current.state, $("recovery-input").value);
    $("recovery-input").value = "";
  }));
  $("pending-refresh").addEventListener("click", () => act(async () => {}));

  // Start once every deferred script has run, so messages.js is already listening for
  // "private-voip:approved" however late it finished downloading.
  document.addEventListener("DOMContentLoaded", () => act(async () => {}));
})();
`;
