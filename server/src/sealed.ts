// Sealed boxes: encrypt to a P-256 public key so only the holder of its private key can
// read the result. The browser does the same with WebCrypto (src/keysClient.ts); the
// tests check that each side opens what the other sealed.
//
// Format, version 1:
//   0x01 | ephemeral public key (65 bytes, uncompressed) | iv (12) | AES-256-GCM ciphertext and tag
// Key: HKDF-SHA256 over the ECDH secret, salt = ephemeral public key || recipient public key,
// info = the purpose, so a box made for one purpose never opens as another.
import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

export const CURVE = "prime256v1";
export const PUBLIC_KEY_BYTES = 65;
const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + PUBLIC_KEY_BYTES + IV_BYTES;

/** What a box is for; part of the key, so a box can't be reused for another purpose. */
export type Purpose = "account-key" | "message" | "media" | "device-proof";

const info = (purpose: Purpose): Buffer => Buffer.from(`private-voip/v1/${purpose}`);

/** True when the bytes are an uncompressed P-256 point on the curve. */
export function isPublicKey(raw: Uint8Array): boolean {
  if (raw.length !== PUBLIC_KEY_BYTES || raw[0] !== 0x04) return false;
  try {
    // computeSecret refuses a point that isn't on the curve.
    const probe = createECDH(CURVE);
    probe.generateKeys();
    probe.computeSecret(raw);
    return true;
  } catch {
    return false;
  }
}

function boxKey(secret: Buffer, ephemeral: Buffer, recipient: Uint8Array, purpose: Purpose): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.concat([ephemeral, recipient]), info(purpose), 32));
}

export function seal(recipient: Uint8Array, plaintext: Uint8Array, purpose: Purpose, aad: Uint8Array): Buffer {
  if (!isPublicKey(recipient)) throw new Error("recipient is not a P-256 public key");
  const ephemeral = createECDH(CURVE);
  const ephemeralPublic = ephemeral.generateKeys();
  const key = boxKey(ephemeral.computeSecret(recipient), ephemeralPublic, recipient, purpose);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([Buffer.from([VERSION]), ephemeralPublic, iv, body]);
}

/** Opens a box with a raw P-256 private key (32 bytes). Throws if anything doesn't match. */
export function open(privateKey: Uint8Array, box: Uint8Array, purpose: Purpose, aad: Uint8Array): Buffer {
  if (!isBox(box)) throw new Error("not a sealed box");
  const buf = Buffer.from(box);
  const ephemeralPublic = buf.subarray(1, 1 + PUBLIC_KEY_BYTES);
  const iv = buf.subarray(1 + PUBLIC_KEY_BYTES, HEADER_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const recipient = createECDH(CURVE);
  recipient.setPrivateKey(privateKey);
  const key = boxKey(recipient.computeSecret(ephemeralPublic), ephemeralPublic, recipient.getPublicKey(), purpose);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(HEADER_BYTES, buf.length - TAG_BYTES)), decipher.final()]);
}

/** Shape check only: right version and long enough to hold a header and a tag. */
export function isBox(box: Uint8Array): boolean {
  return box.length >= HEADER_BYTES + TAG_BYTES && box[0] === VERSION;
}
