# Server setup (PHONE-2)

The phone app runs as one Coolify Docker Compose resource on the Contabo server:

| Service | What |
| --- | --- |
| `app` | Node server (`server/`). Before it starts it runs the startup check below; it serves the web app (passkey sign-in, device keys, texts) and `GET /healthz`. |
| `postgres` | Postgres 18.7 with the roles from `deploy/postgres/10-roles.sh`. Internal network only, no published port. |
| `ntfy` | Private push server for the phone. It isn't on the encrypted volume, so it can send the unlock reminder while the volume is locked. It keeps messages in memory only (24 hours, for a phone that is offline); its disk holds only the user list. |
| `unlock` | The unlock screen. It answers at the app's own address while `app` isn't running, asks for the volume's passphrase and a passkey, and hands them to the unlock helper on the server (below). It isn't on the encrypted volume and has no database, secret or Docker access. |
| `volume-guard` | Exits with an error if the encrypted volume isn't mounted, so `postgres` never starts on the plain disk. |
| `checks` | Its image build runs the config check; Coolify's deploy fails if the check fails. |

Nothing in this stack touches other apps on the server: no host ports, no shared networks, no changes to Traefik beyond the two domains Coolify adds for this resource and a second, lower-priority route for the app's own domain, which leads to `unlock`.

## The three database checks

1. **Port check** (`tools/port-check.mjs`): after every deploy, GitHub Actions (`.github/workflows/deploy.yml`) connects to the server's port 5432 from outside. It passes only if the connection is refused; otherwise the workflow stops the app through Coolify's API and fails.
2. **Startup check** (`server/src/dbSafety.ts`): the app exits before serving anything if its database user is a superuser, owns any table (directly or through a role), or can log in without a password (the app tries a login with a random wrong password; a server that lets it in fails the check). If the check can't run, the app doesn't start either.
3. **Config check** (`tools/check-compose.mjs`): fails if `docker-compose.yml` publishes Postgres in any way: ports on `postgres`, port 5432 forwarded by any service, any port published by a service on Postgres's network, host network, a non-internal or external network, proxy labels, or a Coolify domain variable for it. It runs in CI and inside the `checks` image build on every Coolify deploy.

## Roles

| Role | Used by | Can |
| --- | --- | --- |
| `postgres` | nobody after setup | superuser |
| `voip_owner` | migrations only | owns schema `app` and its tables |
| `voip_app` | the app (`DATABASE_URL`) | read and write rows in `app`; can't create, alter or drop tables |

The roles are created once, the first time Postgres starts on an empty volume.

## Encrypted volume (deploy/luks)

An encrypted file, `/var/lib/private-voip/volume.luks` (LUKS2), opened as `/dev/mapper/private-voip` and mounted on `/srv/private-voip`. It's a file, not a partition, so no disk gets formatted. While it's closed, `/srv/private-voip` is an empty immutable folder, so Docker can't write data to the plain disk there.

The passphrase isn't stored on the server. After every server restart, open the app, in the browser or on the phone: it says that the server is locked. Paste the passphrase, press **Unlock** and confirm with your passkey. The volume opens, Coolify starts the app's containers, and the screen turns into the app when they're up.

In a terminal it works too. Then restart the app in Coolify, or press **Start the phone app** on the unlock screen:

```sh
sh /usr/local/lib/private-voip/unlock.sh    # as root, from any folder; the unlock helper below installs it
```

Before the unlock helper is installed, run `sh deploy/luks/unlock.sh` in a copy of this repo, or open the volume by hand, as root:

1. `mountpoint /srv/private-voip`. If it says `is a mountpoint`, the volume is already open: go to step 4.
2. `cryptsetup open /var/lib/private-voip/volume.luks private-voip`. It asks for the passphrase; after a wrong one, run it again. `private-voip already exists` means it's open but not mounted: go on. Stop at any other error.
3. `mount /dev/mapper/private-voip /srv/private-voip`. If this fails, lock the volume again with `cryptsetup close private-voip` and stop.
4. `ls /srv/private-voip/.private-voip-encrypted`. Restart the app only if this prints the path.

If the app's address shows "Site not available" instead of the unlock screen, unlock in a terminal as above, then look for the reason. These four commands only read, and print neither the passphrase nor the token:

