import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "vitest";
import {
  deleteMedia,
  expectedSignature,
  type Fetch,
  fetchMedia,
  listMedia,
  listMessagesTo,
  MAX_MEDIA_BYTES,
  MAX_PAGES,
  messageStatus,
  SendError,
  sendText,
  signatureProblem,
} from "../src/twilio.js";
import { TWILIO } from "./helpers/twilio.js";

const API = "https://api.twilio.com";
const BASIC = `Basic ${Buffer.from(`${TWILIO.apiKeySid}:${TWILIO.apiKeySecret}`).toString("base64")}`;
const LIST = `/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json?`;
const MSG = `SM${"a".repeat(32)}`;
const MEDIA = `ME${"b".repeat(32)}`;
const URL_ = "https://phone.example.com/twilio/sms";

type Call = { url: string; method: string | undefined; headers: Record<string, string>; body: string | undefined };

/** Twilio stood in by a list of answers, one per call, recording each call. */
function twilio(...answers: Response[]) {
  const calls: Call[] = [];
  const fetchFn: Fetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const next = answers.shift();
    if (next === undefined) throw new Error(`unexpected Twilio call ${url}`);
    return next;
  };
  return { fetchFn, calls };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const message = (over: Record<string, unknown> = {}) => ({
  sid: MSG,
  from: "+15551230000",
  to: TWILIO.phoneNumber,
  body: "hi",
  num_media: "2",
  direction: "inbound",
  status: "received",
  date_sent: "Mon, 21 Dec 2026 10:00:00 +0000",
  ...over,
});

async function rejects(p: Promise<unknown>, message: string) {
  await assert.rejects(p, (err: Error) => {
    assert.equal(err.message, message);
    return true;
  });
}

async function all<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of gen) out.push(x);
  return out;
}

const signed = (params: URLSearchParams, settings: string) => ({
  "x-twilio-webhooks-signature-settings": settings,
  "x-twilio-signature": expectedSignature(TWILIO.webhookKeySecret, URL_, params),
});

test("field names sort by code unit, so upper case comes before lower case, and repeated values sort too", () => {
  const params = new URLSearchParams([
    ["b", "2"],
    ["B", "1"],
    ["a", "z"],
    ["a", "y"],
  ]);
  const want = createHmac("sha256", "k").update(`${URL_}B1ayazb2`).digest("base64");
  assert.equal(expectedSignature("k", URL_, params), want);
});

test("each way a webhook can be wrongly signed gets its own reason", () => {
  const params = new URLSearchParams({ Body: "x" });
  const good = `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256`;
  assert.equal(signatureProblem(TWILIO, URL_, params, signed(params, good)), null);
  assert.equal(signatureProblem(TWILIO, URL_, params, signed(params, ` key = ${TWILIO.webhookKeyId} , algorithm = HMAC_SHA256 `)), null);
  assert.equal(signatureProblem(TWILIO, URL_, params, signed(params, `junk,=x,key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256`)), null);
  assert.equal(signatureProblem(TWILIO, URL_, params, { "x-twilio-signature": "x" }), "not signed with a shared key");
  assert.equal(
    signatureProblem(TWILIO, URL_, params, { "x-twilio-webhooks-signature-settings": [good, good], "x-twilio-signature": "x" }),
    "not signed with a shared key",
  );
  assert.equal(signatureProblem(TWILIO, URL_, params, signed(params, "key=webhooks_sharedkey_OTHER,algorithm=HMAC_SHA256")), "signed with another key");
  assert.equal(signatureProblem(TWILIO, URL_, params, signed(params, `=${TWILIO.webhookKeyId},algorithm=HMAC_SHA256`)), "signed with another key");
  assert.equal(signatureProblem(TWILIO, URL_, params, signed(params, `key=${TWILIO.webhookKeyId},algorithm=HMAC_SHA1`)), "signed with another algorithm");
  assert.equal(signatureProblem(TWILIO, URL_, params, { "x-twilio-webhooks-signature-settings": good }), "no signature");
  assert.equal(signatureProblem(TWILIO, URL_, params, { "x-twilio-webhooks-signature-settings": good, "x-twilio-signature": "short" }), "signature doesn't match");
});

