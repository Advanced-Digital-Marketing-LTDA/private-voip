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
