import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("asset branch listing migration supports tenant-filtered newest-first scans", async () => {
  const sql = await readFile(new URL("../migrations/007_asset_branch_list_index.sql", import.meta.url), "utf8");
  assert.match(sql, /CREATE INDEX IF NOT EXISTS assets_tenant_branch_acquired_idx/i);
  assert.match(sql, /ON assets\s*\(tenant_id,\s*branch_id,\s*acquired_at DESC,\s*id DESC\)/i);
});
