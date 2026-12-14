class DomainError extends Error {
  constructor(code, message, statusCode = 422) { super(message); this.name = "DomainError"; this.code = code; this.statusCode = statusCode; }
}

const required = (value, field) => {
  if (typeof value !== "string" || !value.trim()) throw new DomainError("INVALID_" + field.toUpperCase(), field + " is required");
  return value.trim();
};
const positive = (value, field, zero = false) => {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1)) throw new DomainError("INVALID_" + field.toUpperCase(), field + " must be a " + (zero ? "non-negative" : "positive") + " safe integer");
  return value;
};
const currency = value => {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) throw new DomainError("INVALID_CURRENCY", "currency must be a 3-letter ISO code");
  return value;
};
const normalized = value => typeof value === "string" && value.trim() ? value.trim().toUpperCase() : null;
const BIKE_TYPES = new Set(["MOTORCYCLE", "SCOOTER"]);
const HELMET_TYPES = new Set(["HELMET"]);

export class ReconditionHouseStore {
  #assets = new Map();
  #accessories = new Map();
  #staff = new Map();
  #attendance = new Map();
  #payroll = new Map();
  #ledger = [];
  #idempotency = new Map();
  #sequence = 0;
  #id(prefix) { this.#sequence += 1; return prefix + "-" + String(this.#sequence).padStart(6, "0"); }
  #replayOrConflict(key, fingerprint) {
    const previous = this.#idempotency.get(key);
    if (!previous) return null;
    if (previous.fingerprint !== fingerprint) throw new DomainError("IDEMPOTENCY_CONFLICT", "Idempotency key was already used for a different transaction", 409);
    return { ...previous.result, replayed: true };
  }

  acquireVehicle(input = {}) {
    const type = required(input.type, "type").toUpperCase();
    if (!BIKE_TYPES.has(type)) throw new DomainError("INVALID_VEHICLE_TYPE", "Vehicle type must be MOTORCYCLE or SCOOTER");
    return this.#acquireAsset({ ...input, type, title: input.title || type });
  }

  acquireHelmet(input = {}) {
    return this.#acquireAsset({ ...input, type: "HELMET", title: input.title || "Helmet" });
  }

  #acquireAsset(input) {
    const type = required(input.type, "type").toUpperCase();
    const purchaseCostMinor = positive(input.purchaseCostMinor, "purchaseCostMinor", true);
    const currencyCode = currency(input.currency || "NPR");
    const chassis = normalized(input.chassisNumber);
    const engine = normalized(input.engineNumber);
    const registration = normalized(input.registrationNumber);
    const serial = normalized(input.serialNumber);
    for (const asset of this.#assets.values()) {
      if ((chassis && asset.chassisNumber === chassis) || (engine && asset.engineNumber === engine) ||
          (registration && asset.registrationNumber === registration) || (serial && asset.serialNumber === serial)) {
        throw new DomainError("DUPLICATE_ASSET_IDENTIFIER", "Chassis, engine, registration or serial number already exists");
      }
    }
    const asset = {
      id: this.#id("AST"), type, title: required(input.title || type, "title"),
      make: String(input.make || "").trim(), model: String(input.model || "").trim(),
      year: input.year == null ? null : positive(input.year, "year"),
      color: String(input.color || "").trim(), condition: String(input.condition || "USED").toUpperCase(),
      chassisNumber: chassis, engineNumber: engine, registrationNumber: registration, serialNumber: serial,
      purchaseCostMinor, repairCostMinor: 0, currency: currencyCode,
      status: "IN_STOCK", sellerName: String(input.sellerName || "").trim(),
      purchaseReference: String(input.purchaseReference || "").trim(),
      createdAt: new Date().toISOString(), soldAt: null, sale: null
    };
    this.#assets.set(asset.id, asset);
    this.#ledger.push({ id: this.#id("LED"), assetId: asset.id, type: "PURCHASE", amountMinor: purchaseCostMinor, currency: currencyCode, createdAt: asset.createdAt });
    return this.#assetSnapshot(asset);
  }

  addRepairExpense(input = {}) {
    const asset = this.#assets.get(required(input.assetId, "assetId"));
    if (!asset) throw new DomainError("ASSET_NOT_FOUND", "Asset not found", 404);
    if (asset.status !== "IN_STOCK") throw new DomainError("ASSET_NOT_AVAILABLE", "Only in-stock assets can receive repair expenses");
    const amountMinor = positive(input.amountMinor, "amountMinor", true);
    if (!Number.isSafeInteger(asset.repairCostMinor + amountMinor)) throw new DomainError("AMOUNT_OVERFLOW", "Repair cost exceeds supported range");
    asset.repairCostMinor += amountMinor;
    const entry = { id: this.#id("LED"), assetId: asset.id, type: "REPAIR_EXPENSE", amountMinor, currency: asset.currency, note: String(input.note || "").trim().slice(0, 240), createdAt: new Date().toISOString() };
    this.#ledger.push(entry);
    return { ...entry, totalRepairCostMinor: asset.repairCostMinor };
  }

  addHelmetStock(input = {}) {
    const sku = required(input.sku, "sku").toUpperCase();
    const name = required(input.name, "name");
    const quantity = positive(input.quantity, "quantity");
    const unitCostMinor = positive(input.unitCostMinor, "unitCostMinor", true);
    const unitPriceMinor = positive(input.unitPriceMinor, "unitPriceMinor", true);
    const code = currency(input.currency || "NPR");
    const receiptValueMinor = quantity * unitCostMinor;
    if (!Number.isSafeInteger(receiptValueMinor)) throw new DomainError("AMOUNT_OVERFLOW", "Helmet receipt value exceeds supported range");
    const existing = this.#accessories.get(sku);
    if (existing && existing.currency !== code) throw new DomainError("CURRENCY_MISMATCH", "SKU currency cannot be changed");
    if (existing && !Number.isSafeInteger(existing.quantity + quantity)) throw new DomainError("QUANTITY_OVERFLOW", "Helmet stock exceeds supported range");
    const product = existing || { id: this.#id("ACC"), sku, name, quantity: 0, unitCostMinor, unitPriceMinor, currency: code };
    product.quantity += quantity;
    product.name = name;
    product.unitCostMinor = unitCostMinor;
    product.unitPriceMinor = unitPriceMinor;
    this.#accessories.set(sku, product);
    this.#ledger.push({ id: this.#id("LED"), accessoryId: product.id, type: "HELMET_STOCK_RECEIPT", quantity, amountMinor: quantity * unitCostMinor, currency: code, createdAt: new Date().toISOString() });
    return { ...product };
  }

  sellHelmetStock(input = {}) {
    const key = required(input.idempotencyKey, "idempotencyKey");
    const sku = required(input.sku, "sku").toUpperCase();
    const quantity = positive(input.quantity, "quantity");
    const fingerprint = JSON.stringify({ operation: "HELMET_SALE", sku, quantity });
    const replay = this.#replayOrConflict(key, fingerprint);
    if (replay) return replay;
    const product = this.#accessories.get(sku);
    if (!product) throw new DomainError("SKU_NOT_FOUND", "Helmet SKU not found", 404);
    if (product.quantity < quantity) throw new DomainError("INSUFFICIENT_STOCK", "Not enough helmet stock");
    const totalMinor = product.unitPriceMinor * quantity;
    const costMinor = product.unitCostMinor * quantity;
    if (!Number.isSafeInteger(totalMinor) || !Number.isSafeInteger(costMinor) || !Number.isSafeInteger(totalMinor - costMinor)) throw new DomainError("AMOUNT_OVERFLOW", "Transaction amount exceeds supported range");
    product.quantity -= quantity;
    const sale = { id: this.#id("SAL"), sku: product.sku, quantity, totalMinor, costMinor, profitMinor: totalMinor - costMinor, currency: product.currency, idempotencyKey: key, createdAt: new Date().toISOString() };
    this.#ledger.push({ id: this.#id("LED"), accessoryId: product.id, type: "HELMET_SALE", quantity: -quantity, amountMinor: totalMinor, currency: product.currency, reference: sale.id, createdAt: sale.createdAt });
    this.#idempotency.set(key, { fingerprint, result: sale });
    return { ...sale, replayed: false };
  }

  sellAsset(input = {}) {
    const key = required(input.idempotencyKey, "idempotencyKey");
    const assetId = required(input.assetId, "assetId");
    const salePriceMinor = positive(input.salePriceMinor, "salePriceMinor", true);
    const fingerprint = JSON.stringify({ operation: "ASSET_SALE", assetId, salePriceMinor, buyerName: String(input.buyerName || "").trim() });
    const replay = this.#replayOrConflict(key, fingerprint);
    if (replay) return replay;
    const asset = this.#assets.get(assetId);
    if (!asset) throw new DomainError("ASSET_NOT_FOUND", "Asset not found", 404);
    if (asset.status !== "IN_STOCK") throw new DomainError("ASSET_NOT_AVAILABLE", "This asset is already sold or reserved");
    const totalCostMinor = asset.purchaseCostMinor + asset.repairCostMinor;
    if (!Number.isSafeInteger(totalCostMinor)) throw new DomainError("AMOUNT_OVERFLOW", "Asset cost exceeds supported range");
    const sale = { id: this.#id("SAL"), assetId: asset.id, salePriceMinor, purchaseCostMinor: asset.purchaseCostMinor, repairCostMinor: asset.repairCostMinor, totalCostMinor, profitMinor: salePriceMinor - totalCostMinor, currency: asset.currency, buyerName: String(input.buyerName || "").trim(), idempotencyKey: key, createdAt: new Date().toISOString() };
    asset.status = "SOLD";
    asset.soldAt = sale.createdAt;
    asset.sale = sale;
    this.#ledger.push({ id: this.#id("LED"), assetId: asset.id, type: "ASSET_SALE", amountMinor: salePriceMinor, currency: asset.currency, reference: sale.id, createdAt: sale.createdAt });
    this.#idempotency.set(key, { fingerprint, result: sale });
    return { ...sale, replayed: false };
  }

  addStaff(input = {}) {
    const employeeCode = required(input.employeeCode, "employeeCode").toUpperCase();
    if ([...this.#staff.values()].some(s => s.employeeCode === employeeCode)) throw new DomainError("DUPLICATE_EMPLOYEE_CODE", "Employee code already exists");
    const staff = {
      id: this.#id("STF"), employeeCode, fullName: required(input.fullName, "fullName"),
      phone: String(input.phone || "").trim(), role: required(input.role, "role").toUpperCase(),
      branchId: String(input.branchId || "MAIN").trim(), salaryMinor: positive(input.salaryMinor ?? 0, "salaryMinor", true),
      currency: currency(input.currency || "NPR"), joinedAt: input.joinedAt || new Date().toISOString().slice(0, 10),
      status: "ACTIVE", createdAt: new Date().toISOString()
    };
    this.#staff.set(staff.id, staff);
    return { ...staff };
  }

  setStaffStatus(input = {}) {
    const staff = this.#staff.get(required(input.staffId, "staffId"));
    if (!staff) throw new DomainError("STAFF_NOT_FOUND", "Staff member not found", 404);
    const status = required(input.status, "status").toUpperCase();
    if (!["ACTIVE", "INACTIVE", "SUSPENDED"].includes(status)) throw new DomainError("INVALID_STAFF_STATUS", "Status must be ACTIVE, INACTIVE or SUSPENDED");
    staff.status = status;
    return { ...staff };
  }

  recordAttendance(input = {}) {
    const staff = this.#staff.get(required(input.staffId, "staffId"));
    if (!staff) throw new DomainError("STAFF_NOT_FOUND", "Staff member not found", 404);
    if (staff.status !== "ACTIVE") throw new DomainError("STAFF_INACTIVE", "Attendance cannot be recorded for inactive staff");
    const date = required(input.date, "date");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date + "T00:00:00.000Z").toISOString().slice(0, 10) !== date) throw new DomainError("INVALID_DATE", "Date must be a real calendar date in YYYY-MM-DD format");
    const status = required(input.status, "status").toUpperCase();
    if (!["PRESENT", "ABSENT", "LEAVE", "HALF_DAY", "OFF"].includes(status)) throw new DomainError("INVALID_ATTENDANCE_STATUS", "Unsupported attendance status");
    const key = staff.id + ":" + date;
    if (this.#attendance.has(key)) throw new DomainError("ATTENDANCE_EXISTS", "Attendance already recorded for this staff member and date");
    const record = { id: this.#id("ATT"), staffId: staff.id, date, status, note: String(input.note || "").trim(), createdAt: new Date().toISOString() };
    this.#attendance.set(key, record);
    return { ...record };
  }

  runPayroll(input = {}) {
    const staff = this.#staff.get(required(input.staffId, "staffId"));
    if (!staff) throw new DomainError("STAFF_NOT_FOUND", "Staff member not found", 404);
    const period = required(input.period, "period");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new DomainError("INVALID_PERIOD", "Payroll period must use a valid YYYY-MM month");
    const key = staff.id + ":" + period;
    if (this.#payroll.has(key)) throw new DomainError("PAYROLL_EXISTS", "Payroll already exists for this staff member and period");
    const bonusMinor = positive(input.bonusMinor ?? 0, "bonusMinor", true);
    const deductionMinor = positive(input.deductionMinor ?? 0, "deductionMinor", true);
    const grossMinor = staff.salaryMinor + bonusMinor;
    const netMinor = grossMinor - deductionMinor;
    if (!Number.isSafeInteger(grossMinor) || !Number.isSafeInteger(netMinor) || netMinor < 0) throw new DomainError("INVALID_PAYROLL", "Payroll amount is invalid");
    const record = { id: this.#id("PAY"), staffId: staff.id, period, baseSalaryMinor: staff.salaryMinor, bonusMinor, deductionMinor, netMinor, currency: staff.currency, status: "DRAFT", createdAt: new Date().toISOString() };
    this.#payroll.set(key, record);
    return { ...record };
  }

  listAssets() { return [...this.#assets.values()].map(x => this.#assetSnapshot(x)); }
  listHelmetStock() { return [...this.#accessories.values()].map(x => ({ ...x })); }
  listStaff() { return [...this.#staff.values()].map(x => ({ ...x })); }
  listAttendance(staffId) { return [...this.#attendance.values()].filter(x => !staffId || x.staffId === staffId).map(x => ({ ...x })); }
  listPayroll(staffId) { return [...this.#payroll.values()].filter(x => !staffId || x.staffId === staffId).map(x => ({ ...x })); }
  getLedger(assetId) { return this.#ledger.filter(x => !assetId || x.assetId === assetId).map(x => ({ ...x })); }
  #assetSnapshot(asset) { return { ...asset, sale: asset.sale ? { ...asset.sale } : null }; }
}
