#!/bin/sh
set -eu

DB_USER="${POSTGRES_USER:-postgres}"
DB_NAME="${POSTGRES_DB:-memorybox}"
MIGRATOR_PASSWORD="${MEMORYBOX_MIGRATOR_PASSWORD:-memorybox_migrator_dev}"
APP_PASSWORD="${MEMORYBOX_APP_PASSWORD:-memorybox_app_dev}"

psql -v ON_ERROR_STOP=1 \
  --username "$DB_USER" \
  --dbname "$DB_NAME" \
  -v migrator_pw="$MIGRATOR_PASSWORD" \
  -v app_pw="$APP_PASSWORD" <<'EOSQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memorybox_migrator') THEN
    CREATE ROLE memorybox_migrator
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOBYPASSRLS
      NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memorybox_app') THEN
    CREATE ROLE memorybox_app
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOBYPASSRLS
      NOREPLICATION;
  END IF;
END
$$;

SELECT format('ALTER ROLE memorybox_migrator WITH PASSWORD %L', :'migrator_pw') \gexec
SELECT format('ALTER ROLE memorybox_app WITH PASSWORD %L', :'app_pw') \gexec

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO memorybox_migrator;

SELECT format('GRANT CONNECT ON DATABASE %I TO memorybox_migrator', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO memorybox_app', current_database()) \gexec

GRANT USAGE, CREATE ON SCHEMA public TO memorybox_migrator;
GRANT USAGE ON SCHEMA public TO memorybox_app;
EOSQL
