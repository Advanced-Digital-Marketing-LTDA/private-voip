#!/bin/sh
# Starts what the app's tests talk to: a throwaway Postgres in Docker, set up by the real init
# script, a throwaway ntfy with the access rules of docker-compose.yml on port 3102, and
# harness.mjs on port 3100 (the server) and 3101 (its control port).
# ANDROID_CERT_SHA256 must be the certificate the app under test is signed with, as keytool prints
# its fingerprint. The core tests install no app, so any fingerprint does for them.
# NTFY_PHONE_PASSWORD is for ntfy's phone user; the emulator's stand-in for the ntfy app signs in with it.
set -eu
cd "$(dirname "$0")/../.."
: "${ANDROID_CERT_SHA256:?set it to the fingerprint keytool prints for the certificate of the app under test}"
: "${NTFY_PHONE_PASSWORD:?set it to any new password}"

admin=$(openssl rand -hex 16); owner=$(openssl rand -hex 16); app=$(openssl rand -hex 16)
docker build -q -t voip-postgres deploy/postgres
docker run -d --name android-test-pg -p 127.0.0.1:55435:5432 -e POSTGRES_PASSWORD="$admin" -e POSTGRES_DB=voip \
  -e VOIP_OWNER_PASSWORD="$owner" -e VOIP_APP_PASSWORD="$app" voip-postgres
# The init step runs a socket-only server, so wait until Postgres answers on TCP.
timeout 90 sh -c "until docker exec android-test-pg pg_isready -h 127.0.0.1 -U postgres -q; do sleep 1; done"

ntfy=binwiederhier/ntfy:v2.38.4
hash() {
  password=$1
  printf '%s\n%s\n' "$password" "$password" | docker run --rm -i "$ntfy" user hash
}
NTFY_SERVER_PASSWORD=$(openssl rand -hex 16)
server_hash=$(hash "$NTFY_SERVER_PASSWORD"); phone_hash=$(hash "$NTFY_PHONE_PASSWORD")
export NTFY_SERVER_PASSWORD NTFY_PHONE_PASSWORD NTFY_BASE_URL=http://localhost:3102
docker run -d --name android-test-ntfy -p 127.0.0.1:3102:80 -e NTFY_BASE_URL -e NTFY_CACHE_DURATION=24h \
  -e NTFY_AUTH_FILE=/var/lib/ntfy/auth.db -e NTFY_AUTH_DEFAULT_ACCESS=deny-all \
  -e NTFY_AUTH_USERS="server:$server_hash:user,phone:$phone_hash:user" \
  -e NTFY_AUTH_ACCESS="server:up*:wo,phone:up*:ro" --tmpfs /var/lib/ntfy "$ntfy" serve
timeout 30 sh -c 'until curl -fsS http://localhost:3102/v1/health; do sleep 1; done'

(cd server && npm ci --ignore-scripts --no-audit --no-fund && npm run build)

url() { printf 'postgres://%s:%s@127.0.0.1:55435/voip' "$1" "$2"; }
TEST_ADMIN_URL=$(url postgres "$admin") TEST_APP_URL=$(url voip_app "$app") TEST_OWNER_URL=$(url voip_owner "$owner") \
  nohup node android/test-server/harness.mjs 3100 3101 > android/test-server/harness.log 2>&1 &
if ! timeout 30 sh -c 'until curl -fsS http://localhost:3100/healthz; do sleep 1; done'; then
  cat android/test-server/harness.log >&2
  exit 1
fi
