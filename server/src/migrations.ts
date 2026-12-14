/**
 * Schema changes, applied in order by src/bin/migrate.ts as voip_owner (the schema's
 * owner). voip_app gets row access through the default privileges in
 * deploy/postgres/10-roles.sh and never owns anything.
 * Never edit an applied migration; add a new one.
 */
export const MIGRATIONS: readonly { readonly id: number; readonly name: string; readonly sql: string }[] = [
  {
    id: 1,
    name: "passkey login",
    sql: `
      create table app.passkeys (
        id           text primary key,          -- credential id, base64url
        public_key   bytea not null,
        counter      bigint not null default 0,
        transports   text[] not null default '{}',
        label        text not null,
        created_at   timestamptz not null default now(),
        last_used_at timestamptz
      );

      -- Only SHA-256 hashes of tokens are stored; the tokens themselves live in a cookie
      -- or in the link the enroll command prints.
      create table app.sessions (
        token_hash bytea primary key,
        passkey_id text not null references app.passkeys (id) on delete cascade,
        created_at timestamptz not null default now(),
        expires_at timestamptz not null
      );
      create index sessions_expires_at on app.sessions (expires_at);

      create table app.enrollment_tokens (
        token_hash bytea primary key,
        created_at timestamptz not null default now(),
        expires_at timestamptz not null
      );

      -- One row per passkey addition in progress, single use. Only enrollment link
      -- holders can make one; logins keep their flow in a signed cookie instead.
      create table app.auth_flows (
        flow_hash       bytea primary key,
        kind            text not null check (kind = 'register'),
        challenge       text not null,
        enrollment_hash bytea not null,
        expires_at      timestamptz not null
      );

      -- Login challenges already answered, kept until their flow would have expired.
      create table app.used_login_challenges (
        challenge_hash bytea primary key,
        expires_at     timestamptz not null
      );
    `,
  },
  {
    id: 2,
    name: "device keys and recovery key",
    sql: `
      -- The account key pair: texts will be sealed to its public key. The server never sees
      -- the private key; devices and the recovery key each hold a sealed copy of it.
      create table app.account_key (
        id                     int primary key default 1 check (id = 1),
        public_key             bytea not null,
        -- The private key encrypted with a key derived from the recovery key.
        recovery_wrap          bytea not null,
        -- SHA-256 of a value derived from the recovery key, so a device can show it holds it.
        recovery_verifier_hash bytea not null,
        created_at             timestamptz not null default now()
      );

      create table app.devices (
        id                  text primary key,
        public_key          bytea not null unique,
        label               text not null,
        -- The account private key sealed to this device's public key; null while pending.
        wrapped_account_key bytea,
        approved_via        text check (approved_via in ('setup', 'device', 'recovery')),
        approved_by         text references app.devices (id) on delete set null,
        approved_at         timestamptz,
        created_at          timestamptz not null default now(),
        last_seen_at        timestamptz not null default now(),
        check ((wrapped_account_key is null) = (approved_via is null)),
        check ((wrapped_account_key is null) = (approved_at is null))
      );

      -- The device a session acts for, once the browser has shown it holds that device's key.
      alter table app.sessions add column device_id text references app.devices (id) on delete set null;
    `,
  },
];
