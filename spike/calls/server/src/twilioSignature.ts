import twilio from "twilio";

export type TwilioParams = Record<string, string | string[]>;

export interface SharedKey {
  readonly sid: string;
  readonly secret: string;
}

export const REQUIRED_ALGORITHM = "HMAC_SHA256";

/**
 * Parses `key=<sharedKeyId>,algorithm=<algorithm>` from X-Twilio-Webhooks-Signature-Settings.
 */
export function parseSignatureSettings(header: string | undefined): { key: string; algorithm: string } | null {
  if (header === undefined) {
    return null;
  }
  const fields = new Map<string, string>();
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) {
      return null;
    }
    const name = part.slice(0, eq).trim();
    if (fields.has(name)) {
      return null;
    }
    fields.set(name, part.slice(eq + 1).trim());
  }
  const key = fields.get("key");
  const algorithm = fields.get("algorithm");
  if (key === undefined || algorithm === undefined || key === "" || algorithm === "") {
    return null;
  }
  return { key, algorithm };
}

/**
 * Accepts a webhook only when it was signed with our shared key using HMAC_SHA256.
 * Auth-token (HMAC_SHA1) signatures and other shared keys are refused.
 */
export function isSignedByTwilio(
  key: SharedKey,
  signature: string | undefined,
  settingsHeader: string | undefined,
  url: string,
  params: TwilioParams,
): boolean {
  const settings = parseSignatureSettings(settingsHeader);
  if (settings === null || settings.key !== key.sid || settings.algorithm !== REQUIRED_ALGORITHM) {
    return false;
  }
  if (signature === undefined || signature === "") {
    return false;
  }
  return twilio.validateRequest(key.secret, signature, url, params, REQUIRED_ALGORITHM);
}

export function formParams(body: string): TwilioParams {
  const params: TwilioParams = {};
  for (const [name, value] of new URLSearchParams(body)) {
    const existing = params[name];
    if (existing === undefined) {
      params[name] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      params[name] = [existing, value];
    }
  }
  return params;
}
