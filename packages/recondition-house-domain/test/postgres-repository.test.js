import test from "node:test";
import assert from "node:assert/strict";
import { PostgresReconditionHouseRepository } from "../src/postgres-repository.js";

const tenantId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const branchId = "33333333-3333-4333-8333-333333333333";
const assetId = "44444444-4444-4444-8444-444444444444";
const context = { tenantId, userId, branchId };
const membership = { id: "m1", tenant_id: tenantId, user_id: userId, branch_id: null, role: "OWNER" };

function poolWith(handler, member = membership) {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT m.id")) return { rows: member ? [member] : [] };
      return handler(sql, params, calls);
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  return { calls, pool: { async connect() { return client; } } };
}

test("acquires an asset and writes inventory movement plus audit in one transaction", async () => {
  const { pool, calls } = poolWith(async (sql) => {
    if (sql.startsWith("INSERT INTO assets")) return { rows: [{ id: assetId, status: "IN_STOCK" }] };
    return { rows: [] };
  });
  const repo = new PostgresReconditionHouseRepository(pool);
  const result = await repo.acquireAsset(context, { type: "MOTORCYCLE", title: "Honda", purchaseCostMinor: 12500000 });
  assert.equal(result.id, assetId);
  assert.ok(calls.some(x => x.sql.startsWith("INSERT INTO inventory_movements")));
  assert.ok(calls.some(x => x.sql.startsWith("INSERT INTO audit_log")));
  assert.equal(calls.at(-2).sql, "COMMIT");
  assert.equal(calls.at(-1).sql, "RELEASE");
});

test("replays the same sale key and rejects a changed payload", async () => {
  const prior = { id: "sale-1", idempotency_fingerprint: JSON.stringify({ operation: "ASSET_SALE", assetId, salePriceMinor: 20000, buyerName: "Ram", customerId: null, initialPaymentMinor: 0, paymentMethod: "CASH" }), total_minor: 20000, currency: "NPR" };
  const { pool, calls } = poolWith(async (sql) => {
    if (sql.startsWith("SELECT s.id")) return { rows: [prior] };
    return { rows: [] };
  });
  const repo = new PostgresReconditionHouseRepository(pool);
  const replay = await repo.sellAsset(context, { assetId, idempotencyKey: "sale-key", salePriceMinor: 20000, buyerName: "Ram" });
  assert.equal(replay.replayed, true);
  await assert.rejects(repo.sellAsset(context, { assetId, idempotencyKey: "sale-key", salePriceMinor: 21000, buyerName: "Ram" }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal(calls.filter(x => x.sql.startsWith("SELECT s.id")).length, 2);
});

test("does not allow a user to operate outside a fixed branch membership", async () => {
  const { pool } = poolWith(async () => ({ rows: [] }), { ...membership, branch_id: "55555555-5555-4555-8555-555555555555" });
  const repo = new PostgresReconditionHouseRepository(pool);
  await assert.rejects(repo.acquireAsset(context, { type: "SCOOTER", purchaseCostMinor: 100 }), { code: "BRANCH_ACCESS_DENIED" });
});

test("validates branch context and monetary values before opening a transaction", async () => {
  let connected = false;
  const repo = new PostgresReconditionHouseRepository({ async connect() { connected = true; } });
  await assert.rejects(repo.acquireAsset({ tenantId, userId }, { type: "MOTORCYCLE", purchaseCostMinor: -1 }));
  assert.equal(connected, false);
});