test("the catch-up lists texts to this number from the day of `since`, follows next pages and reads each field", async () => {
  const next = `${LIST}Page=1&PageToken=PA1`;
  const { fetchFn, calls } = twilio(
    json({ messages: [message()], next_page_uri: next }),
    json({ messages: [message({ num_media: undefined, body: 5, date_sent: "not a date" })], next_page_uri: "" }),
  );
  const listed = await all(listMessagesTo(TWILIO, new Date("2026-12-20T23:59:00Z"), fetchFn));
  assert.deepEqual(listed, [
    { sid: MSG, from: "+15551230000", to: TWILIO.phoneNumber, body: "hi", numMedia: 2, direction: "inbound", status: "received", dateSent: new Date("2026-12-21T10:00:00Z") },
    { sid: MSG, from: "+15551230000", to: TWILIO.phoneNumber, body: "", numMedia: 0, direction: "inbound", status: "received", dateSent: null },
  ]);
  assert.equal(calls[0]!.url, `${API}${LIST}To=%2B15005550006&DateSent%3E=2026-12-20&PageSize=100`);
  assert.equal(calls[1]!.url, API + next);
  for (const c of calls) assert.deepEqual(c.headers, { authorization: BASIC, accept: "application/json" });
});

test("a message count that isn't a whole number from 0 counts as no media, and a missing date as none", async () => {
  for (const [num_media, want] of [["-1", 0], ["1.5", 0], ["x", 0], [3, 3], ["0", 0]] as const) {
    const { fetchFn } = twilio(json({ messages: [message({ num_media, date_sent: 7 })], next_page_uri: null }));
    const [m] = await all(listMessagesTo(TWILIO, new Date(), fetchFn));
    assert.equal(m!.numMedia, want, String(num_media));
    assert.equal(m!.dateSent, null);
  }
});

test("a message the app can't read stops the catch-up", async () => {
  const bad = [null, 5, message({ sid: "SMshort" }), message({ sid: 1 }), message({ from: 1 }), message({ to: null }), message({ direction: 2 }), message({ status: undefined }), message({ sid: `x${MSG}` })];
  for (const raw of bad) {
    const { fetchFn } = twilio(json({ messages: [raw], next_page_uri: null }));
    await rejects(all(listMessagesTo(TWILIO, new Date(), fetchFn)), "Twilio's Messages list held a message this app can't read");
  }
  const mms = `MM${"c".repeat(32)}`;
  const { fetchFn } = twilio(json({ messages: [message({ sid: mms })] }));
  assert.equal((await all(listMessagesTo(TWILIO, new Date(), fetchFn)))[0]!.sid, mms);
});

test("the catch-up fails on any answer but 200, a list with no messages array, a foreign next page, or too many pages", async () => {
  await rejects(all(listMessagesTo(TWILIO, new Date(), twilio(json({}, 401)).fetchFn)), "Twilio answered 401 to the Messages list");
  await rejects(all(listMessagesTo(TWILIO, new Date(), twilio(json({ messages: {} })).fetchFn)), "Twilio's Messages list had no messages array");
  for (const next of ["https://evil.example.com/x", `/2010-04-01/Accounts/AC${"9".repeat(32)}/Messages.json?Page=1`]) {
    const { fetchFn, calls } = twilio(json({ messages: [], next_page_uri: next }));
    await rejects(all(listMessagesTo(TWILIO, new Date(), fetchFn)), "Twilio's next page link points somewhere unexpected");
    assert.equal(calls.length, 1);
  }
  const pages = Array.from({ length: MAX_PAGES }, () => json({ messages: [], next_page_uri: `${LIST}Page=n` }));
  const { fetchFn, calls } = twilio(...pages);
  await rejects(all(listMessagesTo(TWILIO, new Date(), fetchFn)), `Twilio listed more than ${MAX_PAGES} pages`);
  assert.equal(calls.length, MAX_PAGES);
  const last = Array.from({ length: MAX_PAGES - 1 }, () => json({ messages: [], next_page_uri: `${LIST}Page=n` }));
  assert.deepEqual(await all(listMessagesTo(TWILIO, new Date(), twilio(...last, json({ messages: [] })).fetchFn)), []);
});

