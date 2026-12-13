#!/bin/sh
# Runs once, the first time Postgres starts on an empty data directory
# (/docker-entrypoint-initdb.d). Creates the two roles the app uses:
#   voip_owner  owns the schema and the tables; only migrations log in as it.
#   voip_app    the app's everyday user: reads and writes rows, owns nothing,
#               not a superuser, logs in only with its password.
set -eu

: "${POSTGRES_DB:?}" "${VOIP_OWNER_PASSWORD:?VOIP_OWNER_PASSWORD is required}" "${VOIP_APP_PASSWORD:?VOIP_APP_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v dbname="$POSTGRES_DB" \
  -v owner_password="$VOIP_OWNER_PASSWORD" \
  -v app_password="$VOIP_APP_PASSWORD" <<'SQL'
CREATE ROLE voip_owner LOGIN PASSWORD :'owner_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE voip_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;

REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"dbname" TO voip_owner, voip_app;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA app AUTHORIZATION voip_owner;
GRANT USAGE ON SCHEMA app TO voip_app;

ALTER DEFAULT PRIVILEGES FOR ROLE voip_owner IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO voip_app;
ALTER DEFAULT PRIVILEGES FOR ROLE voip_owner IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO voip_app;

ALTER ROLE voip_owner SET search_path = app;
ALTER ROLE voip_app SET search_path = app;
SQL
