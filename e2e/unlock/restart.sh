#!/bin/bash
# What a restart of the server leaves behind (run as root): the volume locked, the containers
# that need it stopped, and the unlock container running.
set -euo pipefail
UUID=abcdefghijklmnopqrstuvwx
docker stop "$UUID-app-1" "$UUID-postgres-1"
umount /srv/private-voip
cryptsetup close private-voip
rm -f /var/lib/private-voip-unlock/tries
# As Coolify's nightly cleanup does to stopped containers.
if [[ "${1:-}" = cleaned ]]; then docker rm "$UUID-app-1" "$UUID-postgres-1" "$UUID-migrate-1" "$UUID-volume-guard-1"; fi
docker restart "$UUID-unlock-1"
