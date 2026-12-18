-- 0004_team_notifications_signature_and_index.sql
-- Adiciona assinatura Ed25519 de remetente (memorybox-notify-v1) em team_notifications
-- e índice parcial para consulta rápida de notificações pendentes por destinatário (Tarefa 4.2).

ALTER TABLE team_notifications
  ADD COLUMN IF NOT EXISTS sender_signature TEXT;

CREATE INDEX IF NOT EXISTS idx_team_notifications_pending
  ON team_notifications (tenant_id, to_principal_id, urgent DESC, created_at DESC)
  WHERE acked_at IS NULL;
