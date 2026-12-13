/**
 * North American ringback: 440 Hz + 480 Hz, 2 s on, 4 s off.
 * One 6 s cycle as 8 kHz mono 16-bit PCM WAV; the TwiML plays it in a loop.
 */
export const RINGBACK_SAMPLE_RATE = 8000;
export const RINGBACK_ON_SECONDS = 2;
export const RINGBACK_CYCLE_SECONDS = 6;

export function ringbackWav(): Buffer {
  const samples = RINGBACK_SAMPLE_RATE * RINGBACK_CYCLE_SECONDS;
  const onSamples = RINGBACK_SAMPLE_RATE * RINGBACK_ON_SECONDS;
  const dataBytes = samples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RINGBACK_SAMPLE_RATE, 24);
  wav.writeUInt32LE(RINGBACK_SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < onSamples; i++) {
    const t = i / RINGBACK_SAMPLE_RATE;
    const value = 0.25 * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 480 * t));
    wav.writeInt16LE(Math.round(value * 32767), 44 + i * 2);
  }
  return wav;
}
