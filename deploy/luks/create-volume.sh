#!/bin/sh
# One-time setup of the encrypted volume for the phone app (run as root on the server).
# It creates an encrypted FILE, not a partition: no disk or partition is formatted,
# so nothing else on the server can be overwritten. It refuses to run if anything
# it would create already exists.
#
#   sh deploy/luks/create-volume.sh 20G
#
# cryptsetup asks you to type YES and to choose the passphrase. Keep the passphrase
# in your password manager: without it the data can't be read, by anyone.
set -eu

SIZE="${1:?usage: create-volume.sh <size, e.g. 20G>}"
CONTAINER=/var/lib/private-voip/volume.luks
MAPPER=private-voip
MOUNT=/srv/private-voip
MARKER="$MOUNT/.private-voip-encrypted"

fail() { echo "stopped: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run as root"
command -v cryptsetup >/dev/null || fail "cryptsetup isn't installed (apt-get install cryptsetup)"
command -v chattr >/dev/null || fail "chattr isn't installed (apt-get install e2fsprogs)"
[ ! -e "$CONTAINER" ] || fail "$CONTAINER already exists"
[ ! -e "/dev/mapper/$MAPPER" ] || fail "/dev/mapper/$MAPPER is already open"
if [ -e "$MOUNT" ]; then
  ! mountpoint -q "$MOUNT" || fail "$MOUNT is already a mount point"
  [ -z "$(ls -A "$MOUNT")" ] || fail "$MOUNT already has files in it"
fi

mkdir -p "$(dirname "$CONTAINER")"
chmod 700 "$(dirname "$CONTAINER")"
# The file didn't exist before (checked above), so removing it on failure is safe.
fallocate -l "$SIZE" "$CONTAINER" || { rm -f "$CONTAINER"; fail "not enough free space for $SIZE"; }
chmod 600 "$CONTAINER"

cryptsetup luksFormat --type luks2 "$CONTAINER"
cryptsetup open "$CONTAINER" "$MAPPER"
mkfs.ext4 -q -L private-voip "/dev/mapper/$MAPPER"

# While the volume is closed, the empty mount point is immutable, so nothing
# (Docker included) can create files there on the unencrypted disk.
mkdir -p "$MOUNT"
chmod 700 "$MOUNT"
chattr +i "$MOUNT"

mount "/dev/mapper/$MAPPER" "$MOUNT"
chmod 700 "$MOUNT"
mkdir "$MOUNT/postgres"
# Postgres runs as the postgres user of its Alpine image, uid and gid 70.
chown 70:70 "$MOUNT/postgres"
chmod 700 "$MOUNT/postgres"
touch "$MARKER"

echo "encrypted volume ready: $CONTAINER, open as /dev/mapper/$MAPPER, mounted on $MOUNT"
