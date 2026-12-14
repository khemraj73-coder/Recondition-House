import test from "node:test";
import assert from "node:assert/strict";
import { TenantAccessError, withTenantTransaction } from "../src/postgres.js";

const tenantId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const membership = { id: "m-1", tenant_id: tenantId, user_id: userId, branch_id: null, role: "OWNER" };

function fakePool({ member = membership } = {}) {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT m.id")) return { rows: member ? [member] : [] };
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  return { calls, pool: { async connect() { calls.push({ sql: "CONNECT" }); return client; } } };
}

test("sets transaction-local tenant scope and checks membership before callback", async () => {
  const { pool, calls } = fakePool();
  let callbackContext;
  const result = await withTenantTransaction(pool, { tenantId, userId }, async context => {
    callbackContext = context;
    calls.push({ sql: "CALLBACK" });
    return "ok";
  });
  assert.equal(result, "ok");
  assert.equal(callbackContext.membership.role, "OWNER");
  assert.ok(calls.findIndex(x => x.sql.startsWith("SELECT set_config")) < calls.findIndex(x => x.sql.startsWith("SELECT m.id")));
  assert.ok(calls.findIndex(x => x.sql.startsWith("SELECT m.id")) < calls.findIndex(x => x.sql === "CALLBACK"));
  assert.equal(calls.at(-2).sql, "COMMIT");
  assert.equal(calls.at(-1).sql, "RELEASE");
});

test("rejects users without active tenant membership and rolls back", async () => {
  const { pool, calls } = fakePool({ member: null });
  await assert.rejects(
    withTenantTransaction(pool, { tenantId, userId }, async () => assert.fail("callback must not run")),
    error => error instanceof TenantAccessError && error.code === "TENANT_ACCESS_DENIED"
  );
  assert.ok(calls.some(x => x.sql === "ROLLBACK"));
  assert.equal(calls.at(-1).sql, "RELEASE");
});

test("rolls back callback failures and preserves the original error", async () => {
  const { pool, calls } = fakePool();
  const failure = new Error("write failed");
  await assert.rejects(withTenantTransaction(pool, { tenantId, userId }, async () => { throw failure; }), failure);
  assert.ok(calls.some(x => x.sql === "ROLLBACK"));
  assert.equal(calls.at(-1).sql, "RELEASE");
});

test("rejects invalid tenant context before opening a database connection", async () => {
  let connected = false;
  const pool = { async connect() { connected = true; throw new Error("unexpected"); } };
  await assert.rejects(withTenantTransaction(pool, { tenantId: "not-a-uuid", userId }, async () => {}), { code: "INVALID_TENANT_CONTEXT" });
  assert.equal(connected, false);
});