test("a text is sent from this number with its body and each media URL, and Twilio's SID comes back", async () => {
  const { fetchFn, calls } = twilio(json({ sid: MSG }, 201));
  assert.equal(await sendText(TWILIO, "+15551230000", "hello", ["https://a/1", "https://a/2"], fetchFn), MSG);
  assert.equal(calls[0]!.url, `${API}/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json`);
  assert.equal(calls[0]!.method, "POST");
  assert.deepEqual(calls[0]!.headers, { authorization: BASIC, accept: "application/json", "content-type": "application/x-www-form-urlencoded" });
  assert.equal(calls[0]!.body, "From=%2B15005550006&To=%2B15551230000&Body=hello&MediaUrl=https%3A%2F%2Fa%2F1&MediaUrl=https%3A%2F%2Fa%2F2");
  const pictureOnly = twilio(json({ sid: MSG }, 201));
  await sendText(TWILIO, "+15551230000", "", ["https://a/1"], pictureOnly.fetchFn);
  assert.equal(pictureOnly.calls[0]!.body, "From=%2B15005550006&To=%2B15551230000&MediaUrl=https%3A%2F%2Fa%2F1");
});

test("a text Twilio refuses is a SendError with Twilio's status, code and message", async () => {
  const cases: [Response, number, number | null, string][] = [
    [json({ code: 21211, message: "Invalid 'To' Phone Number" }, 400), 400, 21211, "Invalid 'To' Phone Number"],
    [json({ code: "21211", message: 5 }, 400), 400, null, "Twilio answered 400"],
    [new Response("not json", { status: 500 }), 500, null, "Twilio answered 500"],
    [json({ sid: MSG }, 200), 200, null, "Twilio answered 200"],
    [json({ sid: "SMnope" }, 201), 201, null, "Twilio accepted the text but gave no message SID"],
    [json({}, 201), 201, null, "Twilio accepted the text but gave no message SID"],
  ];
  for (const [res, status, code, msg] of cases) {
    await assert.rejects(sendText(TWILIO, "+15551230000", "x", [], twilio(res).fetchFn), (err: unknown) => {
      assert.ok(err instanceof SendError);
      assert.deepEqual([err.twilioStatus, err.code, err.message], [status, code, msg]);
      return true;
    });
  }
});

test("a message's status is read with the API key, and anything but a 200 with a status fails", async () => {
  const { fetchFn, calls } = twilio(json({ status: "delivered" }));
  assert.equal(await messageStatus(TWILIO, MSG, fetchFn), "delivered");
  assert.equal(calls[0]!.url, `${API}/2010-04-01/Accounts/${TWILIO.accountSid}/Messages/${MSG}.json`);
  assert.deepEqual(calls[0]!.headers, { authorization: BASIC, accept: "application/json" });
  await rejects(messageStatus(TWILIO, MSG, twilio(json({}, 404)).fetchFn), "Twilio answered 404 to the message status");
  await rejects(messageStatus(TWILIO, MSG, twilio(json({ status: 3 })).fetchFn), "Twilio's message had no status");
});

