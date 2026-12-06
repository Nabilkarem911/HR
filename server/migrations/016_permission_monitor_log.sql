-- Phase 1B: log table for view-permission monitoring (monitor mode only — nothing is blocked)
CREATE TABLE IF NOT EXISTS permission_monitor_log (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID,
  user_role   TEXT,
  company_id  UUID,
  module      TEXT NOT NULL,
  method      TEXT NOT NULL,
  path        TEXT NOT NULL,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pml_created_at ON permission_monitor_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pml_module_role ON permission_monitor_log (module, user_role);
CREATE INDEX IF NOT EXISTS idx_pml_user ON permission_monitor_log (user_id, created_at DESC);
