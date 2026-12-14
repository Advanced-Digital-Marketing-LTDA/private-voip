export interface Config {
  readonly port: number;
  readonly databaseUrl: string;
}

export class ConfigError extends Error {}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(`${name} is required`);
  }
  return value.trim();
}

function databaseUrl(env: NodeJS.ProcessEnv): string {
  const value = required(env, "DATABASE_URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("DATABASE_URL must be a postgres:// URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ConfigError("DATABASE_URL must be a postgres:// URL");
  }
  if (url.username === "" || url.password === "") {
    throw new ConfigError("DATABASE_URL must include a user name and a password");
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const portText = required(env, "PORT");
  if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
    throw new ConfigError("PORT must be a port number between 1 and 65535");
  }
  return { port: Number(portText), databaseUrl: databaseUrl(env) };
}
