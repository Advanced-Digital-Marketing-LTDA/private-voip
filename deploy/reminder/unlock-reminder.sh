#!/bin/sh
# Pushes "unlock the server" to the phone while the encrypted volume is locked.
# Runs from unlock-reminder.timer every 4 hours; does nothing once the volume is mounted.
# It doesn't touch the encrypted volume: ntfy runs without it, so the push still goes out.
set -eu

MOUNT="${MOUNT:-/srv/private-voip}"
ENV_FILE="${ENV_FILE:-/etc/private-voip/unlock-reminder.env}"
UNLOCK_ENV_FILE="${UNLOCK_ENV_FILE:-/etc/private-voip/unlock.env}"

[ -f "$MOUNT/.private-voip-encrypted" ] && exit 0

# shellcheck source=/dev/null
. "$ENV_FILE"
: "${NTFY_URL:?NTFY_URL missing in $ENV_FILE}"
: "${NTFY_REMINDER_PASSWORD:?NTFY_REMINDER_PASSWORD missing in $ENV_FILE}"
# deploy/unlock/install.sh writes the app's address, which shows the unlock screen.
# shellcheck source=/dev/null
. "$UNLOCK_ENV_FILE"
: "${APP_URL:?APP_URL missing in $UNLOCK_ENV_FILE}"

# The password goes to curl on stdin, not on the command line, so it never shows in ps.
printf 'user = "reminder:%s"\n' "$NTFY_REMINDER_PASSWORD" |
  curl --config - --fail --silent --show-error --max-time 20 \
    -H "Title: Phone server is locked" \
    -H "Priority: high" \
    -H "Tags: lock" \
    -H "Click: $APP_URL/" \
    --data "The server restarted. Tap to unlock it and bring calls and texts back." \
    "${NTFY_URL%/}/unlock" >/dev/null
