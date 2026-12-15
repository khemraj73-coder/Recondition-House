-- Index the most common tenant/branch-scoped list queries.
-- These indexes do not alter tenant isolation or application-visible data.
BEGIN;

CREATE INDEX IF NOT EXISTS assets_tenant_branch_acquired_idx
  ON assets (tenant_id, branch_id, acquired_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS inventory_movements_tenant_branch_recent_idx
  ON inventory_movements (tenant_id, branch_id, created_at DESC);

CREATE INDEX IF NOT EXISTS sales_tenant_branch_recent_idx
  ON sales (tenant_id, branch_id, created_at DESC);

COMMIT;
