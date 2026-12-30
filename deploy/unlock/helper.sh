#!/bin/sh
# Unlocks the encrypted volume for the phone app's unlock screen. systemd starts it as root
# for each connection to /var/lib/private-voip-unlock/socket, which only the unlock container
# can open; standard input and output are that connection.
#
# In:  a command on the first line: status, unlock or start. After unlock, the passphrase on
#      the second. unlock.sh reads that line itself, so it's never in a variable, a file, a
#      log or a command line here.
# Out: one line: locked, open, starting, wrong <tries left>, limited <minutes>, failed, or
#      refused <Coolify's HTTP status, 000 if it couldn't be reached>.
#      An error of the helper itself gives no answer; systemd's log says why.
set -eu
umask 077

MOUNT="${MOUNT:-/srv/private-voip}"
ENV_FILE="${ENV_FILE:-/etc/private-voip/unlock.env}"
STATE_DIR="${STATE_DIR:-/var/lib/private-voip-unlock}"
UNLOCK_SH="${UNLOCK_SH:-/usr/local/lib/private-voip/unlock.sh}"
TRIES="$STATE_DIR/tries"
MAX_TRIES=5
WINDOW=3600

is_open() { [ -f "$MOUNT/.private-voip-encrypted" ]; }

# Coolify restarts this app only: the token is limited to it, and the address names it.
start_app() {
  # shellcheck source=/dev/null
  . "$ENV_FILE"
  : "${COOLIFY_URL:?missing in $ENV_FILE}" "${COOLIFY_APP_UUID:?missing in $ENV_FILE}" "${COOLIFY_TOKEN:?missing in $ENV_FILE}"
  # The token goes to curl on stdin, not on the command line, so it never shows in ps.
  # When Coolify can't be reached, curl prints 000 and says why in the log.
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$COOLIFY_TOKEN" |
    curl --config - --silent --show-error --max-time 30 --request POST --output /dev/null --write-out '%{http_code}' \
      "${COOLIFY_URL%/}/api/v1/applications/$COOLIFY_APP_UUID/restart") || true
  if [ "$code" = 200 ]; then
    echo starting
  else
    echo "Coolify didn't restart the phone app: status $code" >&2
    echo "refused $code"
  fi
}

unlock() {
  if is_open; then echo open; return; fi
  [ -f "$UNLOCK_SH" ] || { echo "$UNLOCK_SH is missing" >&2; exit 1; }
  now=$(date +%s)
  # Only wrong passphrases of the last hour count.
  touch "$TRIES"
  awk -v since="$((now - WINDOW))" '$1 > since' "$TRIES" > "$TRIES.next"
  mv -T "$TRIES.next" "$TRIES"
  count=$(wc -l < "$TRIES")
  if [ "$count" -ge "$MAX_TRIES" ]; then
    oldest=$(head -n 1 "$TRIES")
    echo "limited $(((oldest + WINDOW - now + 59) / 60))"
    return
  fi
  # Counted before it's tried, so it still counts if this script is stopped before the answer.
  echo "$now" >> "$TRIES"
  status=0
  sh "$UNLOCK_SH" >&2 || status=$?
  # cryptsetup's own status for a wrong passphrase, passed on by unlock.sh.
  if [ "$status" = 2 ]; then
    echo "wrong $((MAX_TRIES - count - 1))"
    return
  fi
  if [ "$status" != 0 ] || ! is_open; then
    # unlock.sh failed without judging the passphrase, so nothing was learned about it.
    sed -i '$d' "$TRIES"
    echo "unlock.sh ended with status $status" >&2
    echo failed
    return
  fi
  rm "$TRIES"
  start_app
}

IFS= read -r command
case "$command" in
  status) if is_open; then echo open; else echo locked; fi ;;
  unlock)
    # One at a time, so that every try is counted.
    exec 9> "$STATE_DIR/lock"
    flock 9
    unlock
    # Closing a socket with the passphrase still unread would drop the answer too.
    cat > /dev/null
    ;;
  start) if is_open; then start_app; else echo locked; fi ;;
  *) echo "unknown command" >&2; exit 1 ;;
esac
