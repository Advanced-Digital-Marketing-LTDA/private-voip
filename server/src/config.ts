/** What identifies the app to browsers, passkeys and Android. */
interface SiteConfig {
  readonly port: number;
  /** The web app's origin, such as https://phone.example.com. Passkeys are bound to it. */
  readonly appOrigin: string;
  /** The WebAuthn relying party id: the origin's host name. */
  readonly rpID: string;
  /** SHA-256 fingerprint of the certificate the Android app is signed with, as keytool prints it. */
  readonly androidCert: string;
}

export interface Config extends SiteConfig {
  readonly databaseUrl: string;
  /** This server's ntfy, such as https://ntfy.example.com: the Android app's pushes go through it. */
  readonly ntfyOrigin: string;
}

export class ConfigError extends Error {}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(`${name} is required`);
  }
  return value.trim();
}

function postgresUrl(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be a postgres:// URL`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ConfigError(`${name} must be a postgres:// URL`);
  }
  if (url.username === "" || url.password === "") {
    throw new ConfigError(`${name} must include a user name and a password`);
  }
  return value;
}

function siteOrigin(env: NodeJS.ProcessEnv, name: string, example: string): URL {
  const value = required(env, name);
  const message = `${name} must be an https:// origin with no path, such as ${example}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(message);
  }
  // Plain http only for local runs: browsers allow passkeys on http://localhost.
  const httpsOrLocal = url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost");
  if (!httpsOrLocal || url.origin !== value.replace(/\/$/, "")) {
    throw new ConfigError(message);
  }
  return url;
}

function loadSite(env: NodeJS.ProcessEnv): SiteConfig {
  const portText = required(env, "PORT");
  if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
    throw new ConfigError("PORT must be a port number between 1 and 65535");
  }
  const origin = siteOrigin(env, "APP_ORIGIN", "https://phone.example.com");
  return {
    port: Number(portText),
    appOrigin: origin.origin,
    rpID: origin.hostname,
    androidCert: matching(
      env,
      "ANDROID_CERT_SHA256",
      /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/,
      "the SHA-256 fingerprint keytool prints for the Android app's certificate (32 pairs of hex digits joined by colons)",
    ),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return {
    ...loadSite(env),
    databaseUrl: postgresUrl(env, "DATABASE_URL"),
    ntfyOrigin: siteOrigin(env, "NTFY_BASE_URL", "https://ntfy.example.com").origin,
  };
}

const absolutePath = (env: NodeJS.ProcessEnv, name: string): string => matching(env, name, /^\//, "an absolute path");

/** Where the public halves of the passkeys are copied to, off the encrypted volume, for the unlock service. */
export function loadPasskeysFile(env: NodeJS.ProcessEnv): string {
  return absolutePath(env, "UNLOCK_PASSKEYS_FILE");
}

/** The unlock service runs while the encrypted volume is locked, so it needs no database and no secret. */
export interface UnlockConfig extends SiteConfig {
  readonly passkeysFile: string;
  /** The Unix socket of the server's unlock helper (deploy/unlock). */
  readonly socket: string;
}

export function loadUnlockConfig(env: NodeJS.ProcessEnv): UnlockConfig {
  return { ...loadSite(env), passkeysFile: loadPasskeysFile(env), socket: absolutePath(env, "UNLOCK_SOCKET") };
}

/** The migration step logs in as the schema owner, never as the app's user. */
export function loadMigrationUrl(env: NodeJS.ProcessEnv): string {
  return postgresUrl(env, "MIGRATION_DATABASE_URL");
}

/** What the app needs from Twilio. The two secrets are read from files, never from the environment. */
export interface TwilioConfig {
  readonly accountSid: string;
  /** The one number this app serves, in E.164 form such as +14635550123. */
  readonly phoneNumber: string;
  /** A restricted API key that may list and read Messages; used by the catch-up. */
  readonly apiKeySid: string;
  readonly apiKeySecret: string;
  /** The webhook shared key Twilio signs this app's webhooks with (HMAC_SHA256). */
  readonly webhookKeyId: string;
  readonly webhookKeySecret: string;
}

function matching(env: NodeJS.ProcessEnv, name: string, pattern: RegExp, shape: string): string {
  const value = required(env, name);
  if (!pattern.test(value)) throw new ConfigError(`${name} must be ${shape}`);
  return value;
}

/** Reads a one-line secret from the file named in `name`, such as a file on the encrypted volume. */
function secretFile(env: NodeJS.ProcessEnv, name: string, read: (path: string) => string): string {
  const path = required(env, name);
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new ConfigError(`${name}: can't read ${path}`);
  }
  const secret = text.replace(/\r?\n$/, "");
  if (secret === "" || /\s/.test(secret)) {
    throw new ConfigError(`${name}: ${path} must hold the secret on one line, with no spaces`);
  }
  return secret;
}

