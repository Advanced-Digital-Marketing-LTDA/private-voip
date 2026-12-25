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
  {
    id: 3,
    name: "inbound texts",
    sql: `
      -- One row per text. Everything readable about a text (numbers, body) is inside
      -- sealed, which only a device holding the account private key can open.
      create table app.messages (
        -- Twilio's MessageSid. The primary key, so a replayed webhook or a text seen again
        -- by the catch-up never makes a second row.
        twilio_sid   text primary key check (twilio_sid ~ '^(SM|MM)[0-9a-f]{32}$'),
        direction    text not null check (direction in ('inbound', 'outbound')),
        -- Sealed to the account public key, purpose "message", associated data "<sid>|<direction>".
        sealed       bytea not null,
        arrived_at   timestamptz not null,
        received_via text not null check (received_via in ('webhook', 'catch-up')),
        created_at   timestamptz not null default now()
      );
      create index messages_arrived_at on app.messages (arrived_at);

      -- How far the catch-up has looked on Twilio. It starts now, so texts from before this
      -- app existed aren't copied in.
      create table app.inbound_sync (
        id              int primary key default 1 check (id = 1),
        -- When the app started receiving texts; the catch-up never imports older ones.
        started_at      timestamptz not null,
        synced_through  timestamptz not null
      );
      insert into app.inbound_sync (started_at, synced_through) values (now(), now());
    `,
  },
  {
    id: 4,
    name: "sent texts",
    sql: `
      -- Texts sent from an approved device: stored once Twilio has accepted them, sealed
      -- like inbound ones. "sent" is how every outbound text arrives, and only outbound ones.
      alter table app.messages drop constraint messages_received_via_check;
      alter table app.messages add constraint messages_received_via_check
        check (received_via in ('webhook', 'catch-up', 'sent'));
      alter table app.messages add constraint messages_sent_is_outbound
        check ((direction = 'outbound') = (received_via = 'sent'));
      create index messages_arrived_at_sid on app.messages (arrived_at desc, twilio_sid desc);
      drop index app.messages_arrived_at;
    `,
  },
  {
    id: 5,
    name: "picture messages",
    sql: `
      -- One row per file of a text, sealed to the account public key, purpose "media",
      -- associated data "<message sid>|<n>". The file's content type is inside the box.
      create table app.media (
        message_sid      text not null references app.messages (twilio_sid) on delete cascade,
        n                smallint not null check (n >= 0),
        -- Twilio's id for an inbound file, so a retried download never stores it twice.
        -- Null for files this app sent: their copy on Twilio is found through the message.
        twilio_media_sid text unique check (twilio_media_sid ~ '^ME[0-9a-f]{32}$'),
        sealed           bytea not null,
        primary key (message_sid, n)
      );

      -- Set once Twilio holds no media for the text any more. Texts stored before this
      -- change are checked once: inbound ones may still have pictures on Twilio; the app
      -- had sent none.
      alter table app.messages add column twilio_media_cleared_at timestamptz;
      update app.messages set twilio_media_cleared_at = now() where direction = 'outbound';
      create index messages_media_on_twilio on app.messages (arrived_at) where twilio_media_cleared_at is null;
    `,
  },
  {
    id: 6,
    name: "web push subscriptions",
    sql: `
      -- One browser push subscription per approved device. Pushes carry no content, so
      -- these rows say only where to send "something arrived".
      create table app.push_subscriptions (
        endpoint   text primary key check (endpoint ~ '^https://'),
        -- The browser's P-256 public key and auth secret (RFC 8291).
        p256dh     bytea not null check (length(p256dh) = 65),
        auth       bytea not null check (length(auth) = 16),
        device_id  text not null unique references app.devices (id) on delete cascade,
        created_at timestamptz not null default now()
      );
    `,
  },
  {
    id: 7,
    name: "call settings",
    sql: `
      create table app.call_settings (
        id           int primary key default 1 check (id = 1),
        -- How long an incoming call rings before it ends.
        ring_seconds int not null default 30 check (ring_seconds between 15 and 60)
      );
      insert into app.call_settings default values;
    `,
  },
];
