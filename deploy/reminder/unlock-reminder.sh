#!/bin/sh
# Pushes "unlock the server" to the phone while the encrypted volume is locked.
# Runs from unlock-reminder.timer every 30 minutes; does nothing once the volume is mounted.
# It doesn't touch the encrypted volume: ntfy runs without it, so the push still goes out.
set -eu

MOUNT="${MOUNT:-/srv/private-voip}"
ENV_FILE="${ENV_FILE:-/etc/private-voip/unlock-reminder.env}"

[ -f "$MOUNT/.private-voip-encrypted" ] && exit 0

# shellcheck source=/dev/null
. "$ENV_FILE"
: "${NTFY_URL:?NTFY_URL missing in $ENV_FILE}"
: "${NTFY_REMINDER_PASSWORD:?NTFY_REMINDER_PASSWORD missing in $ENV_FILE}"

# The password goes to curl on stdin, not on the command line, so it never shows in ps.
printf 'user = "reminder:%s"\n' "$NTFY_REMINDER_PASSWORD" |
  curl --config - --fail --silent --show-error --max-time 20 \
    -H "Title: Phone server is locked" \
    -H "Priority: high" \
    -H "Tags: lock" \
    --data "The server restarted. Run deploy/luks/unlock.sh on it to bring calls and texts back." \
    "${NTFY_URL%/}/unlock" >/dev/null
