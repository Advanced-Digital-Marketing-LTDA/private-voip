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
];
