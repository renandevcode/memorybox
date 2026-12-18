-- 0002_rls_and_grants.sql
-- Políticas de Row-Level Security (RLS) fail-closed conforme DATA_AND_SYNC_SPEC.md §3.3
-- e privilégios mínimos para a role runtime memorybox_app (sem SUPERUSER e sem BYPASSRLS).

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_tenants ON tenants
  USING (id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (id = nullif(current_setting('app.tenant_id', true), ''));

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_memberships ON memberships
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), ''));

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_projects ON projects
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), ''));

ALTER TABLE memory_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_memory_events ON memory_events
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), ''));

ALTER TABLE memory_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_memory_items ON memory_items
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), ''));

ALTER TABLE team_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_team_notifications ON team_notifications
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), ''));

-- Privilégios mínimos para memorybox_app (revogando tudo de PUBLIC e protegendo schema_migrations)
REVOKE ALL ON TABLE tenants, principals, memberships, projects, memory_events, memory_items, team_notifications FROM PUBLIC;
REVOKE ALL ON SEQUENCE memory_events_server_seq_seq FROM PUBLIC;

DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE schema_migrations FROM PUBLIC;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memorybox_app') THEN
    IF to_regclass('public.schema_migrations') IS NOT NULL THEN
      REVOKE ALL ON TABLE schema_migrations FROM memorybox_app;
    END IF;

    REVOKE ALL ON TABLE tenants, principals, memberships, projects, memory_events, memory_items, team_notifications FROM memorybox_app;
    REVOKE ALL ON SEQUENCE memory_events_server_seq_seq FROM memorybox_app;

    GRANT SELECT, UPDATE ON TABLE tenants TO memorybox_app;
    GRANT SELECT ON TABLE principals TO memorybox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE memberships TO memorybox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE projects TO memorybox_app;
    -- memory_events é um Event Log append-only imutável: sem UPDATE ou DELETE
    GRANT SELECT, INSERT ON TABLE memory_events TO memorybox_app;
    GRANT USAGE, SELECT ON SEQUENCE memory_events_server_seq_seq TO memorybox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE memory_items TO memorybox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE team_notifications TO memorybox_app;
  END IF;
END
$$;
