import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { findPublishedPostgres } from "../check-compose.mjs";

const real = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");

function mutate(change) {
  const doc = parse(real);
  change(doc);
  return stringify(doc);
}

test("the repo's docker-compose.yml passes", () => {
  assert.deepEqual(findPublishedPostgres(real), []);
});

const failing = {
  "postgres publishes 5432": (d) => { d.services.postgres.ports = ["5432:5432"]; },
  "postgres publishes on localhost only": (d) => { d.services.postgres.ports = ["127.0.0.1:5432:5432"]; },
  "postgres publishes another port": (d) => { d.services.postgres.ports = ["15432:5432"]; },
  "postgres publishes in long syntax": (d) => { d.services.postgres.ports = [{ target: 5432, published: 5432 }]; },
  "postgres uses the host network": (d) => { d.services.postgres.network_mode = "host"; },
  "postgres joins a non-internal network": (d) => { d.services.postgres.networks.push("default"); },
  "postgres joins an external network": (d) => {
    d.services.postgres.networks = ["coolify"];
    d.networks.coolify = { external: true };
  },
  "the db network stops being internal": (d) => { d.networks.db.internal = false; },
  "postgres gets proxy labels": (d) => { d.services.postgres.labels = ["traefik.enable=true"]; },
  "another service forwards 5432": (d) => { d.services.app.ports = ["5432:5432"]; },
  "another service forwards a port range covering 5432": (d) => { d.services.ntfy.ports = ["5400-5500:5400-5500"]; },
  "a sidecar shares postgres's network": (d) => {
    d.services.proxy = { image: "alpine/socat", network_mode: "service:postgres", ports: ["9999:9999"] };
  },
  "a proxy on postgres's network publishes another port": (d) => {
    d.services.proxy = { image: "alpine/socat", networks: ["db", "default"], ports: ["15432:15432"] };
  },
  "the app, which reaches postgres, publishes a port": (d) => { d.services.app.ports = ["3000:3000"]; },
  "Coolify gives postgres a domain": (d) => { d.services.postgres.environment.SERVICE_URL_POSTGRES_5432 = ""; },
  "the postgres service is renamed": (d) => {
    d.services.database = d.services.postgres;
    delete d.services.postgres;
  },
};

for (const [name, change] of Object.entries(failing)) {
  test(`fails when ${name}`, () => {
    assert.notDeepEqual(findPublishedPostgres(mutate(change)), []);
  });
}

// What Coolify does to every service when it deploys this resource (seen in a real deploy log):
// coolify.* labels and an external network named after the resource id.
const RESOURCE = "a74eltz6jnqxsx6thvkj7a90";

function asCoolifyDeploysIt(doc, resource = RESOURCE) {
  for (const service of Object.values(doc.services)) {
    if (service.network_mode === undefined) {
      service.networks = [...(service.networks ?? ["default"]), resource];
    }
    service.labels = ["coolify.managed=true", `coolify.applicationId=42`, "coolify.type=application"];
  }
  doc.networks[resource] = { name: resource, external: true };
}

function coolify(change = () => {}) {
  return mutate((d) => {
    asCoolifyDeploysIt(d);
    change(d);
  });
}

test("the compose file as Coolify deploys it passes when the build passes this resource's id", () => {
  assert.deepEqual(findPublishedPostgres(coolify(), { resourceId: RESOURCE }), []);
});

test("Coolify's labels written as a map also pass", () => {
  const text = coolify((d) => { d.services.postgres.labels = { "coolify.managed": "true" }; });
  assert.deepEqual(findPublishedPostgres(text, { resourceId: RESOURCE }), []);
});

const failingInCoolify = {
  "the build passes no resource id": [() => {}, {}],
  "the build passes another resource's id": [() => {}, { resourceId: "zzzzzzzzzzzzzzzzzzzzzzzz" }],
  "postgres also gets a traefik label": [
    (d) => { d.services.postgres.labels.push("traefik.enable=true"); },
    { resourceId: RESOURCE },
  ],
  "postgres also gets a caddy label": [
    (d) => { d.services.postgres.labels.push("caddy=db.example.com"); },
    { resourceId: RESOURCE },
  ],
  "the resource network points at a different docker network": [
    (d) => { d.networks[RESOURCE].name = "coolify"; },
    { resourceId: RESOURCE },
  ],
  "postgres also joins another external network": [
    (d) => {
      d.services.postgres.networks.push("other-stack");
      d.networks["other-stack"] = { external: true };
    },
    { resourceId: RESOURCE },
  ],
  "postgres also publishes 5432": [
    (d) => { d.services.postgres.ports = ["5432:5432"]; },
    { resourceId: RESOURCE },
  ],
  "a service on the resource network publishes a port": [
    (d) => { d.services.ntfy.ports = ["8080:80"]; },
    { resourceId: RESOURCE },
  ],
};

test("as Coolify deploys it, fails when the resource id given is Coolify's shared network", () => {
  const text = mutate((d) => asCoolifyDeploysIt(d, "coolify"));
  assert.notDeepEqual(findPublishedPostgres(text, { resourceId: "coolify" }), []);
});

for (const [name, [change, options]] of Object.entries(failingInCoolify)) {
  test(`as Coolify deploys it, fails when ${name}`, () => {
    assert.notDeepEqual(findPublishedPostgres(coolify(change), options), []);
  });
}

test("ports on other services that don't touch 5432 pass", () => {
  assert.deepEqual(findPublishedPostgres(mutate((d) => { d.services.ntfy.ports = ["8080:80"]; })), []);
});

test("reads only .yml files inside the current directory", async () => {
  const { composePath } = await import("../check-compose.mjs");
  assert.equal(composePath("docker-compose.yml", "/repo"), "/repo/docker-compose.yml");
  assert.equal(composePath("../etc/compose.yml", "/repo"), undefined);
  assert.equal(composePath("/etc/compose.yml", "/repo"), undefined);
  assert.equal(composePath("docker-compose.json", "/repo"), undefined);
});
