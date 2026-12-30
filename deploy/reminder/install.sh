#!/bin/sh
# Installs the unlock reminder (run as root, from the repo root):
#
#   sh deploy/reminder/install.sh https://PUSH_HOST
#
# Creates /etc/private-voip/unlock-reminder.env with a new random password for the
# ntfy user "reminder" (kept if the file already exists), installs the script and the
# systemd timer, and starts the timer. Nothing else on the server changes.
set -eu

fail() { echo "stopped: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run as root"
[ "$#" = 1 ] || fail "usage: sh deploy/reminder/install.sh https://PUSH_HOST"
case "$1" in https://*) ;; *) fail "the push URL must start with https://" ;; esac
command -v curl >/dev/null || fail "curl is missing"
command -v openssl >/dev/null || fail "openssl is missing"
command -v systemctl >/dev/null || fail "systemd is missing"

ENV_FILE=/etc/private-voip/unlock-reminder.env
install -d -m 700 /etc/private-voip
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  printf 'NTFY_URL=%s\nNTFY_REMINDER_PASSWORD=%s\n' "$1" "$(openssl rand -hex 32)" > "$ENV_FILE"
fi
chmod 600 "$ENV_FILE"

install -m 755 deploy/reminder/unlock-reminder.sh /usr/local/sbin/private-voip-unlock-reminder
install -m 644 deploy/reminder/unlock-reminder.service deploy/reminder/unlock-reminder.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now unlock-reminder.timer

echo "installed. Next: hash the password in $ENV_FILE for Coolify's NTFY_REMINDER_HASH (see deploy/README.md)."
[ -f /etc/private-voip/unlock.env ] || echo "The reminder can't be sent until deploy/unlock/install.sh has run: it links to the app."
