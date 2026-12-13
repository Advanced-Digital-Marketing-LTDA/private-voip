import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { formParams, isSignedByTwilio, parseSignatureSettings } from "../src/twilioSignature.js";
import { rng, sign } from "./helpers.js";

const key = { sid: "HKspikekey", secret: "shared-secret-value" };
const settings = `key=${key.sid},algorithm=HMAC_SHA256`;
const url = "https://calls.test/twilio/voice/incoming";
const params = { AccountSid: "AC1", CallSid: "CA1", From: "+15550001111", To: "+14632989623", Direction: "inbound" };

test("accepts a request signed with our shared key and HMAC_SHA256", () => {
  assert.equal(isSignedByTwilio(key, sign(key.secret, url, params), settings, url, params), true);
});

test("refuses any changed part of a signed request", () => {
  const signature = sign(key.secret, url, params);
  assert.equal(isSignedByTwilio(key, signature, settings, url, { ...params, From: "+15550002222" }), false);
  assert.equal(isSignedByTwilio(key, signature, settings, url, { ...params, Extra: "1" }), false);
  assert.equal(isSignedByTwilio(key, signature, settings, `${url}?x=1`, params), false);
  assert.equal(isSignedByTwilio(key, signature, settings, "https://other.test/twilio/voice/incoming", params), false);
  assert.equal(isSignedByTwilio(key, `${signature.slice(0, -2)}AA`, settings, url, params), false);
});

test("refuses other keys, other algorithms and missing headers", () => {
  const signature = sign(key.secret, url, params);
  assert.equal(isSignedByTwilio(key, signature, "key=HKother,algorithm=HMAC_SHA256", url, params), false);
  assert.equal(isSignedByTwilio(key, signature, `key=${key.sid},algorithm=HMAC_SHA1`, url, params), false);
  assert.equal(isSignedByTwilio(key, signature, undefined, url, params), false);
  assert.equal(isSignedByTwilio(key, undefined, settings, url, params), false);
  assert.equal(isSignedByTwilio(key, "", settings, url, params), false);
  assert.equal(isSignedByTwilio({ sid: key.sid, secret: "wrong" }, signature, settings, url, params), false);
});

test("an auth-token style SHA1 signature is refused even when the settings header claims our key", () => {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k as keyof typeof params], url);
  const signature = createHmac("sha1", key.secret).update(data).digest("base64");
  assert.equal(isSignedByTwilio(key, signature, settings, url, params), false);
});

test("property: random params verify when signed and fail after any one-character change", () => {
  const random = rng(42);
  const alphabet = "abcXYZ019+ :/=&?%é";
  const pick = (n: number) => Array.from({ length: n }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
  for (let run = 0; run < 300; run++) {
    const p: Record<string, string> = {};
    const count = 1 + Math.floor(random() * 6);
    for (let i = 0; i < count; i++) {
      p[`K${i}${pick(3).replace(/[^A-Za-z0-9]/g, "")}`] = pick(Math.floor(random() * 12));
    }
    const signature = sign(key.secret, url, p);
    assert.equal(isSignedByTwilio(key, signature, settings, url, p), true);
    const names = Object.keys(p);
    const name = names[Math.floor(random() * names.length)] as string;
    const changed = { ...p, [name]: `${p[name]}~` };
    assert.equal(isSignedByTwilio(key, signature, settings, url, changed), false);
  }
});

test("settings header parsing rejects malformed and duplicated fields", () => {
  assert.deepEqual(parseSignatureSettings("key=HK1,algorithm=HMAC_SHA256"), { key: "HK1", algorithm: "HMAC_SHA256" });
  assert.equal(parseSignatureSettings("key=HK1"), null);
  assert.equal(parseSignatureSettings("key=HK1,key=HK2,algorithm=HMAC_SHA256"), null);
  assert.equal(parseSignatureSettings("garbage"), null);
  assert.equal(parseSignatureSettings("key=,algorithm=HMAC_SHA256"), null);
});

test("form parsing keeps repeated names as lists", () => {
  assert.deepEqual(formParams("a=1&b=2&a=3"), { a: ["1", "3"], b: "2" });
  assert.deepEqual(formParams("From=%2B1555&To=%2B1463"), { From: "+1555", To: "+1463" });
});
