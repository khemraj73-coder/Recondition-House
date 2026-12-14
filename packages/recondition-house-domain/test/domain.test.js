import test from "node:test";
import assert from "node:assert/strict";
import { ReconditionHouseStore } from "../src/index.js";

test("records motorcycle purchase, repair and realized profit", () => {
  const store = new ReconditionHouseStore();
  const bike = store.acquireVehicle({ type: "MOTORCYCLE", title: "Honda Shine", make: "Honda", model: "Shine 125", purchaseCostMinor: 18000000, chassisNumber: "CH-001", engineNumber: "EN-001" });
  store.addRepairExpense({ assetId: bike.id, amountMinor: 150000, note: "Service and brake" });
  const sale = store.sellAsset({ assetId: bike.id, salePriceMinor: 19500000, buyerName: "Buyer", idempotencyKey: "bike-sale-1" });
  assert.equal(sale.profitMinor, 1350000);
  assert.equal(store.listAssets()[0].status, "SOLD");
});

test("supports scooters and rejects duplicate chassis or engine identifiers", () => {
  const store = new ReconditionHouseStore();
  store.acquireVehicle({ type: "SCOOTER", title: "Honda Dio", purchaseCostMinor: 5000000, chassisNumber: "CH-2" });
  assert.throws(() => store.acquireVehicle({ type: "MOTORCYCLE", title: "Bike", purchaseCostMinor: 7000000, chassisNumber: "ch-2" }), /already exists/);
});

test("tracks helmet stock by SKU with idempotent sale and profit", () => {
  const store = new ReconditionHouseStore();
  store.addHelmetStock({ sku: "HELM-01", name: "ISI Full Face", quantity: 10, unitCostMinor: 180000, unitPriceMinor: 250000 });
  const sale = store.sellHelmetStock({ sku: "HELM-01", quantity: 2, idempotencyKey: "helmet-sale-1" });
  assert.equal(sale.profitMinor, 140000);
  assert.equal(store.listHelmetStock()[0].quantity, 8);
  assert.equal(store.sellHelmetStock({ sku: "HELM-01", quantity: 2, idempotencyKey: "helmet-sale-1" }).replayed, true);
});

test("manages staff, attendance and monthly payroll", () => {
  const store = new ReconditionHouseStore();
  const staff = store.addStaff({ employeeCode: "EMP-01", fullName: "Staff One", role: "MECHANIC", salaryMinor: 3000000 });
  const attendance = store.recordAttendance({ staffId: staff.id, date: "2026-12-14", status: "PRESENT" });
  assert.equal(attendance.status, "PRESENT");
  const payroll = store.runPayroll({ staffId: staff.id, period: "2026-12", bonusMinor: 200000, deductionMinor: 100000 });
  assert.equal(payroll.netMinor, 3100000);
  assert.throws(() => store.runPayroll({ staffId: staff.id, period: "2026-12" }), /already exists/);
});

test("rejects double sale, duplicate attendance and invalid employee codes", () => {
  const store = new ReconditionHouseStore();
  const staff = store.addStaff({ employeeCode: "EMP-02", fullName: "Staff Two", role: "SALES" });
  assert.throws(() => store.addStaff({ employeeCode: "emp-02", fullName: "Other", role: "SALES" }), /already exists/);
  store.recordAttendance({ staffId: staff.id, date: "2026-12-14", status: "PRESENT" });
  assert.throws(() => store.recordAttendance({ staffId: staff.id, date: "2026-12-14", status: "ABSENT" }), /already recorded/);
  const bike = store.acquireVehicle({ type: "MOTORCYCLE", title: "Bike", purchaseCostMinor: 10000 });
  store.sellAsset({ assetId: bike.id, salePriceMinor: 12000, idempotencyKey: "s1" });
  assert.throws(() => store.sellAsset({ assetId: bike.id, salePriceMinor: 13000, idempotencyKey: "s2" }), /already sold/);
});

test("rejects impossible calendar dates and invalid payroll months", () => {
  const store = new ReconditionHouseStore();
  const staff = store.addStaff({ employeeCode: "DATE-01", fullName: "Date Test", role: "ADMIN" });
  assert.throws(() => store.recordAttendance({ staffId: staff.id, date: "2026-02-31", status: "PRESENT" }), /real calendar date/);
  assert.throws(() => store.runPayroll({ staffId: staff.id, period: "2026-13" }), /valid YYYY-MM/);
});

test("rejects helmet stock quantity and receipt-value overflow", () => {
  const store = new ReconditionHouseStore();
  store.addHelmetStock({ sku: "OVERFLOW", name: "Test Helmet", quantity: Number.MAX_SAFE_INTEGER, unitCostMinor: 0, unitPriceMinor: 0 });
  assert.throws(() => store.addHelmetStock({ sku: "OVERFLOW", name: "Test Helmet", quantity: 1, unitCostMinor: 0, unitPriceMinor: 0 }), /stock exceeds supported range/);
  assert.throws(() => store.addHelmetStock({ sku: "VALUE", name: "Expensive Helmet", quantity: 2, unitCostMinor: Number.MAX_SAFE_INTEGER, unitPriceMinor: 1 }), /receipt value exceeds supported range/);
});

test("rejects idempotency key reuse with a different helmet sale payload", () => {
  const store = new ReconditionHouseStore();
  store.addHelmetStock({ sku: "HELM-02", name: "Helmet", quantity: 10, unitCostMinor: 100, unitPriceMinor: 150 });
  store.sellHelmetStock({ sku: "HELM-02", quantity: 2, idempotencyKey: "shared-key" });
  assert.throws(() => store.sellHelmetStock({ sku: "HELM-02", quantity: 3, idempotencyKey: "shared-key" }), error => error.code === "IDEMPOTENCY_CONFLICT" && error.statusCode === 409);
  assert.equal(store.listHelmetStock()[0].quantity, 8);
});

test("prevents idempotency keys being reused across asset and helmet transactions", () => {
  const store = new ReconditionHouseStore();
  store.addHelmetStock({ sku: "HELM-03", name: "Helmet", quantity: 5, unitCostMinor: 100, unitPriceMinor: 150 });
  const bike = store.acquireVehicle({ type: "MOTORCYCLE", title: "Bike", purchaseCostMinor: 10000 });
  store.sellHelmetStock({ sku: "HELM-03", quantity: 1, idempotencyKey: "cross-operation" });
  assert.throws(() => store.sellAsset({ assetId: bike.id, salePriceMinor: 12000, idempotencyKey: "cross-operation" }), error => error.code === "IDEMPOTENCY_CONFLICT");
  assert.equal(store.listAssets()[0].status, "IN_STOCK");
});

test("rejects idempotency key reuse for a different vehicle or sale amount", () => {
  const store = new ReconditionHouseStore();
  const first = store.acquireVehicle({ type: "MOTORCYCLE", title: "First", purchaseCostMinor: 10000 });
  const second = store.acquireVehicle({ type: "SCOOTER", title: "Second", purchaseCostMinor: 12000 });
  store.sellAsset({ assetId: first.id, salePriceMinor: 15000, idempotencyKey: "asset-key" });
  assert.throws(() => store.sellAsset({ assetId: second.id, salePriceMinor: 15000, idempotencyKey: "asset-key" }), error => error.code === "IDEMPOTENCY_CONFLICT");
  assert.throws(() => store.sellAsset({ assetId: first.id, salePriceMinor: 16000, idempotencyKey: "asset-key" }), error => error.code === "IDEMPOTENCY_CONFLICT");
  assert.equal(store.listAssets()[1].status, "IN_STOCK");
});
