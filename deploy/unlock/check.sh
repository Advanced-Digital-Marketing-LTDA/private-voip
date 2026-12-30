#!/bin/sh
# Checks, after a deploy, that the unlock screen will take over the app's address and can reach
# the unlock helper (run as root on the server). It only reads; nothing is changed.
set -eu

fail() { echo "NOT READY: $*" >&2; exit 1; }

ENV_FILE="${ENV_FILE:-/etc/private-voip/unlock.env}"
[ -r "$ENV_FILE" ] || fail "can't read $ENV_FILE; run as root, after deploy/unlock/install.sh"
# shellcheck source=/dev/null
. "$ENV_FILE"
host=${APP_URL#https://}

id=$(docker ps -q --filter "volume=/var/lib/private-voip-unlock")
[ "$(printf '%s' "$id" | grep -c .)" = 1 ] || fail "there isn't exactly one running unlock container"

label() { docker inspect -f "{{index .Config.Labels \"$1\"}}" "$id"; }
rule=$(label traefik.http.routers.private-voip-unlock.rule)
[ "$rule" = "Host(\`$host\`)" ] ||
  fail "the unlock container's route is $rule, not Host(\`$host\`). Check APP_HOST in Coolify, then redeploy."
network=$(label traefik.docker.network)
[ -n "$network" ] || fail "the unlock container doesn't name the proxy's network"
networks=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$id") ||
  fail "can't read the unlock container's networks"
printf '%s\n' "$networks" | grep -Fqx "$network" ||
  fail "the unlock container isn't on the proxy's network '$network'"

# Asks the container as the app would: it needs the helper for the state and the copied passkeys for a question.
docker exec "$id" node -e '
  const base = "http://127.0.0.1:" + process.env.PORT;
  const get = async (path, init) => {
    const res = await fetch(base + path, init);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    return body;
  };
  (async () => {
    const { state } = await get("/api/unlock");
    const headers = { origin: process.env.APP_ORIGIN.replace(/\/$/, ""), "content-type": "application/json" };
    const { allowCredentials } = await get("/api/unlock/options", { method: "POST", headers, body: "{}" });
    console.log("ready: the volume is " + state + ", and " + allowCredentials.length + " passkey(s) can unlock it");
  })().catch((err) => { console.error("NOT READY: " + err.message); process.exit(1); });
'
