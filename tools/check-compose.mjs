// Config check: fails (exit 1) if the compose file Coolify deploys would make
// Postgres reachable from outside the stack.
// Run from the repo root: node tools/check-compose.mjs docker-compose.yml
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const POSTGRES_SERVICE = "postgres";
const POSTGRES_PORT = 5432;

function inRange(text, port) {
  const [from, to = from] = String(text).split("-").map(Number);
  return Number.isInteger(from) && Number.isInteger(to) && port >= from && port <= to;
}

/** Returns true if a compose port entry (short or long syntax) involves `port`. */
function portEntryTouches(entry, port) {
  if (typeof entry === "number") {
    return entry === port;
  }
  if (typeof entry === "string") {
    const parts = entry.split("/")[0].split(":");
    const container = parts.at(-1);
    const host = parts.length >= 2 ? parts.at(-2) : "";
    return inRange(container, port) || (host !== "" && inRange(host, port));
  }
  if (entry !== null && typeof entry === "object") {
    return [entry.target, entry.published].some((p) => p !== undefined && inRange(p, port));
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

function envKeys(service) {
  const env = service.environment ?? {};
  return Array.isArray(env) ? env.map((e) => String(e).split("=")[0]) : Object.keys(env);
}

/** Problems on the postgres service itself. */
function postgresServiceProblems(pg, declaredNetworks) {
  const problems = [];
  if (pg.ports !== undefined && !(Array.isArray(pg.ports) && pg.ports.length === 0)) {
    problems.push(`${POSTGRES_SERVICE}: publishes ports (${JSON.stringify(pg.ports)})`);
  }
  if (pg.network_mode !== undefined) {
    problems.push(`${POSTGRES_SERVICE}: sets network_mode "${pg.network_mode}"`);
  }
  if (pg.labels !== undefined) {
    problems.push(`${POSTGRES_SERVICE}: has labels, which can route proxy traffic to it`);
  }
  for (const name of networkNames(pg)) {
    const net = declaredNetworks[name];
    if (net === undefined || net === null) {
      problems.push(`${POSTGRES_SERVICE}: network "${name}" isn't declared as internal`);
    } else if (net.external) {
      problems.push(`${POSTGRES_SERVICE}: network "${name}" is external (shared with other stacks)`);
    } else if (net.internal !== true) {
      problems.push(`${POSTGRES_SERVICE}: network "${name}" isn't internal`);
    }
  }
  return problems;
}

/** Problems on any service that would expose postgres for it. */
function otherServiceProblems(name, service) {
  const problems = [];
  if (name !== POSTGRES_SERVICE) {
    for (const entry of service.ports ?? []) {
      if (portEntryTouches(entry, POSTGRES_PORT)) {
        problems.push(`${name}: publishes port ${POSTGRES_PORT} (${JSON.stringify(entry)})`);
      }
    }
  }
  const mode = service.network_mode;
  if (typeof mode === "string" && (mode === `service:${POSTGRES_SERVICE}` || mode === `container:${POSTGRES_SERVICE}`)) {
    problems.push(`${name}: shares ${POSTGRES_SERVICE}'s network (network_mode "${mode}")`);
  }
  // Coolify turns SERVICE_URL_<NAME> / SERVICE_FQDN_<NAME> into a public proxy route to that service.
  for (const key of envKeys(service)) {
    if (/^SERVICE_(URL|FQDN)_POSTGRES(_|$)/i.test(key)) {
      problems.push(`${name}: ${key} would give ${POSTGRES_SERVICE} a public domain`);
    }
  }
  return problems;
}

/** A service that can reach postgres must not open any port to the host, whatever its number. */
function sidecarProblems(name, service, pgNetworks) {
  if (name === POSTGRES_SERVICE || !networkNames(service).some((n) => pgNetworks.includes(n))) {
    return [];
  }
  const problems = [];
  if (Array.isArray(service.ports) ? service.ports.length > 0 : service.ports !== undefined) {
    problems.push(`${name}: shares a network with ${POSTGRES_SERVICE} and publishes ports (${JSON.stringify(service.ports)})`);
  }
  if (service.network_mode === "host") {
    problems.push(`${name}: shares a network with ${POSTGRES_SERVICE} and uses the host network`);
  }
  return problems;
}

/** Returns one line per problem; an empty list means Postgres stays private. */
export function findPublishedPostgres(composeText) {
  const doc = parse(composeText);
  const services = doc?.services;
  if (services === null || typeof services !== "object") {
    return ["the compose file has no services"];
  }
  const pg = services[POSTGRES_SERVICE];
  if (pg === null || typeof pg !== "object") {
    return [`there is no "${POSTGRES_SERVICE}" service, so this check can't tell which service is the database`];
  }
  const problems = postgresServiceProblems(pg, doc.networks ?? {});
  for (const [name, service] of Object.entries(services)) {
    if (service !== null && typeof service === "object") {
      problems.push(...otherServiceProblems(name, service), ...sidecarProblems(name, service, networkNames(pg)));
    }
  }
  return problems;
}

/** Only compose files inside the current directory, so the check reads nothing else. */
export function composePath(arg, cwd = process.cwd()) {
  if (arg === undefined || !/\.ya?ml$/.test(arg)) {
    return undefined;
  }
  const full = resolve(cwd, arg);
  return full.startsWith(cwd + sep) ? full : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = composePath(process.argv[2]);
  if (file === undefined) {
    console.error("usage: node tools/check-compose.mjs <compose .yml file inside the current directory>");
    process.exit(2);
  }
  const problems = findPublishedPostgres(readFileSync(file, "utf8"));
  if (problems.length > 0) {
    for (const p of problems) {
      console.error(`config check failed: ${p}`);
    }
    process.exit(1);
  }
  console.log(`config check passed: ${POSTGRES_SERVICE} publishes no port in ${process.argv[2]}`);
}
