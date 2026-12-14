export interface Config {
  readonly port: number;
  readonly databaseUrl: string;
  /** The web app's origin, such as https://phone.example.com. Passkeys are bound to it. */
  readonly appOrigin: string;
  /** The WebAuthn relying party id: the origin's host name. */
  readonly rpID: string;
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

function appOrigin(env: NodeJS.ProcessEnv): URL {
  const value = required(env, "APP_ORIGIN");
  const message = "APP_ORIGIN must be an https:// origin with no path, such as https://phone.example.com";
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

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const portText = required(env, "PORT");
  if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
    throw new ConfigError("PORT must be a port number between 1 and 65535");
  }
  const origin = appOrigin(env);
  return {
    port: Number(portText),
    databaseUrl: postgresUrl(env, "DATABASE_URL"),
    appOrigin: origin.origin,
    rpID: origin.hostname,
  };
}

/** The migration step logs in as the schema owner, never as the app's user. */
export function loadMigrationUrl(env: NodeJS.ProcessEnv): string {
  return postgresUrl(env, "MIGRATION_DATABASE_URL");
}
