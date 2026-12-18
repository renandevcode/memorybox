-- 0005_summary_events_index.sql
-- Índices aditivos para acelerar consultas de janela temporal do endpoint GET /v1/summary
-- (Tarefa 4.3), preservando integralmente as migrations 0001-0004.

CREATE INDEX IF NOT EXISTS idx_events_tenant_created_at
  ON memory_events (tenant_id, created_at DESC, server_seq DESC);

CREATE INDEX IF NOT EXISTS idx_items_tenant_approved_at
  ON memory_items (tenant_id, approved_at DESC)
  WHERE lifecycle = 'active' AND approved_at IS NOT NULL;
