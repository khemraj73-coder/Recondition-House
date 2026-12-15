import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("PostgreSQL baseline includes tenant-scoped entities and row-level security", async () => {
  const sql = await readFile(new URL("../migrations/001_initial_schema.sql", import.meta.url), "utf8");
  for (const table of ["tenants", "branches", "memberships", "assets", "helmet_skus", "staff", "attendance", "payroll_drafts", "sales", "sale_lines", "inventory_movements", "audit_log"]) {
    assert.match(sql, new RegExp("CREATE TABLE " + table + "\\s*\\(", "i"), table + " table exists");
  }
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/i);
  assert.match(sql, /current_setting\(''app\.tenant_id''/i);
  assert.match(sql, /UNIQUE \(tenant_id, idempotency_key\)/i);
  assert.match(sql, /UNIQUE \(tenant_id, staff_id, attendance_date\)/i);
});

test("branch list performance migration adds tenant-scoped ordering indexes", async () => {
  const sql = await readFile(new URL("../migrations/007_branch_list_performance_indexes.sql", import.meta.url), "utf8");
  assert.match(sql, /assets_tenant_branch_acquired_idx/i);
  assert.match(sql, /inventory_movements_tenant_branch_recent_idx/i);
  assert.match(sql, /sales_tenant_branch_recent_idx/i);
  assert.match(sql, /ON assets \(tenant_id, branch_id, acquired_at DESC, id DESC\)/i);
  assert.match(sql, /ON inventory_movements \(tenant_id, branch_id, created_at DESC\)/i);
  assert.match(sql, /ON sales \(tenant_id, branch_id, created_at DESC\)/i);
});
