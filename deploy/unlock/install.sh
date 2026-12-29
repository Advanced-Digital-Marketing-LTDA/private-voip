#!/bin/sh
# Installs the unlock helper (run as root, from the repo root):
#
#   sh deploy/unlock/install.sh https://APP_HOST https://COOLIFY_HOST RESOURCE_UUID
#
# It asks for a Coolify API token with only the deploy permission, limited to the phone app.
# Creates /etc/private-voip/unlock.env (root only) and /var/lib/private-voip-unlock, installs
# the helper with a copy of deploy/luks/unlock.sh, its systemd socket, and the reminder script
# that links to the unlock screen. Nothing else on the server changes. Running it again
# replaces the settings and the installed files.
set -eu

fail() { echo "stopped: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run as root"
[ "$#" = 3 ] || fail "usage: sh deploy/unlock/install.sh https://APP_HOST https://COOLIFY_HOST RESOURCE_UUID"
for url in "$1" "$2"; do
  printf '%s\n' "$url" | grep -Eqx 'https://[A-Za-z0-9.-]+(:[0-9]+)?' || fail "$url must be https:// and a host name, with no path"
done
printf '%s\n' "$3" | grep -Eqx '[a-z0-9]{20,}' || fail "$3 isn't a Coolify resource UUID"
for tool in cryptsetup curl flock systemctl; do
  command -v "$tool" >/dev/null || fail "$tool is missing"
done
[ -f /usr/local/sbin/private-voip-unlock-reminder ] || fail "install the reminder first (deploy/reminder/install.sh)"

if [ -t 0 ]; then
  trap 'stty echo' EXIT
  stty -echo
  printf 'Coolify API token (hidden): '
fi
IFS= read -r token
if [ -t 0 ]; then stty echo; trap - EXIT; echo; fi
printf '%s\n' "$token" | grep -Eqx '[0-9]+\|[A-Za-z0-9]+' || fail "that isn't a Coolify API token (a number, |, then letters and digits)"

umask 077
install -d -m 700 /etc/private-voip
cat > /etc/private-voip/unlock.env.next <<ENV
APP_URL='$1'
COOLIFY_URL='$2'
COOLIFY_APP_UUID='$3'
COOLIFY_TOKEN='$token'
ENV
mv -T /etc/private-voip/unlock.env.next /etc/private-voip/unlock.env

install -d -m 755 /var/lib/private-voip-unlock /usr/local/lib/private-voip
install -m 755 deploy/luks/unlock.sh /usr/local/lib/private-voip/unlock.sh
install -m 755 deploy/unlock/helper.sh /usr/local/sbin/private-voip-unlock-helper
install -m 755 deploy/reminder/unlock-reminder.sh /usr/local/sbin/private-voip-unlock-reminder
install -m 644 deploy/unlock/private-voip-unlock.socket deploy/unlock/private-voip-unlock@.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable private-voip-unlock.socket
systemctl restart private-voip-unlock.socket

echo "installed. After the deploy, check it with: sh deploy/unlock/check.sh"
