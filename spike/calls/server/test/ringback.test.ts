import assert from "node:assert/strict";
import { test } from "node:test";
import { RINGBACK_CYCLE_SECONDS, RINGBACK_ON_SECONDS, RINGBACK_SAMPLE_RATE, ringbackWav } from "../src/ringback.js";

test("ringback is a 6 s, 8 kHz mono 16-bit PCM WAV: 2 s of tone then 4 s of silence", () => {
  const wav = ringbackWav();
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), RINGBACK_SAMPLE_RATE);
  assert.equal(wav.readUInt16LE(34), 16);
  const dataBytes = wav.readUInt32LE(40);
  assert.equal(dataBytes, RINGBACK_SAMPLE_RATE * RINGBACK_CYCLE_SECONDS * 2);
  assert.equal(wav.length, 44 + dataBytes);
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  const sample = (i: number) => wav.readInt16LE(44 + i * 2);
  const onSamples = RINGBACK_SAMPLE_RATE * RINGBACK_ON_SECONDS;
  let peak = 0;
  for (let i = 0; i < onSamples; i++) peak = Math.max(peak, Math.abs(sample(i)));
  assert.ok(peak > 10_000 && peak <= 32_767);
  for (let i = onSamples; i < dataBytes / 2; i++) assert.equal(sample(i), 0);
});
