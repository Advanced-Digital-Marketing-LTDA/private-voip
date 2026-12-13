// Config check: fails (exit 1) if the compose file Coolify deploys would make
// Postgres reachable from outside the stack. Run: node tools/check-compose.mjs docker-compose.yml
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const POSTGRES_SERVICE = "postgres";
const POSTGRES_PORT = 5432;

/** Returns true if a compose port entry (short or long syntax) involves `port`. */
function portEntryTouches(entry, port) {
  const inRange = (text) => {
    const [from, to = from] = String(text).split("-").map((p) => Number(p));
    return Number.isInteger(from) && Number.isInteger(to) && port >= from && port <= to;
  };
  if (typeof entry === "number") {
    return entry === port;
  }
  if (typeof entry === "string") {
    const parts = entry.split("/")[0].split(":");
    const container = parts[parts.length - 1];
    const host = parts.length >= 2 ? parts[parts.length - 2] : undefined;
    return inRange(container) || (host !== undefined && host !== "" && inRange(host));
  }
  if (entry !== null && typeof entry === "object") {
    return [entry.target, entry.published].some((p) => p !== undefined && inRange(p));
  }
  return false;
}

function networkNames(service) {
  const networks = service.networks;
  if (networks === undefined) {
    return ["default"];
  }
  return Array.isArray(networks) ? networks.map(String) : Object.keys(networks);
}

/** Returns one line per problem; an empty list means Postgres stays private. */
export function findPublishedPostgres(composeText) {
  const doc = parse(composeText);
  const services = doc?.services;
  if (services === null || typeof services !== "object") {
    return ["the compose file has no services"];
  }
  const problems = [];
  const pg = services[POSTGRES_SERVICE];
  if (pg === null || typeof pg !== "object") {
    return [`there is no "${POSTGRES_SERVICE}" service, so this check can't tell which service is the database`];
  }

  if (pg.ports !== undefined && !(Array.isArray(pg.ports) && pg.ports.length === 0)) {
    problems.push(`${POSTGRES_SERVICE}: publishes ports (${JSON.stringify(pg.ports)})`);
  }
  if (pg.network_mode !== undefined) {
    problems.push(`${POSTGRES_SERVICE}: sets network_mode "${pg.network_mode}"`);
  }
  if (pg.labels !== undefined) {
    problems.push(`${POSTGRES_SERVICE}: has labels, which can route proxy traffic to it`);
  }
  const declared = doc.networks ?? {};
  for (const name of networkNames(pg)) {
    const net = declared[name];
    if (net === undefined || net === null) {
      problems.push(`${POSTGRES_SERVICE}: network "${name}" isn't declared as internal`);
    } else if (net.external) {
      problems.push(`${POSTGRES_SERVICE}: network "${name}" is external (shared with other stacks)`);
    } else if (net.internal !== true) {
      problems.push(`${POSTGRES_SERVICE}: network "${name}" isn't internal`);
    }
  }

  for (const [name, service] of Object.entries(services)) {
    if (service === null || typeof service !== "object") {
      continue;
    }
    for (const entry of service.ports ?? []) {
      if (name !== POSTGRES_SERVICE && portEntryTouches(entry, POSTGRES_PORT)) {
        problems.push(`${name}: publishes port ${POSTGRES_PORT} (${JSON.stringify(entry)})`);
      }
    }
    if (typeof service.network_mode === "string" && /^(service|container):/.test(service.network_mode) &&
        service.network_mode.endsWith(`:${POSTGRES_SERVICE}`)) {
      problems.push(`${name}: shares ${POSTGRES_SERVICE}'s network (network_mode "${service.network_mode}")`);
    }
    const env = service.environment ?? {};
    const keys = Array.isArray(env) ? env.map((e) => String(e).split("=")[0]) : Object.keys(env);
    for (const key of keys) {
      // Coolify turns SERVICE_URL_<NAME> / SERVICE_FQDN_<NAME> into a public proxy route to that service.
      if (/^SERVICE_(URL|FQDN)_POSTGRES(_|$)/i.test(key)) {
        problems.push(`${name}: ${key} would give ${POSTGRES_SERVICE} a public domain`);
      }
    }
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = process.argv[2];
  if (file === undefined) {
    console.error("usage: node tools/check-compose.mjs <compose file>");
    process.exit(2);
  }
  const problems = findPublishedPostgres(readFileSync(file, "utf8"));
  if (problems.length > 0) {
    for (const p of problems) {
      console.error(`config check failed: ${p}`);
    }
    process.exit(1);
  }
  console.log(`config check passed: ${POSTGRES_SERVICE} publishes no port in ${file}`);
}
