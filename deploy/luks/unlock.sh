#!/bin/sh
# Opens and mounts the encrypted volume after the server restarts (run as root).
# Until this runs, the phone app's database stays stopped.
#
#   sh deploy/luks/unlock.sh
#
# Then restart the phone app's resource in Coolify.
set -eu

CONTAINER=/var/lib/private-voip/volume.luks
MAPPER=private-voip
MOUNT=/srv/private-voip

fail() { echo "stopped: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run as root"
[ -f "$CONTAINER" ] || fail "$CONTAINER doesn't exist"
! mountpoint -q "$MOUNT" || fail "$MOUNT is already mounted"

[ -e "/dev/mapper/$MAPPER" ] || cryptsetup open "$CONTAINER" "$MAPPER"
# On any failure below, lock the volume again so it isn't left open unmounted.
mount "/dev/mapper/$MAPPER" "$MOUNT" || { cryptsetup close "$MAPPER"; fail "mount failed; locked the volume again"; }
[ -f "$MOUNT/.private-voip-encrypted" ] || { umount "$MOUNT"; cryptsetup close "$MAPPER"; fail "the volume opened but has no marker file; locked it again"; }

echo "unlocked: $MOUNT is mounted. Restart the phone app in Coolify."
