import assert from "node:assert/strict";
import { createECDH, createHmac } from "node:crypto";
import * as fc from "fast-check";
import { test } from "vitest";
import { cleanLabel, hashToken, newToken } from "../src/auth.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { deviceCode } from "../src/devices.js";
import { isBox, open, seal, type Purpose } from "../src/sealed.js";
import { E164, mediaPlaintext } from "../src/texts.js";
import { expectedSignature, signatureProblem } from "../src/twilio.js";
import { accessToken, outboundTwiml, TOKEN_TTL_SECONDS } from "../src/voice.js";
import { TWILIO, VOICE } from "./helpers/twilio.js";

// Webhook form fields: names and values of any text, some names repeated.
const fields = fc.array(fc.tuple(fc.string({ minLength: 1, maxLength: 12 }), fc.string({ maxLength: 20 })), { maxLength: 8 });
const url = fc.webUrl({ withQueryParameters: true });
const headersFor = (signature: string) => ({
  "x-twilio-webhooks-signature-settings": `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256`,
  "x-twilio-signature": signature,
});

test("a webhook signature doesn't depend on the order Twilio sends its fields in", async () => {
  await fc.assert(
    fc.property(url, fields.chain((p) => fc.tuple(fc.constant(p), fc.shuffledSubarray(p, { minLength: p.length, maxLength: p.length }))), (u, [pairs, shuffled]) => {
      assert.equal(expectedSignature("k", u, new URLSearchParams(pairs)), expectedSignature("k", u, new URLSearchParams(shuffled)));
    }),
  );
});

test("a webhook signed with the shared key is accepted, and any change to its URL, fields or signature is refused", async () => {
  await fc.assert(
    fc.property(url, fields, fc.string({ minLength: 1, maxLength: 5 }), (u, pairs, extra) => {
      const params = new URLSearchParams(pairs);
      const signature = expectedSignature(TWILIO.webhookKeySecret, u, params);
      assert.equal(signatureProblem(TWILIO, u, params, headersFor(signature)), null);
      assert.notEqual(signatureProblem(TWILIO, u + extra, params, headersFor(signature)), null);
      const more = new URLSearchParams(pairs);
      more.append("Extra", extra);
      assert.notEqual(signatureProblem(TWILIO, u, more, headersFor(signature)), null);
      const flipped = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
      assert.notEqual(signatureProblem(TWILIO, u, params, headersFor(flipped)), null);
      assert.notEqual(signatureProblem(TWILIO, u, params, headersFor(expectedSignature("another secret", u, params))), null);
    }),
  );
});

test("E.164 accepts + and 7 to 15 digits not starting with 0, and nothing else", async () => {
  const digits = (min: number, max: number) => fc.array(fc.integer({ min: 0, max: 9 }), { minLength: min, maxLength: max }).map((d) => d.join(""));
  await fc.assert(fc.property(fc.integer({ min: 1, max: 9 }), digits(6, 14), (first, rest) => assert.ok(E164.test(`+${first}${rest}`))));
  await fc.assert(fc.property(digits(0, 5), (rest) => assert.ok(!E164.test(`+1${rest}`))));
  await fc.assert(fc.property(digits(15, 20), (rest) => assert.ok(!E164.test(`+1${rest}`))));
  await fc.assert(fc.property(digits(6, 14), (rest) => assert.ok(!E164.test(`+0${rest}`) && !E164.test(`1${rest}`))));
  await fc.assert(
    fc.property(digits(6, 13), fc.constantFrom(" ", "-", "a", "+", "\n"), fc.nat(), (rest, bad, at) => {
      const i = at % (rest.length + 1);
      assert.ok(!E164.test(`+1${rest.slice(0, i)}${bad}${rest.slice(i)}`));
    }),
  );
});

const purposes = fc.constantFrom<Purpose>("account-key", "message", "media", "device-proof");

test("a sealed box opens only with its key, purpose and associated data, to exactly what was sealed", async () => {
  await fc.assert(
    fc.property(fc.uint8Array({ maxLength: 300 }), fc.uint8Array({ maxLength: 40 }), purposes, purposes, (plaintext, aad, purpose, other) => {
      const me = createECDH("prime256v1");
      me.generateKeys();
      const box = seal(me.getPublicKey(), plaintext, purpose, aad);
      assert.ok(isBox(box));
      assert.deepEqual(open(me.getPrivateKey(), box, purpose, aad), Buffer.from(plaintext));
      if (other !== purpose) assert.throws(() => open(me.getPrivateKey(), box, other, aad));
      assert.throws(() => open(me.getPrivateKey(), box, purpose, Buffer.concat([aad, Buffer.of(0)])));
      const someoneElse = createECDH("prime256v1");
      someoneElse.generateKeys();
      assert.throws(() => open(someoneElse.getPrivateKey(), box, purpose, aad));
    }),
    { numRuns: 50 },
  );
});

test("flipping any bit of a sealed box makes it fail to open", async () => {
  await fc.assert(
    fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), fc.nat(), fc.integer({ min: 0, max: 7 }), (plaintext, at, bit) => {
      const me = createECDH("prime256v1");
      me.generateKeys();
      const box = seal(me.getPublicKey(), plaintext, "message", Buffer.of());
      const i = at % box.length;
      box[i] = box[i]! ^ (1 << bit);
      assert.throws(() => open(me.getPrivateKey(), box, "message", Buffer.of()));
    }),
    { numRuns: 50 },
  );
});

test("a device code is eight Crockford base32 characters in two groups, the same for the same key and different for another", async () => {
  const key = fc.uint8Array({ minLength: 65, maxLength: 65 });
  await fc.assert(
    fc.property(key, key, (a, b) => {
      const code = deviceCode(a);
      assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      assert.equal(deviceCode(Uint8Array.from(a)), code);
      // 40 bits of SHA-256: two different keys share a code about once in 10^12 pairs.
      if (!Buffer.from(a).equals(b)) assert.notEqual(deviceCode(b), code);
    }),
  );
});

