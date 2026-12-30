#!/bin/bash
# Makes this machine a small copy of the server for the unlock test (run as root, on a
# throwaway machine): a real encrypted volume, the real unlock helper under systemd, and the
# real docker-compose.yml behind the proxy Coolify uses. Only Coolify is stood in for.
# Writes what the test needs to e2e/unlock/.env.
set -euo pipefail
cd "$(dirname "$0")/../.."

APP_HOST=phone.example.com
UUID=abcdefghijklmnopqrstuvwx
WORK=/opt/unlock-e2e
CONTAINER=/var/lib/private-voip/volume.luks
MOUNT=/srv/private-voip
if [[ -e "$CONTAINER" || -e "$MOUNT" ]]; then echo "this machine has a phone server already" >&2; exit 1; fi
random() { openssl rand -hex 16; }
PASSPHRASE="$(random) with spaces"
TOKEN="1|$(random)"
install -d -m 700 "$WORK"

# The volume, as deploy/luks/create-volume.sh makes it, but with no person to answer cryptsetup.
install -d -m 700 /var/lib/private-voip
truncate -s 1G "$CONTAINER"
printf '%s' "$PASSPHRASE" | cryptsetup luksFormat --batch-mode --type luks2 "$CONTAINER" -
printf '%s' "$PASSPHRASE" | cryptsetup open "$CONTAINER" private-voip
mkfs.ext4 -q /dev/mapper/private-voip
install -d -m 700 "$MOUNT"
chattr +i "$MOUNT"
mount /dev/mapper/private-voip "$MOUNT"
chmod 700 "$MOUNT"
install -d -o 70 -g 70 -m 700 "$MOUNT/postgres"
touch "$MOUNT/.private-voip-encrypted"
install -d -o 1000 -g 1000 -m 500 "$MOUNT/secrets"
for name in twilio-api-key-secret twilio-webhook-key-secret twilio-voice-key-secret ntfy-server-password; do random > "$MOUNT/secrets/$name"; done
openssl ecparam -name prime256v1 -genkey -noout -out "$MOUNT/secrets/vapid-private-key"
chown 1000:1000 "$MOUNT"/secrets/*
chmod 400 "$MOUNT"/secrets/*

# One certificate for the app and for the stand-in Coolify. The server trusts it.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=unlock-e2e \
  -addext "subjectAltName=DNS:$APP_HOST,DNS:localhost" -keyout "$WORK/key.pem" -out "$WORK/cert.pem"
cp "$WORK/cert.pem" /usr/local/share/ca-certificates/unlock-e2e.crt
update-ca-certificates

# What deploy/reminder/install.sh leaves; the timer isn't part of this test.
install -m 755 deploy/reminder/unlock-reminder.sh /usr/local/sbin/private-voip-unlock-reminder
sh deploy/unlock/install.sh "https://$APP_HOST" https://localhost:8443 "$UUID" <<< "$TOKEN"

# docker-compose.yml as Coolify deploys it: without Coolify's own key, with each $ in a label
# doubled (its default, which keeps Docker Compose from filling in variables there), with its
# network, and with the labels it gives the app for its domain (as seen on the live server).
sed -e '/exclude_from_hc:/d' -e '/^ *- traefik\./s/\$/$$/g' docker-compose.yml > "$WORK/docker-compose.yml"
route=https-0-$UUID-app-d2a5
cat > "$WORK/coolify.yml" <<YAML
services:
  app:
    networks: [resource]
    labels:
      - traefik.enable=true
      - traefik.docker.network=$UUID
      - traefik.http.routers.$route.entryPoints=https
      - traefik.http.routers.$route.rule=Host(\`$APP_HOST\`) && PathPrefix(\`/\`)
      - traefik.http.routers.$route.service=$route
      - traefik.http.routers.$route.tls=true
      - traefik.http.services.$route.loadbalancer.server.port=3000
  unlock:
    networks: [resource]
networks:
  resource:
    name: $UUID
    external: true
YAML
# shellcheck disable=SC2016  # Docker Compose reads $$ as $.
hash='$$2a$$10$$'$(printf 'a%.0s' {1..53})
cat > "$WORK/.env" <<ENV
COOLIFY_RESOURCE_UUID=$UUID
APP_HOST=$APP_HOST
APP_ORIGIN=https://$APP_HOST
POSTGRES_SUPERUSER_PASSWORD=$(random)
VOIP_OWNER_PASSWORD=$(random)
VOIP_APP_PASSWORD=$(random)
NTFY_BASE_URL=https://ntfy.example.com
NTFY_SERVER_HASH=$hash
NTFY_PHONE_HASH=$hash
NTFY_REMINDER_HASH=$hash
TWILIO_ACCOUNT_SID=AC11111111111111111111111111111111
TWILIO_PHONE_NUMBER=+15005550006
TWILIO_API_KEY_SID=SK22222222222222222222222222222222
TWILIO_WEBHOOK_KEY_ID=webhooks_sharedkey_E2E
TWILIO_VOICE_KEY_SID=SK33333333333333333333333333333333
TWILIO_TWIML_APP_SID=AP44444444444444444444444444444444
ANDROID_CERT_SHA256=$(printf 'A1:%.0s' {1..31})A1
ENV
docker network create "$UUID"

# The proxy, in the version and with the settings of the live server that matter here.
mkdir "$WORK/dynamic"
# A catch-all like the one Coolify can add for addresses that no app takes.
cat > "$WORK/dynamic/catchall.yml" <<YAML
http:
  routers:
    catchall: { entryPoints: [https], rule: "PathPrefix(\`/\`)", priority: 1, service: none, tls: {} }
  services:
    none: { loadBalancer: { servers: [] } }
YAML
cat > "$WORK/dynamic/tls.yml" <<YAML
tls:
  stores:
    default:
      defaultCertificate: { certFile: /work/cert.pem, keyFile: /work/key.pem }
YAML
docker run -d --name coolify-proxy --network "$UUID" -p 443:443 \
  -v "${DOCKER_SOCKET:-/var/run/docker.sock}:/var/run/docker.sock:ro" -v "$WORK:/work:ro" traefik:v3.8 \
  --entrypoints.https.address=:443 --providers.docker=true --providers.docker.exposedbydefault=false \
  --providers.file.directory=/work/dynamic --certificatesresolvers.letsencrypt.acme.tlschallenge=true

compose=(docker compose -p "$UUID" --project-directory "$PWD" --env-file "$WORK/.env" -f "$WORK/docker-compose.yml" -f "$WORK/coolify.yml")
"${compose[@]}" build --quiet volume-guard postgres migrate app unlock
"${compose[@]}" up -d app unlock

# Coolify's restart, as the helper asks for it: only with the token, and for this app only.
printf '%s\n' "${compose[@]}" > "$WORK/compose"
TOKEN=$TOKEN UUID=$UUID WORK=$WORK nohup node e2e/unlock/coolify.mjs > "$WORK/coolify.log" 2>&1 &

curl_app() { local path=$1; curl -fsS --noproxy '*' --resolve "$APP_HOST:443:127.0.0.1" "https://$APP_HOST$path"; }
export -f curl_app; export APP_HOST
timeout 90 bash -c 'until curl_app /healthz; do sleep 1; done'
timeout 10 bash -c 'until curl -sS -o /dev/null --noproxy "*" https://localhost:8443/; do sleep 1; done'

cat > e2e/unlock/.env <<ENV
APP_URL=https://$APP_HOST
UNLOCK_PASSPHRASE='$PASSPHRASE'
UNLOCK_CERT_SPKI=$(openssl x509 -in "$WORK/cert.pem" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
E2E_APP_CONTAINER=$UUID-app-1
ENV
# For whoever owns the checkout, who runs the test.
chown --reference=e2e/unlock/setup.sh e2e/unlock/.env
chmod 600 e2e/unlock/.env
