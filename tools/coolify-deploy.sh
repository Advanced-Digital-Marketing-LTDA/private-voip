#!/bin/sh
# Starts a Coolify deploy of the phone app and waits for it to finish.
# Needs COOLIFY_URL (https://your-coolify-domain), COOLIFY_APP_UUID and COOLIFY_API_TOKEN
# (token with the read and deploy permissions, limited to this resource).
set -eu

: "${COOLIFY_URL:?}" "${COOLIFY_APP_UUID:?}" "${COOLIFY_API_TOKEN:?}"
api="${COOLIFY_URL%/}/api/v1"
auth="Authorization: Bearer $COOLIFY_API_TOKEN"

deployment=$(curl -fsS -X POST -H "$auth" "$api/deploy?uuid=$COOLIFY_APP_UUID&force=false" \
  | jq -er '.deployments[0].deployment_uuid')
echo "deployment $deployment started"

# Up to 20 minutes: a deploy rebuilds the app, Postgres and checks images.
i=0
while [ "$i" -lt 120 ]; do
  status=$(curl -fsS -H "$auth" "$api/deployments/$deployment" | jq -er '.status')
  case "$status" in
    finished) echo "deployment $deployment finished"; exit 0 ;;
    failed|cancelled-by-user|skipped) echo "deployment $deployment ended: $status" >&2; exit 1 ;;
    *) echo "deployment $deployment: $status" ;;
  esac
  i=$((i + 1))
  sleep 10
done
echo "deployment $deployment still '$status' after 20 minutes" >&2
exit 1