// Tokens as newToken() makes them: 32 random bytes in base64url.
const token = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => Buffer.from(b).toString("base64url"));

test("newToken() makes well-formed tokens", () => {
  assert.notEqual(hashToken(newToken()), null);
});

test("only a well-formed token hashes, and two different tokens never share a hash", async () => {
  await fc.assert(
    fc.property(token, token, (a, b) => {
      assert.equal(hashToken(a)?.length, 32);
      assert.ok(a === b || !hashToken(a)!.equals(hashToken(b)!));
    }),
  );
  await fc.assert(fc.property(fc.string(), (s) => assert.equal(hashToken(s) === null, !/^[A-Za-z0-9_-]{43}$/.test(s))));
  await fc.assert(fc.property(fc.anything().filter((v) => typeof v !== "string"), (v) => assert.equal(hashToken(v), null)));
});

test("a passkey label has no control characters, no outer spaces, at most 60 characters, and is never empty", async () => {
  // Spaces, emoji and control characters around the 60-character cut, where trimming and cutting meet.
  const nearCut = fc.string({ minLength: 55, maxLength: 70, unit: fc.constantFrom("a", " ", "\u{1F600}", "\u0007") });
  await fc.assert(
    fc.property(fc.oneof(nearCut, fc.string({ maxLength: 120, unit: "binary" }), fc.anything()), (label) => {
      const clean = cleanLabel(label, "fallback");
      assert.ok(!/\p{C}/u.test(clean));
      assert.equal(clean, clean.trim());
      assert.ok(clean.length > 0 && clean.length <= 60);
      if (typeof label === "string" && label.replace(/\p{C}/gu, "").trim() === "") assert.equal(clean, "fallback");
    }),
  );
});

test("a file's plaintext is its type's length, the type, then the file, for types of 1 to 255 characters only", async () => {
  const type = fc.string({ minLength: 1, maxLength: 255, unit: fc.integer({ min: 0x21, max: 0x7e }).map((c) => String.fromCharCode(c)) });
  await fc.assert(
    fc.property(type, fc.uint8Array({ maxLength: 200 }), (t, data) => {
      const plain = mediaPlaintext(t, Buffer.from(data));
      assert.equal(plain[0], t.length);
      assert.equal(plain.subarray(1, 1 + t.length).toString("ascii"), t);
      assert.deepEqual(plain.subarray(1 + t.length), Buffer.from(data));
    }),
  );
  assert.throws(() => mediaPlaintext("", Buffer.of()));
  assert.throws(() => mediaPlaintext("a".repeat(256), Buffer.of()));
});

test("every calling pass verifies with the voice key, lasts an hour from its issue time and is unique", async () => {
  await fc.assert(
    fc.property(fc.date({ min: new Date("2000-01-01"), max: new Date("2100-01-01"), noInvalidDate: true }), (now) => {
      const token = accessToken(TWILIO, VOICE, now);
      const [h, p, s] = token.split(".") as [string, string, string];
      assert.equal(createHmac("sha256", VOICE.keySecret).update(`${h}.${p}`).digest("base64url"), s);
      const payload = JSON.parse(Buffer.from(p, "base64url").toString()) as { iat: number; exp: number };
      assert.equal(payload.iat, Math.floor(now.getTime() / 1000));
      assert.equal(payload.exp - payload.iat, TOKEN_TTL_SECONDS);
      assert.notEqual(accessToken(TWILIO, VOICE, now), token);
    }),
  );
});

test("calling instructions carry any number text as exactly that text, never as markup", async () => {
  const decode = (x: string) => x.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
  await fc.assert(
    fc.property(fc.string({ unit: "binary" }), fc.string({ unit: "binary" }), (callerId, to) => {
      const m = /^<\?xml version="1.0" encoding="UTF-8"\?><Response><Dial callerId="([^"<>]*)" answerOnBridge="true"><Number>([^<>"]*)<\/Number><\/Dial><\/Response>$/.exec(
        outboundTwiml(callerId, to),
      );
      assert.ok(m);
      assert.equal(decode(m[1]!), callerId);
      assert.equal(decode(m[2]!), to);
      assert.ok(!/&(?!#\d+;)/.test(m[1]! + m[2]!));
    }),
  );
});

test("a signing certificate is accepted exactly when it is 32 bytes as keytool prints them", async () => {
  const start = (cert: string) =>
    loadConfig({ PORT: "3000", DATABASE_URL: "postgres://u:p@db/voip", APP_ORIGIN: "https://phone.example.com", ANDROID_CERT_SHA256: cert, NTFY_BASE_URL: "https://ntfy.example.com" }).androidCert;
  const keytool = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(":");
  const ascii = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));
  await fc.assert(fc.property(fc.string(), (s) => assert.throws(() => start(s), ConfigError)));
  await fc.assert(
    fc.property(fc.uint8Array({ minLength: 40, maxLength: 40 }), fc.nat(94), (bytes, at) => {
      const cert = keytool(bytes.slice(0, 32));
      assert.equal(start(cert), cert);
      for (let length = 1; length <= bytes.length; length++) {
        if (length !== 32) assert.throws(() => start(keytool(bytes.slice(0, length))), ConfigError, `${length} bytes`);
      }
      for (const char of ascii) {
        if (at % 3 === 2 ? char === ":" : "0123456789ABCDEF".includes(char)) continue;
        assert.throws(() => start(cert.slice(0, at) + char + cert.slice(at + 1)), ConfigError, `${JSON.stringify(char)} at ${at}`);
      }
    }),
  );
});
