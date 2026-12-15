-- Speeds up the branch-scoped inventory list without changing row visibility.
-- The leading tenant/branch columns match the listAssets filter; the remaining
-- columns satisfy its newest-first ordering and deterministic tie-breaker.
CREATE INDEX IF NOT EXISTS assets_tenant_branch_acquired_idx
  ON assets (tenant_id, branch_id, acquired_at DESC, id DESC);