```sh
uptime -s                                              # when the server last started
systemctl is-active private-voip-unlock.socket         # active; if not, follow the unlock helper's steps below
docker ps --filter volume=/var/lib/private-voip-unlock --format '{{.Names}} {{.Status}}'    # one running container; if there's none, its log in Coolify says why
# Host(`APP_HOST`), with the app's host name; if it shows a $, follow step 1 of the unlock helper below and redeploy
docker ps -q --filter volume=/var/lib/private-voip-unlock | xargs -r docker inspect -f '{{index .Config.Labels "traefik.http.routers.private-voip-unlock.rule"}}'
```

Until then the phone app is down (texts missed meanwhile are pulled from Twilio later, PHONE-5; calls aren't answered). The unlock reminder below pushes to your phone 5 minutes after boot and every 4 hours until the volume is unlocked.

### Check before creating it (changes nothing)

```sh
df -h /var/lib                         # free space on the disk that will hold the file
lsblk                                  # disks and partitions; none of them is changed
findmnt /srv/private-voip; ls -la /srv/private-voip /var/lib/private-voip   # should not exist
command -v cryptsetup chattr
```

### Create it

```sh
apt-get install cryptsetup             # only if `command -v cryptsetup` printed nothing
sh deploy/luks/create-volume.sh 20G
```

### Unlock reminder (deploy/reminder)

A systemd timer on the server runs `unlock-reminder.sh`: if `/srv/private-voip` has no marker file (volume locked), it publishes "Phone server is locked" to the ntfy topic `unlock` as user `reminder`, which may only publish there. Its password is in `/etc/private-voip/unlock-reminder.env` (root only, never in the repo or chat). Install it before the Coolify steps, since its hash goes into Coolify:

```sh
sh deploy/reminder/install.sh https://NTFY_HOST
cat /etc/private-voip/unlock-reminder.env        # copy NTFY_REMINDER_PASSWORD for the next command
docker run --rm -it binwiederhier/ntfy:v2.39.0 user hash   # paste it; put the hash in Coolify as NTFY_REMINDER_HASH
```

On the phone, in the ntfy app, subscribe to topic `unlock` on `https://NTFY_HOST` with the `phone` user.

It sends nothing until the unlock helper below is installed too: the push links to the app, and that install saves the app's address.

### Unlock helper (deploy/unlock)

A systemd socket, `/var/lib/private-voip-unlock/socket`, which only the `unlock` container's user can open. Each connection starts `helper.sh` as root, which can do three things: say whether the volume is open, run a copy of `deploy/luks/unlock.sh` with the passphrase on its standard input, and ask Coolify to restart this one app. Five wrong passphrases in an hour stop the sixth until the hour is over; `unlock.sh` in a terminal has no limit.

- The passphrase goes from the app over HTTPS to `unlock`, through the socket, to `cryptsetup`. It's never in a file, a log, a command line or an address.
- `unlock` passes a passphrase on only with a fresh answer from one of your passkeys. It checks that against a copy of their public keys (volume `unlock-passkeys`), which the app writes when it starts and when you add a passkey. Public keys can't sign in.
- `/etc/private-voip/unlock.env` (root only) holds the app's address, Coolify's address, the resource's UUID and the Coolify token.

Install it after the reminder, before the deploy that adds `unlock`:

1. Coolify → this resource → Environment Variables: add `APP_HOST`, the app's host name without `https://`. In the resource's settings, turn off **Escape special characters in labels**: while it's on, the unlock screen's route is the text `${APP_HOST}` instead of the host name, and the address shows "Site not available" while the app is down.
2. Coolify → Keys & Tokens → new token with **deploy** only, limited to this resource.
3. On the server, as root. Only the `deploy` folder is needed, and it can be deleted after step 4. `COMMIT` is the full id of the commit on `main` that you deploy, so the server gets the same version as the app:

   ```sh
   mkdir /root/voip-setup && cd /root/voip-setup
   curl -fsSL https://github.com/Advanced-Digital-Marketing-LTDA/private-voip/archive/COMMIT.tar.gz | tar xz --strip-components=1 --wildcards '*/deploy'
   sh deploy/unlock/install.sh https://APP_HOST https://COOLIFY_HOST RESOURCE_UUID    # asks for the token, hidden
   ```

4. Deploy, then check it. This changes nothing, and prints `ready: …` or what to fix:

   ```sh
   sh deploy/unlock/check.sh
   ```

5. Test the reminder: `MOUNT=/nonexistent /usr/local/sbin/private-voip-unlock-reminder` sends one now.

To see what the helper did: `journalctl -u 'private-voip-unlock*'`.

## Coolify

1. New resource → Docker Compose → this repo, branch `main`, base directory `/`, compose file `/docker-compose.yml`. Turn **Auto Deploy off**: deploys go through GitHub Actions so the port check runs after each one. Leave **Connect to Predefined Network** off.
2. Domains: `app` → `https://APP_HOST:3000`, `ntfy` → `https://NTFY_HOST:80`. Each service gets its own domain entry.
3. Environment variables (generate each password with `openssl rand -hex 32`):

   | Variable | Value |
   | --- | --- |
   | `POSTGRES_SUPERUSER_PASSWORD` | new password |
   | `VOIP_OWNER_PASSWORD` | new password (hex only: it goes into a URL) |
   | `VOIP_APP_PASSWORD` | new password (hex only: it goes into a URL) |
   | `NTFY_BASE_URL` | `https://NTFY_HOST` |
   | `APP_ORIGIN` | `https://APP_HOST` (passkeys are tied to it, so changing it later means adding passkeys again) |
   | `APP_HOST` | the same address without `https://`, for the unlock screen's route |
   | `NTFY_SERVER_HASH` / `NTFY_PHONE_HASH` / `NTFY_REMINDER_HASH` | bcrypt hashes from `docker run --rm -it binwiederhier/ntfy:v2.39.0 user hash`. With **Literal** on in Coolify, paste the hash as it is; with it off, write each `$` as `$$`. `ntfy` doesn't start if any of the three isn't a valid hash; with a valid hash of another password it starts and refuses the login |

4. Settings → API: turn on API access. Keys & Tokens → new token with **read** and **deploy** only, limited to this resource.

## GitHub (repo settings → Secrets and variables → Actions)

| Name | Kind | Value |
| --- | --- | --- |
| `COOLIFY_URL` | variable | `https://` + your Coolify dashboard domain |
| `COOLIFY_APP_UUID` | variable | the new resource's UUID (in its Coolify URL) |
| `COOLIFY_API_TOKEN` | secret | the token from Coolify step 4 |
| `SERVER_ADDRESS` | secret | the server's public IP address (not a domain behind a proxy) |

Then run the **deploy** workflow (Actions → deploy → Run workflow).

## Passkeys (PHONE-3)

There is no sign-up page. Every route except `/healthz`, `/login`, `/enroll`, `/auth.js`, `/sw.js`, `/.well-known/assetlinks.json` and the passkey steps under `/api/auth/` answers 401 without a passkey session. To add a passkey, first or later (for example after losing one):

1. Coolify → the resource → Terminal → the `app` container, then run `node dist/src/bin/enroll.js`.
2. It prints a link like `https://APP_HOST/enroll#…`. Open it within 15 minutes on the device that should hold the passkey, name the passkey, and add it. The link works once.

Sessions last 30 days; **Sign out** on the home page ends one.

## Device keys and the recovery key (PHONE-4)

Your history will be readable only on devices you approve. Nothing to set in Coolify; the deploy adds two tables.

1. **First device:** sign in, then **Set up encryption** on the home page. It shows a recovery key once. Save it in your password manager, paste it back, and press **Finish setup**.
2. **Another device or browser:** sign in there. It shows an eight-character code and waits. On a device that's already approved, the home page lists it with its code; press **Approve** only if the codes match. Or enter the recovery key on the new device instead.
3. **Reject** removes a device that's waiting.

The server keeps only public keys and sealed copies of the account key. A device's own key stays in that browser's storage, so clearing the site data makes the browser a new device that needs approving again. Losing every approved device and the recovery key means losing the history.

## Inbound texts (PHONE-5)

Texts to the number reach `POST /twilio/sms`. The app checks Twilio's signature (HMAC-SHA256 with this app's own webhook shared key), seals the text to the account key and stores only the sealed copy, once per message id. Anything else gets 403. At start and every 5 minutes it also lists the texts Twilio received since the last run (less a day of overlap) with a restricted API key, and stores any it missed while it was down.

