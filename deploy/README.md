# Server setup (PHONE-2)

The phone app runs as one Coolify Docker Compose resource on the Contabo server:

| Service | What |
| --- | --- |
| `app` | Node server (`server/`). Before it starts it runs the startup check below; for now it only answers `GET /healthz`. |
| `postgres` | Postgres 18.7 with the roles from `deploy/postgres/10-roles.sh`. Internal network only, no published port. |
| `ntfy` | Private push server for the phone. It isn't on the encrypted volume, so it can send the unlock reminder while the volume is locked. It keeps messages in memory only (2 minutes); its disk holds only the user list. |
| `volume-guard` | Exits with an error if the encrypted volume isn't mounted, so `postgres` never starts on the plain disk. |
| `checks` | Its image build runs the config check; Coolify's deploy fails if the check fails. |

Nothing in this stack touches other apps on the server: no host ports, no shared networks, no changes to Traefik beyond the two domains Coolify adds for this resource.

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

The passphrase isn't stored on the server. After every server restart, unlock it and restart the app:

```sh
sh deploy/luks/unlock.sh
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
docker run --rm -it binwiederhier/ntfy:v2.38.4 user hash   # paste it; put the hash in Coolify as NTFY_REMINDER_HASH
```

On the phone, in the ntfy app, subscribe to topic `unlock` on `https://NTFY_HOST` with the `phone` user.

Once the Coolify resource is running, test it: `MOUNT=/nonexistent /usr/local/sbin/private-voip-unlock-reminder` sends a reminder now.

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
   | `NTFY_SERVER_HASH` / `NTFY_PHONE_HASH` / `NTFY_REMINDER_HASH` | bcrypt hashes from `docker run --rm -it binwiederhier/ntfy:v2.38.4 user hash`, with each `$` written as `$$` |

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

There is no sign-up page. Every route except `/healthz`, `/login`, `/enroll`, `/auth.js` and the passkey steps under `/api/auth/` answers 401 without a passkey session. To add a passkey, first or later (for example after losing one):

1. Coolify → the resource → Terminal → the `app` container, then run `node dist/src/bin/enroll.js`.
2. It prints a link like `https://APP_HOST/enroll#…`. Open it within 15 minutes on the device that should hold the passkey, name the passkey, and add it. The link works once.

Sessions last 30 days; **Sign out** on the home page ends one.

## Device keys and the recovery key (PHONE-4)

Your history will be readable only on devices you approve. Nothing to set in Coolify; the deploy adds two tables.

1. **First device:** sign in, then **Set up encryption** on the home page. It shows a recovery key once. Save it in your password manager, paste it back, and press **Finish setup**.
2. **Another device or browser:** sign in there. It shows an eight-character code and waits. On a device that's already approved, the home page lists it with its code; press **Approve** only if the codes match. Or enter the recovery key on the new device instead.
3. **Reject** removes a device that's waiting.

The server keeps only public keys and sealed copies of the account key. A device's own key stays in that browser's storage, so clearing the site data makes the browser a new device that needs approving again. Losing every approved device and the recovery key means losing the history.
