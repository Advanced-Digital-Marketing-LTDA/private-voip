export interface Config {
  readonly port: number;
  readonly publicBaseUrl: string;
  readonly dataDir: string;
  readonly twilioAccountSid: string;
  readonly twilioApiKeySid: string;
  readonly twilioApiKeySecret: string;
  readonly twilioTwimlAppSid: string;
  readonly twilioSharedKeySid: string;
  readonly twilioSharedKeySecret: string;
  readonly twilioNumber: string;
  readonly deviceSecret: string;
  readonly ntfyBaseUrl: string;
  readonly ntfyPublishUser: string;
  readonly ntfyPublishPassword: string;
}

export class ConfigError extends Error {}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(`${name} is required`);
  }
  return value.trim();
}

function matching(env: NodeJS.ProcessEnv, name: string, pattern: RegExp, hint: string): string {
  const value = required(env, name);
  if (!pattern.test(value)) {
    throw new ConfigError(`${name} must be ${hint}`);
  }
  return value;
}

function httpsOrigin(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be an https URL`);
  }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new ConfigError(`${name} must be an https origin with no path, like https://calls.example.com`);
  }
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const portText = matching(env, "PORT", /^\d{1,5}$/, "a port number");
  const port = Number(portText);
  if (port < 1 || port > 65535) {
    throw new ConfigError("PORT must be between 1 and 65535");
  }
  return {
    port,
    publicBaseUrl: httpsOrigin(env, "PUBLIC_BASE_URL"),
    dataDir: required(env, "DATA_DIR"),
    twilioAccountSid: matching(env, "TWILIO_ACCOUNT_SID", /^AC[0-9a-f]{32}$/, "an Account SID (AC...)"),
    twilioApiKeySid: matching(env, "TWILIO_API_KEY_SID", /^SK[0-9a-f]{32}$/, "a Standard API key SID (SK...)"),
    twilioApiKeySecret: required(env, "TWILIO_API_KEY_SECRET"),
    twilioTwimlAppSid: matching(env, "TWILIO_TWIML_APP_SID", /^AP[0-9a-f]{32}$/, "a TwiML App SID (AP...)"),
    twilioSharedKeySid: required(env, "TWILIO_WEBHOOK_SHARED_KEY_SID"),
    twilioSharedKeySecret: required(env, "TWILIO_WEBHOOK_SHARED_KEY_SECRET"),
    twilioNumber: matching(env, "TWILIO_NUMBER", /^\+[1-9]\d{6,14}$/, "an E.164 number like +14632989623"),
    deviceSecret: matching(env, "DEVICE_SECRET", /^[A-Za-z0-9_-]{43,}$/, "at least 43 base64url characters (openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"),
    ntfyBaseUrl: httpsOrigin(env, "NTFY_BASE_URL"),
    ntfyPublishUser: matching(env, "NTFY_PUBLISH_USER", /^[A-Za-z0-9_-]+$/, "a ntfy user name"),
    ntfyPublishPassword: required(env, "NTFY_PUBLISH_PASSWORD"),
  };
}