The app won't start until steps 1 to 4 are done, so do them before merging. Steps 1 and 2 add new Twilio keys and a rule that covers only URLs under `https://APP_HOST/twilio/`; nothing else on the account changes.

1. **Catch-up key.** Twilio Console → Settings → Account settings → API keys & auth tokens → Create API key, region **United States** (restricted keys exist only there) → type **Restricted**, name `private-voip catch-up`. Under Permissions → Messaging → Messages, tick only **list** and **read**: the catch-up lists messages, which **read** alone doesn't allow. Keep its SID (`SK…`) and secret; the secret is shown only once. Permissions → **Comms** → Messages is a different product and doesn't work. To see or set what Twilio stores for the key (it needs the Auth Token, from the Console home page):

   ```sh
   read -rsp 'Auth Token: ' AT; echo
   curl -s -X POST "https://iam.twilio.com/v1/Keys/SK_SID" -u "AC_SID:$AT" \
     --data-urlencode 'Policy={"allow":["/twilio/messaging/messages/list","/twilio/messaging/messages/read"]}'
   unset AT
   ```

   The answer's `policy` must list exactly those two.
2. **Webhook shared key, setting and rule** (Twilio's webhook configuration API; there is no Console page for it). On the server, as root, with a Standard API key in `KEY` and `SECRET` (Console → API keys & auth tokens; keep it until step 5 is done, then delete it). The open encrypted volume and `/srv/private-voip/secrets` from step 3's first line must exist. The shared key's secret goes straight into its file and is never shown:

   ```sh
   # Shared key: its secret goes straight into the file.
   R=$(curl -s -X POST https://webhooks.twilio.com/v1/Webhooks/SharedKeys -u "$KEY:$SECRET" -H 'Content-Type: application/json' -d '{"friendlyName":"private-voip"}')
   SHARED_KEY_ID=$(printf '%s' "$R" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
   printf '%s' "$R" | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' | sh -c 'umask 077; cat > /srv/private-voip/secrets/twilio-webhook-key-secret'
   unset R; echo "$SHARED_KEY_ID"   # webhooks_sharedkey_…: this is TWILIO_WEBHOOK_KEY_ID

   # Setting that signs with it.
   SETTING_ID=$(curl -s -X POST https://webhooks.twilio.com/v1/Webhooks/Settings -u "$KEY:$SECRET" -H 'Content-Type: application/json' \
     -d '{"friendlyName":"private-voip","auth":{"source":"INLINE","value":{"scheme":"NONE"}},"signature":{"type":"SHARED_KEY","sharedKeyId":"'"$SHARED_KEY_ID"'","algorithm":"HMAC_SHA256"}}' \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
   echo "$SETTING_ID"   # webhooks_setting_…

   # Rule: use that setting only for this app's Twilio URLs.
   OPERATION_ID=$(curl -s -D - -o /dev/null -X POST https://webhooks.twilio.com/v1/Webhooks/Rules -u "$KEY:$SECRET" -H 'Content-Type: application/json' \
     -d '{"matchType":"PREFIX_MATCH","prefix":"https://APP_HOST/twilio/","settings":[{"settingId":"'"$SETTING_ID"'","percentage":100}]}' \
     | awk -F': ' 'tolower($1)=="operation-id"{print $2}' | tr -d '\r')
   echo "$OPERATION_ID"   # webhooks_operation_…

   # Repeat until "status" is COMPLETED (usually under 90 seconds).
   curl -s https://webhooks.twilio.com/v1/Webhooks/Operations/$OPERATION_ID -u "$KEY:$SECRET"
   ```

   Each `echo` must print an id. If one prints nothing, run the command before it without the `| python3 …` or `| awk …` part to see Twilio's error.

3. **Secret files** on the server, on the encrypted volume (it must be open). The `read` waits for you to paste the catch-up key's secret (hidden) and press Enter; the shared key's file comes from step 2:

   ```sh
   sudo install -d -o 1000 -g 1000 -m 500 /srv/private-voip/secrets
   sudo bash -c 'umask 077; IFS= read -rs s; printf "%s\n" "$s" > /srv/private-voip/secrets/twilio-api-key-secret'      # catch-up key secret
   sudo chown 1000:1000 /srv/private-voip/secrets/twilio-*
   sudo chmod 400 /srv/private-voip/secrets/twilio-*
   # Must print DIFFERENT.
   sudo cmp -s /srv/private-voip/secrets/twilio-api-key-secret /srv/private-voip/secrets/twilio-webhook-key-secret && echo SAME || echo DIFFERENT
   ```

   To replace a secret later, write its file again the same way (as root) and restart the app in Coolify.

4. **Coolify** environment variables:

   | Variable | Value |
   | --- | --- |
   | `TWILIO_ACCOUNT_SID` | the account SID (`AC…`) |
   | `TWILIO_PHONE_NUMBER` | the number, such as `+14635550123` |
   | `TWILIO_API_KEY_SID` | the catch-up key's SID (`SK…`) |
   | `TWILIO_WEBHOOK_KEY_ID` | the shared key id (`webhooks_sharedkey_…`) |

5. After the deploy: Twilio Console → the number → Messaging → **A message comes in** → Webhook, `https://APP_HOST/twilio/sms`, HTTP POST. If the number is in a Messaging Service (its texts show an `MG…` `messaging_service_sid`), keep it there (an A2P campaign works through the service) and set the service to use the number's webhook: Messaging → Services → the service → Integration → Incoming Messages → **Defer to sender's webhook**, or `curl -X POST https://messaging.twilio.com/v1/Services/MG_SID -u "$KEY:$SECRET" --data-urlencode UseInboundWebhookOnNumber=true`. That changes where every number in that service sends incoming texts, so list the service's numbers first. Texts holding a one-time code can fail with Twilio error 30038 (OTP Message Body Filtered) before they reach the app, even on a Full account; Twilio Support can allow them for the number. Then delete the Standard key from step 2 and run `unset KEY SECRET`. Text the number; `select twilio_sid, received_via from app.messages` should show one row. To check the catch-up, stop the `app` container, text the number, start it again: the text appears with `received_via` = `catch-up` and the log shows `catch_up_done`.

## Reading and sending texts (PHONE-6)

On an approved device, the home page shows **Messages**: your history, opened in the browser with the account key, grouped by the other person's number. Pick a conversation or type a number with its country code, write the text and press **Send**. The app sends it through Twilio from `TWILIO_PHONE_NUMBER`. Once Twilio accepts it, the app seals the sent copy to the account key and stores only that, so it shows on every approved device. A pending device, or a session with no device, can neither read history nor send.

Nothing changes in Coolify: no new variables, secret files or domains; the deploy adds one schema change to this app's own database.

Before merging, give the catch-up key (PHONE-5 step 1) the permission to send. Console: the key → Permissions → Messaging → Messages, tick **create** as well as **list** and **read**. Or with the Auth Token:

```sh
read -rsp 'Auth Token: ' AT; echo
curl -s -X POST "https://iam.twilio.com/v1/Keys/SK_SID" -u "AC_SID:$AT" \
  --data-urlencode 'Policy={"allow":["/twilio/messaging/messages/list","/twilio/messaging/messages/read","/twilio/messaging/messages/create"]}'
unset AT
```

The answer's `policy` must list exactly those three. Without **create**, Send shows Twilio's refusal and nothing is stored. Texts to US numbers also need the number's A2P 10DLC campaign (the Messaging Service from PHONE-5 step 5) to be approved; Twilio's error code says if it isn't.

After the deploy, send a text from the web app: `select direction, received_via from app.messages order by arrived_at desc limit 1` shows `outbound | sent`, and the text appears on your other approved devices after **Refresh**.

## Picture messages (PHONE-7)

Texts can carry pictures both ways. Twilio keeps its own copy of every file on a text, received or sent, until it's deleted; the app deletes each one once it has what it needs:

- **Received:** for each file on an incoming text, the app downloads it from Twilio, seals it to the account key, stores only the sealed copy, then deletes Twilio's copy. A file that fails is tried again every 5 minutes, with the catch-up; the text itself is stored either way. Texts that arrived before this deploy are checked once the same way, so pictures Twilio still holds for them are sealed and deleted too.
- **Sent:** pick JPEG, PNG or GIF pictures (10 at most, 5 MB in all) next to **Send**. Twilio only takes outbound pictures as a link it downloads after accepting the text, so each file waits in the app's memory behind a random link (`https://APP_HOST/twilio/media?t=…`). The link stops working once Twilio has finished with the text, or after 15 minutes, whichever comes first; an app restart also ends it. The file is never written to disk or the database as it is. The sealed copy is stored as soon as Twilio accepts the text, and Twilio's copy is deleted once the text reaches a final status (sent, delivered, undelivered, failed or canceled).

Devices open the sealed files in the browser. JPEG, PNG, GIF, WebP and BMP show as pictures; anything else is offered as a download.

Nothing changes in Coolify: no new variables, secret files or domains; the deploy adds one table and one column to this app's own database. The `/twilio/media` links are under the webhook rule's `https://APP_HOST/twilio/` prefix, which only decides how Twilio signs requests it sends; Twilio's downloads of these links need no signature.

Before merging, give the key from PHONE-5 step 1 the three Messages media permissions, on top of the three it has. Console: the key → Permissions → Messaging, tick the Messages media permissions **list**, **read** and **delete**. Or with the Auth Token:

```sh
read -rsp 'Auth Token: ' AT; echo
curl -s -X POST "https://iam.twilio.com/v1/Keys/SK_SID" -u "AC_SID:$AT" \
  --data-urlencode 'Policy={"allow":["/twilio/messaging/messages/list","/twilio/messaging/messages/read","/twilio/messaging/messages/create","/twilio/messaging/messages.media/list","/twilio/messaging/messages.media/read","/twilio/messaging/messages.media/delete"]}'
unset AT
```

The answer's `policy` must list exactly those six. Without them, incoming pictures stay on Twilio and the app logs `media_sync_failed` every 5 minutes until they're added; texts still arrive.

After the deploy:

1. Send a picture to the number. `select message_sid, n, twilio_media_sid from app.media` shows one row per file, and it shows on your approved devices.
2. Send a picture from the web app. It shows on your other approved devices after **Refresh**. Within 5 minutes of its delivery, `select twilio_sid, twilio_media_cleared_at from app.messages order by arrived_at desc limit 1` has a time in the second column.
3. For either text, Twilio should list no media left (`MM_SID` is the text's `twilio_sid`); the answer's `media_list` must be `[]`:

   ```sh
   read -rsp 'Auth Token: ' AT; echo
   curl -s "https://api.twilio.com/2010-04-01/Accounts/AC_SID/Messages/MM_SID/Media.json" -u "AC_SID:$AT"
   unset AT
   ```

## Notifications (PHONE-8)

Approved browsers can get a Web Push notification when a text comes in, and when a call comes in once calls reach the server (PHONE-9). The push says only **New text** or **Incoming call**. It never carries a sender, a number or any words of the text. The payload is `{"kind":"text"}` or `{"kind":"call"}`, encrypted for the browser (RFC 8291). The push service (Google, Mozilla, Apple or Microsoft, depending on the browser) still sees when a push is sent and its size. Opening the notification opens the app, which reads the sealed history as before.

The app signs each push with its own VAPID key (RFC 8292), a P-256 key kept on the encrypted volume. The app won't start until the key file exists, so create it before merging, with the volume open:

```sh
sudo bash -c 'umask 077; openssl ecparam -name prime256v1 -genkey -noout -out /srv/private-voip/secrets/vapid-private-key'
sudo chown 1000:1000 /srv/private-voip/secrets/vapid-private-key
sudo chmod 400 /srv/private-voip/secrets/vapid-private-key
```

Nothing changes in Coolify: no new variables or domains. The deploy adds one table to this app's own database. The app posts pushes only to the push services' own hosts (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`, `*.notify.windows.com`), never to another address a browser hands it.

Notifications belong to the device, not the session: signing out doesn't stop them. **Turn off notifications** first, or remove the device.

Replacing the key turns off every browser's notifications until each one turns them on again.

After the deploy, on each approved device or browser:

1. Open the app. Under **Notifications**, press **Turn on notifications** and allow them when the browser asks. On iPhone and iPad, add the app to the Home Screen first and open it from there; Safari only allows notifications that way.
2. Text the number. The device shows **New text** with nothing else; `select count(*) from app.push_subscriptions` counts one row per device with notifications on.
3. **Turn off notifications** removes that device's row. Removing a device removes its row too. A browser that drops its subscription is removed the next time a push gets a 404 or 410 from its push service.

## Calls (PHONE-9)

On an approved device, the home page shows **Calls**. Type a number with its country code and press **Call**: the call goes out from `TWILIO_PHONE_NUMBER`, which is the caller ID. A call to the number rings the phone app and every approved browser that has the page open, for the ring time set in the phone app; the first to press **Answer** takes it. **Decline** on any of them ends the call for the caller, and so does nobody answering: there's no voicemail. Each call also sends browsers the **Incoming call** notification, but a browser rings only while the page is open, so tapping the notification doesn't pick up a call that is already ringing.

While it rings, the caller waits in a Twilio conference of their own and hears a ringing sound; whoever answers joins it. To Twilio and the caller's carrier the call is answered from the first ring, so they can charge for a call nobody takes.

The browser gets a calling pass from `GET /api/voice/token`. The server signs the pass with a Standard API key; it lasts an hour and the page renews it. The app serves the Twilio Voice SDK itself, turns off the SDK's call-quality reporting to Twilio, and stores nothing about calls; Twilio keeps its own call logs. The SDK fetches its ring and keypad sounds from `sdk.twilio.com`. Twilio's requests under `https://APP_HOST/twilio/` are signed by the webhook rule from the texts setup; anything else gets 403, except the ringing sound, which holds nothing private.

Before the deploy, as root on the server with the encrypted volume open:

1. **Calling key.** Twilio Console → Settings → Account settings → API keys & auth tokens → Create API key, type **Standard**, name `private-voip calls`. Keep its SID (`SK…`); the secret is shown only once. Paste the SID and the secret when asked:

   ```sh
   read -rp 'Calling key SID: ' KEY; read -rsp 'Calling key secret: ' SECRET; echo
   sudo bash -c 'umask 077; cat > /srv/private-voip/secrets/twilio-voice-key-secret' <<<"$SECRET"
   sudo chown 1000:1000 /srv/private-voip/secrets/twilio-voice-key-secret
   sudo chmod 400 /srv/private-voip/secrets/twilio-voice-key-secret
   ```

2. **TwiML App** for outgoing calls, with the same key (replace `AC_SID` and `APP_HOST`):

   ```sh
   curl -s -X POST "https://api.twilio.com/2010-04-01/Accounts/AC_SID/Applications.json" -u "$KEY:$SECRET" \
     --data-urlencode FriendlyName=private-voip \
     --data-urlencode VoiceUrl=https://APP_HOST/twilio/voice/outbound --data-urlencode VoiceMethod=POST \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["sid"])'   # AP…: this is TWILIO_TWIML_APP_SID
   unset SECRET
   ```

   If it prints nothing, run the `curl` without the `| python3 …` part to see Twilio's error.

3. **Coolify** environment variables:

   | Variable | Value |
   | --- | --- |
   | `TWILIO_VOICE_KEY_SID` | the calling key's SID (`SK…`) |
   | `TWILIO_TWIML_APP_SID` | the TwiML App's SID (`AP…`) |

   The app doesn't start without them and the secret file.

After the deploy:

1. Twilio Console → the number → Voice Configuration → **A call comes in** → Webhook, `https://APP_HOST/twilio/voice/inbound`, HTTP POST.
2. On an approved device, open the app: **Calls** says **Ready**. Allow the microphone when the browser asks.
3. Call a phone you have: it rings with `TWILIO_PHONE_NUMBER` as the caller. **Mute** and **Hang up** work.
4. Call the number from that phone: every open app shows **Incoming call from** the caller's number, with **Answer** and **Decline**. The log shows `twilio_call_inbound` and no number.

## Android app (PHONE-10)

A native app for Android 14 and later, without Google Play services. It signs in with a passkey you added on the web. The server accepts it only when it's signed with your key: `/.well-known/assetlinks.json` names that key's certificate to Android, and sign-in checks it again. The key stays on your computer.

On your computer, once:

1. **Signing key.** This needs a JDK (`java -version`). It asks for a new password; save the password in your password manager and keep a copy of `private-phone.p12`, because an update signed with another key won't install over the app.

   ```sh
   keytool -genkeypair -keystore ~/private-phone.p12 -storetype PKCS12 -alias app \
     -keyalg EC -groupname secp256r1 -validity 10000 -dname CN=private-phone
   keytool -list -v -keystore ~/private-phone.p12 -alias app | grep SHA256:
   ```

2. **Coolify** environment variable, before the deploy (the app doesn't start without it):

   | Variable | Value |
   | --- | --- |
   | `ANDROID_CERT_SHA256` | the 32 pairs after `SHA256:`, such as `C1:04:CE:…` |

3. **Build settings**, in this repo's `android/` folder (git ignores the file); replace `APP_HOST`:

   ```sh
   printf 'appOrigin=https://APP_HOST\nstoreFile=%s\nkeyAlias=app\n' ~/private-phone.p12 > release.properties
   ```

To build and install, with the Android SDK (`ANDROID_HOME`) and the phone connected with USB debugging on:

```sh
cd android
read -rsp 'Keystore password: ' KEYSTORE_PASSWORD; export KEYSTORE_PASSWORD
./gradlew :app:assembleRelease && "$ANDROID_HOME/platform-tools/adb" install -r app/build/outputs/apk/release/app-release.apk
unset KEYSTORE_PASSWORD
```

Then open **Private phone** and press **Sign in with a passkey**. The first time, the phone shows an eight-character code: approve it in the web app if the codes match, or enter the recovery key on the phone. After that it shows your texts and sends new ones. Its key is made in Android Keystore and can't be copied off the phone; opened texts are only ever in memory. Uninstalling the app deletes the key, so the phone needs approving again.

### Notifications on the phone

The app server pushes to your own `ntfy` service, the ntfy app on the phone receives the push, and the app shows **New text** and nothing else, or rings for a call. If the pushes stop without your doing, it shows **Notifications stopped**; open the app and its **Settings** say why. A push says `{"kind":"text"}`, or names a call by a random id, never by its number. It's encrypted for the app, so neither ntfy nor the ntfy app can read it. `ntfy` keeps a text's push in memory for 24 hours for a phone that is offline, and doesn't keep a call's.

Before the deploy, as root on the server with the encrypted volume open, save the password of ntfy's `server` user (the one `NTFY_SERVER_HASH` was made from). The app doesn't start without this file:

```sh
read -rsp 'ntfy server password: ' PW; echo
sudo bash -c 'umask 077; cat > /srv/private-voip/secrets/ntfy-server-password' <<<"$PW"; unset PW
sudo chown 1000:1000 /srv/private-voip/secrets/ntfy-server-password
sudo chmod 400 /srv/private-voip/secrets/ntfy-server-password
```

If you no longer have it, make a new one: `openssl rand -hex 32`, hash it with `docker run --rm -it binwiederhier/ntfy:v2.39.0 user hash`, and put the hash in Coolify as `NTFY_SERVER_HASH`: as it is with **Literal** on, or with each `$` written as `$$` with it off. `NTFY_BASE_URL` is already in Coolify, and nothing else changes there.

After the deploy, on the phone:

1. In the ntfy app's settings, set the default server to `https://NTFY_HOST`. The user `phone` must be saved there for that server; the unlock reminder already uses it.
2. In **Private phone**, open **Settings** and press **Turn on**. The screen names anything that still keeps notifications away, with a button to the setting that fixes it.
3. Lock the phone and text the number: it shows **New text**. `select count(*) from app.push_subscriptions` counts one more row. If the password file doesn't match `NTFY_SERVER_HASH`, or the server can't reach `ntfy`, **Turn on** says so. If nothing shows, look for `push_refused` in the app's log, with the status `ntfy` answered.

**Sign out** in the app also ends its pushes. If the ntfy app's default server changes, press **Turn on** again after removing this phone's subscription in the ntfy app.

### Calls on the phone (PHONE-11)

A call rings on the phone with the app closed and the screen locked. The push only wakes the app; the app asks the server for the caller's number and shows it, also on the locked screen. **New call** calls a number from `TWILIO_PHONE_NUMBER`.

**Before the deploy**, in the Twilio Console. Without step 1 the server can't hang up, so a declined caller goes on hearing ringing:

1. Settings → Account settings → API keys & auth tokens → `private-voip catch-up` → Permissions → **Voice** → **Calls**: tick **create** and **update**, leave everything already ticked as it is, and save.
2. The number → Voice Configuration → **Call status changes** → `https://APP_HOST/twilio/voice/status`, HTTP POST. This tells the server when a waiting caller hangs up. The server answers it from the deploy on.

**After the deploy**, build and install the app as above, then on the phone:

1. Open **Private phone** → **Settings**. If the microphone or the full screen is missing, press its button and allow it.
2. Set the ring time there, from 15 to 60 seconds.
3. Lock the phone and call the number from another phone. It rings within 15 seconds and shows the number. Answer, and check that both sides hear each other, then **Mute** and **Speaker**.
4. Call again and **Decline**: the caller's call ends. Call again and hang up while it rings: the phone stops ringing. Call again and let it ring: it stops at the ring time.
5. Leave the phone locked and untouched for 30 minutes, then call: it still rings within 15 seconds.

If the app crashes when you answer, turn on **Exploit protection compatibility mode** for it (Settings → Apps → Private phone): the Twilio SDK contains native code.

In the server's log, `browser_ring_failed` and `hang_up_failed` give Twilio's status and error code: 401 or 403 means that step 1 is missing. A caller whose hang-up failed, or who was waiting while the server restarted, is hung up on again every 12 seconds (`caller_left_waiting`). `call_over` gives the reason a call ended. No line holds a number.
