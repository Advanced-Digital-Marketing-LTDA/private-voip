# Server setup (PHONE-2)

The phone app runs as one Coolify Docker Compose resource on the Contabo server:

| Service | What |
| --- | --- |
| `app` | Node server (`server/`). Before it starts it runs the startup check below; for now it only answers `GET /healthz`. |
| `postgres` | Postgres 18.7 with the roles from `deploy/postgres/10-roles.sh`. Internal network only, no published port. |
| `ntfy` | Private push server for the phone. |
| `volume-guard` | Exits with an error if the encrypted volume isn't mounted, so `postgres` and `ntfy` never start on the plain disk. |
| `checks` | Its image build runs the config check; Coolify's deploy fails if the check fails. |

Nothing in this stack touches other apps on the server: no host ports, no shared networks, no changes to Traefik beyond the two domains Coolify adds for this resource.

## The three database checks

1. **Port check** (`tools/port-check.mjs`): after every deploy, GitHub Actions (`.github/workflows/deploy.yml`) connects to the server's port 5432 from outside. It passes only if the connection is refused; otherwise the workflow stops the app through Coolify's API and fails.
2. **Startup check** (`server/src/dbSafety.ts`): the app exits before serving anything if its database user is a superuser, owns any table (directly or through a role), or can log in without a password (the app tries a login with a random wrong password; a server that lets it in fails the check). If the check can't run, the app doesn't start either.
3. **Config check** (`tools/check-compose.mjs`): fails if `docker-compose.yml` publishes Postgres in any way: ports on `postgres`, port 5432 forwarded by any service, host network, a non-internal or external network, proxy labels, or a Coolify domain variable for it. It runs in CI and inside the `checks` image build on every Coolify deploy.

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

Until then the phone app is down (texts missed meanwhile are pulled from Twilio later, PHONE-5; calls aren't answered).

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

## Coolify

1. New resource → Docker Compose → this repo, branch `main`, base directory `/`, compose file `/docker-compose.yml`. Turn **Auto Deploy off**: deploys go through GitHub Actions so the port check runs after each one. Leave **Connect to Predefined Network** off.
2. Domains: `app` → `https://APP_HOST:3000`, `ntfy` → `https://NTFY_HOST:80`. Each service gets its own domain entry.
3. Environment variables (generate each password with `openssl rand -hex 32`):

   | Variable | Value |
   | --- | --- |
   | `POSTGRES_SUPERUSER_PASSWORD` | new password |
   | `VOIP_OWNER_PASSWORD` | new password |
   | `VOIP_APP_PASSWORD` | new password (hex only: it goes into a URL) |
   | `NTFY_BASE_URL` | `https://NTFY_HOST` |
   | `NTFY_SERVER_HASH` / `NTFY_PHONE_HASH` | bcrypt hashes from `docker run --rm -it binwiederhier/ntfy:v2.38.4 user hash`, with each `$` written as `$$` |

4. Settings → API: turn on API access. Keys & Tokens → new token with **read** and **deploy** only, limited to this resource.

## GitHub (repo settings → Secrets and variables → Actions)

| Name | Kind | Value |
| --- | --- | --- |
| `COOLIFY_URL` | variable | `https://` + your Coolify dashboard domain |
| `COOLIFY_APP_UUID` | variable | the new resource's UUID (in its Coolify URL) |
| `COOLIFY_API_TOKEN` | secret | the token from Coolify step 4 |
| `SERVER_ADDRESS` | secret | the server's public IP address (not a domain behind a proxy) |

Then run the **deploy** workflow (Actions → deploy → Run workflow).
