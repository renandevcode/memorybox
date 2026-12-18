-- 0001_initial_schema.sql
-- DDL completo do Sync Hub conforme DATA_AND_SYNC_SPEC.md §3.2
-- Inclui chaves estrangeiras compostas (tenant_id, project_id) e (tenant_id, ref_memory_id)
-- com MATCH SIMPLE para impedir referências cross-tenant em nível de banco.

CREATE TABLE tenants (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  acl_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE principals (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  email TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  revoked_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, principal_id)
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug),
  UNIQUE (tenant_id, id)
);

-- Event Log Imutável Sequenciado (Fonte de verdade de sincronização)
CREATE TABLE memory_events (
  server_seq BIGSERIAL PRIMARY KEY,
  operation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  project_id TEXT,
  entity_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES principals(id),
  device_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  resulting_version INTEGER NOT NULL,
  payload_json JSONB NOT NULL,
  provenance_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, operation_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);

CREATE INDEX idx_events_sync ON memory_events (tenant_id, server_seq);

-- Projeção Materializada do Estado Vigente
CREATE TABLE memory_items (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  project_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'org')),
  epistemic_type TEXT NOT NULL CHECK (epistemic_type IN ('observation', 'proposal', 'decision', 'constraint', 'gotcha')),
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('proposed', 'active', 'superseded', 'expired', 'contested', 'rejected')),
  origin TEXT NOT NULL CHECK (origin IN ('human', 'agent')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body_md TEXT NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to TIMESTAMPTZ,
  replaces_id TEXT,
  related_paths TEXT[] NOT NULL DEFAULT '{}',
  commit_sha TEXT,
  provenance_json JSONB NOT NULL,
  approved_by TEXT REFERENCES principals(id),
  approved_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1,
  content_hash TEXT NOT NULL,
  search_tsv TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('portuguese', coalesce(title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(body_md, ''))
  ) STORED,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);

CREATE INDEX idx_pg_items_fts ON memory_items USING GIN (search_tsv);
CREATE INDEX idx_pg_items_active ON memory_items (tenant_id, project_id, lifecycle, updated_at DESC);

CREATE TABLE team_notifications (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  project_id TEXT,
  from_principal_id TEXT NOT NULL REFERENCES principals(id),
  to_principal_id TEXT NOT NULL REFERENCES principals(id),
  summary TEXT NOT NULL,
  ref_memory_id TEXT,
  urgent BOOLEAN NOT NULL DEFAULT false,
  acked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, ref_memory_id) REFERENCES memory_items(tenant_id, id)
);