export function loadTwilioConfig(env: NodeJS.ProcessEnv, read: (path: string) => string): TwilioConfig {
  return {
    accountSid: matching(env, "TWILIO_ACCOUNT_SID", /^AC[0-9a-f]{32}$/, "an Account SID (AC and 32 hex characters)"),
    phoneNumber: matching(env, "TWILIO_PHONE_NUMBER", /^\+[1-9]\d{6,14}$/, "a number in E.164 form, such as +14635550123"),
    apiKeySid: matching(env, "TWILIO_API_KEY_SID", /^SK[0-9a-f]{32}$/, "an API key SID (SK and 32 hex characters)"),
    apiKeySecret: secretFile(env, "TWILIO_API_KEY_SECRET_FILE", read),
    webhookKeyId: matching(env, "TWILIO_WEBHOOK_KEY_ID", /^webhooks_sharedkey_[A-Za-z0-9]+$/, "a shared key id (webhooks_sharedkey_...)"),
    webhookKeySecret: secretFile(env, "TWILIO_WEBHOOK_KEY_SECRET_FILE", read),
  };
}

/** What browser calls need: a Standard API key to sign Access Tokens, and the TwiML App outgoing calls use. */
export interface VoiceConfig {
  readonly keySid: string;
  readonly keySecret: string;
  readonly twimlAppSid: string;
}

export function loadVoiceConfig(env: NodeJS.ProcessEnv, read: (path: string) => string): VoiceConfig {
  return {
    keySid: matching(env, "TWILIO_VOICE_KEY_SID", /^SK[0-9a-f]{32}$/, "an API key SID (SK and 32 hex characters)"),
    keySecret: secretFile(env, "TWILIO_VOICE_KEY_SECRET_FILE", read),
    twimlAppSid: matching(env, "TWILIO_TWIML_APP_SID", /^AP[0-9a-f]{32}$/, "a TwiML App SID (AP and 32 hex characters)"),
  };
}

/** The password of ntfy's user `server`, which may only publish to the phone's UnifiedPush topics. */
export function loadNtfyPassword(env: NodeJS.ProcessEnv, read: (path: string) => string): string {
  return secretFile(env, "NTFY_SERVER_PASSWORD_FILE", read);
}

/** Reads the VAPID private key (PEM) from the file named in VAPID_PRIVATE_KEY_FILE. */
export function loadVapidPem(env: NodeJS.ProcessEnv, read: (path: string) => string): string {
  const path = required(env, "VAPID_PRIVATE_KEY_FILE");
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new ConfigError(`VAPID_PRIVATE_KEY_FILE: can't read ${path}`);
  }
  if (!text.includes("-----BEGIN EC PRIVATE KEY-----") && !text.includes("-----BEGIN PRIVATE KEY-----")) {
    throw new ConfigError(`VAPID_PRIVATE_KEY_FILE: ${path} must hold a PEM private key`);
  }
  return text;
}