test("a message's media is listed in one page, content types lower-cased, and anything off fails", async () => {
  const { fetchFn, calls } = twilio(json({ media_list: [{ sid: MEDIA, content_type: "Image/JPEG" }], next_page_uri: null }));
  assert.deepEqual(await listMedia(TWILIO, MSG, fetchFn), [{ sid: MEDIA, contentType: "image/jpeg" }]);
  assert.equal(calls[0]!.url, `${API}/2010-04-01/Accounts/${TWILIO.accountSid}/Messages/${MSG}/Media.json?PageSize=100`);
  assert.deepEqual(calls[0]!.headers, { authorization: BASIC, accept: "application/json" });
  assert.deepEqual(await listMedia(TWILIO, MSG, twilio(json({ media_list: [], next_page_uri: "" })).fetchFn), []);
  await rejects(listMedia(TWILIO, MSG, twilio(json({}, 500)).fetchFn), "Twilio answered 500 to the media list");
  await rejects(listMedia(TWILIO, MSG, twilio(json({ media_list: {} })).fetchFn), "Twilio's media list had no media_list array");
  await rejects(listMedia(TWILIO, MSG, twilio(json({ media_list: [], next_page_uri: "/next" })).fetchFn), "Twilio listed more media than one page holds");
  for (const raw of [null, { sid: MEDIA }, { sid: "MEshort", content_type: "image/png" }, { sid: 1, content_type: "image/png" }, { sid: MEDIA, content_type: "image" }, { sid: MEDIA, content_type: 7 }]) {
    await rejects(listMedia(TWILIO, MSG, twilio(json({ media_list: [raw] })).fetchFn), "Twilio's media list held a file this app can't read");
  }
});

test("a media file is read whole up to the limit, and one past it, by header or by body, fails", async () => {
  const { fetchFn, calls } = twilio(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
  assert.deepEqual(await fetchMedia(TWILIO, MSG, MEDIA, fetchFn), Buffer.from([1, 2, 3]));
  assert.equal(calls[0]!.url, `${API}/2010-04-01/Accounts/${TWILIO.accountSid}/Messages/${MSG}/Media/${MEDIA}`);
  assert.deepEqual(calls[0]!.headers, { authorization: BASIC });
  const tooLarge = "Twilio's media file is larger than this app accepts";
  await rejects(fetchMedia(TWILIO, MSG, MEDIA, twilio(json({}, 403)).fetchFn), "Twilio answered 403 to the media file");
  const declared = new Response(new Uint8Array(1), { status: 200, headers: { "content-length": String(MAX_MEDIA_BYTES + 1) } });
  await rejects(fetchMedia(TWILIO, MSG, MEDIA, twilio(declared).fetchFn), tooLarge);
  const exact = new Uint8Array(MAX_MEDIA_BYTES);
  assert.equal((await fetchMedia(TWILIO, MSG, MEDIA, twilio(new Response(exact, { status: 200 })).fetchFn)).length, MAX_MEDIA_BYTES);
  const over = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(MAX_MEDIA_BYTES));
      c.enqueue(new Uint8Array(1));
      c.close();
    },
  });
  await rejects(fetchMedia(TWILIO, MSG, MEDIA, twilio(new Response(over, { status: 200 })).fetchFn), tooLarge);
  await rejects(fetchMedia(TWILIO, MSG, MEDIA, twilio(new Response(null, { status: 200 })).fetchFn), "Twilio's media file had no body");
});

test("deleting a media file counts 204 and 404 as done and fails on anything else", async () => {
  const { fetchFn, calls } = twilio(new Response(null, { status: 204 }), new Response(null, { status: 404 }));
  await deleteMedia(TWILIO, MSG, MEDIA, fetchFn);
  await deleteMedia(TWILIO, MSG, MEDIA, fetchFn);
  assert.equal(calls[0]!.url, `${API}/2010-04-01/Accounts/${TWILIO.accountSid}/Messages/${MSG}/Media/${MEDIA}.json`);
  assert.equal(calls[0]!.method, "DELETE");
  assert.deepEqual(calls[0]!.headers, { authorization: BASIC, accept: "application/json" });
  for (const status of [200, 401, 500]) {
    await rejects(deleteMedia(TWILIO, MSG, MEDIA, twilio(new Response(null, { status })).fetchFn), `Twilio answered ${status} to deleting a media file`);
  }
});
