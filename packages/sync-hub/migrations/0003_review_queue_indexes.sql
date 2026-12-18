-- 0003_review_queue_indexes.sql
-- Índice parcial para acelerar a consulta do histórico de conflitos (CONFLICT_CONTESTED)
-- anexado aos itens contested no endpoint GET /v1/review/queue (Tarefa 3.5).

CREATE INDEX IF NOT EXISTS idx_events_conflicts
  ON memory_events (tenant_id, entity_id, server_seq DESC)
  WHERE operation_type = 'CONFLICT_CONTESTED';
