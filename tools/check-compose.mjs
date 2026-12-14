// Config check: fails (exit 1) if the compose file Coolify deploys would make
// Postgres reachable from outside the stack.
// Run from the repo root: node tools/check-compose.mjs docker-compose.yml
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const POSTGRES_SERVICE = "postgres";
const POSTGRES_PORT = 5432;
// Coolify resource ids are lowercase letters and digits (24 today). The length floor keeps
// short shared names such as "coolify" from ever counting as this resource's network.
const RESOURCE_ID = /^[a-z0-9]{20,}$/;
// Coolify adds bookkeeping labels such as coolify.managed to every service it deploys.
const COOLIFY_LABEL = /^coolify\./;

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

function labelKeys(labels) {
  if (Array.isArray(labels)) {
    return labels.map((l) => String(l).split("=")[0]);
  }
  return labels !== null && typeof labels === "object" ? Object.keys(labels) : [String(labels)];
}

/**
 * Coolify joins every service to a network named after the resource id and declares it
 * external. Only that one network is accepted, and only when the deploy passed that id in.
 */
function isResourceNetwork(name, net, resourceId) {
  return resourceId !== undefined && name === resourceId && (net.name === undefined || net.name === resourceId);
}

/** Problems on the postgres service itself. */
function postgresServiceProblems(pg, declaredNetworks, resourceId) {
  const problems = [];
  if (pg.ports !== undefined && !(Array.isArray(pg.ports) && pg.ports.length === 0)) {
    problems.push(`${POSTGRES_SERVICE}: publishes ports (${JSON.stringify(pg.ports)})`);
  }
  if (pg.network_mode !== undefined) {
    problems.push(`${POSTGRES_SERVICE}: sets network_mode "${pg.network_mode}"`);
  }
  if (pg.labels !== undefined) {
    const routing = labelKeys(pg.labels).filter((key) => !COOLIFY_LABEL.test(key));
    if (routing.length > 0) {
      problems.push(`${POSTGRES_SERVICE}: has labels other than Coolify's own, which can route proxy traffic to it (${routing.join(", ")})`);
    }
  }
  for (const name of networkNames(pg)) {
    const net = declaredNetworks[name];
    if (net === undefined || net === null) {
      problems.push(`${POSTGRES_SERVICE}: network "${name}" isn't declared as internal`);
    } else if (net.external) {
      if (!isResourceNetwork(name, net, resourceId)) {
        problems.push(`${POSTGRES_SERVICE}: network "${name}" is external (shared with other stacks)`);
      }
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

/**
 * Returns one line per problem; an empty list means Postgres stays private.
 * `resourceId` is the Coolify resource id when the check runs inside a Coolify build.
 */
export function findPublishedPostgres(composeText, { resourceId } = {}) {
  if (resourceId !== undefined && !RESOURCE_ID.test(resourceId)) {
    return [`"${resourceId}" isn't a Coolify resource id`];
  }
  const doc = parse(composeText);
  const services = doc?.services;
  if (services === null || typeof services !== "object") {
    return ["the compose file has no services"];
  }
  const pg = services[POSTGRES_SERVICE];
  if (pg === null || typeof pg !== "object") {
    return [`there is no "${POSTGRES_SERVICE}" service, so this check can't tell which service is the database`];
  }
  const problems = postgresServiceProblems(pg, doc.networks ?? {}, resourceId);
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
  // Set by Coolify's build through tools/Dockerfile.checks; unset in CI and local runs.
  const resourceId = process.env.COOLIFY_RESOURCE_UUID || undefined;
  const problems = findPublishedPostgres(readFileSync(file, "utf8"), { resourceId });
  if (problems.length > 0) {
    for (const p of problems) {
      console.error(`config check failed: ${p}`);
    }
    process.exit(1);
  }
  console.log(`config check passed: ${POSTGRES_SERVICE} publishes no port in ${process.argv[2]}`);
}
