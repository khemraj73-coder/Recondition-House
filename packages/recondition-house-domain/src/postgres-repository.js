import { randomUUID } from "node:crypto";
import { withTenantTransaction } from "./postgres.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const required = (value, field) => {
  if (typeof value !== "string" || !value.trim()) {
    const error = new TypeError(field + " is required");
    error.code = "INVALID_" + field.toUpperCase();
    throw error;
  }
  return value.trim();
};
const money = (value, field) => {
  if (!Number.isSafeInteger(value) || value < 0) {
    const error = new TypeError(field + " must be a non-negative safe integer");
    error.code = "INVALID_" + field.toUpperCase();
    throw error;
  }
  return value;
};
const currency = value => {
  const code = value || "NPR";
  if (typeof code !== "string" || !/^[A-Z]{3}$/.test(code)) {
    const error = new TypeError("currency must be a 3-letter ISO code");
    error.code = "INVALID_CURRENCY";
    throw error;
  }
  return code;
};
const fail = (code, message, statusCode = 422) => Object.assign(new Error(message), { code, statusCode });

function branchFrom(context) {
  const branchId = context?.branchId;
  if (typeof branchId !== "string" || !UUID.test(branchId)) {
    throw fail("INVALID_BRANCH_CONTEXT", "A validated branchId is required");
  }
  return branchId;
}

/**
 * Minimal durable vehicle/asset persistence.
 * tenantId/userId/branchId must be resolved by trusted authentication and
 * tenant-selection middleware, never copied from an untrusted body.
 */
export class PostgresReconditionHouseRepository {
  constructor(pool) {
    if (!pool || typeof pool.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
    this.pool = pool;
  }

  async listAssets(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) {
        throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      }
      const result = await client.query(
        `SELECT id, branch_id, asset_type, title, make, model, model_year, color,
                condition, chassis_number, engine_number, registration_number,
                serial_number, purchase_cost_minor, repair_cost_minor, currency,
                status, seller_name, purchase_reference, acquired_at, sold_at
           FROM assets
          WHERE tenant_id=$1 AND branch_id=$2
          ORDER BY acquired_at DESC, id DESC
          LIMIT 500`,
        [tenantId, branchId]
      );
      return result.rows;
    });
  }

  async acquireAsset(context, input = {}) {
    const branchId = branchFrom(context);
    const type = required(input.type, "type").toUpperCase();
    if (!["MOTORCYCLE", "SCOOTER", "HELMET"].includes(type)) throw fail("INVALID_ASSET_TYPE", "Unsupported asset type");
    const title = required(input.title || type, "title");
    const purchaseCostMinor = money(input.purchaseCostMinor, "purchaseCostMinor");
    const currencyCode = currency(input.currency);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const inserted = await client.query(
        `INSERT INTO assets
          (tenant_id, branch_id, asset_type, title, make, model, model_year, color,
           condition, chassis_number, engine_number, registration_number, serial_number,
           purchase_cost_minor, currency, seller_name, purchase_reference)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id, tenant_id, branch_id, asset_type, title, purchase_cost_minor, currency, status, acquired_at`,
        [tenantId, branchId, type, title, input.make || null, input.model || null,
          input.year ?? null, input.color || null, input.condition || "USED",
          input.chassisNumber || null, input.engineNumber || null,
          input.registrationNumber || null, input.serialNumber || null,
          purchaseCostMinor, currencyCode, input.sellerName || null, input.purchaseReference || null]
      );
      const asset = inserted.rows[0];
      await client.query(
        `INSERT INTO inventory_movements
          (tenant_id, branch_id, asset_id, movement_type, quantity_delta, reference)
         VALUES ($1,$2,$3,'RECEIPT',1,$4)`,
        [tenantId, branchId, asset.id, input.purchaseReference || "ASSET_ACQUISITION"]
      );
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'ASSET_ACQUIRED','ASSET',$3,$4::jsonb)`,
        [tenantId, userId, asset.id, JSON.stringify({ type, purchaseCostMinor, currency: currencyCode })]
      );
      return asset;
    });
  }

  async sellAsset(context, input = {}) {
    const branchId = branchFrom(context);
    const assetId = required(input.assetId, "assetId");
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");
    const salePriceMinor = money(input.salePriceMinor, "salePriceMinor");
    const buyerName = String(input.buyerName || "").trim();
    const customerId = input.customerId ? required(input.customerId, "customerId") : null;
    if (customerId && !UUID.test(customerId)) throw fail("INVALID_CUSTOMER_ID", "customerId must be a UUID");
    const initialPaymentMinor = input.initialPaymentMinor === undefined ? 0 : money(input.initialPaymentMinor, "initialPaymentMinor");
    if (initialPaymentMinor > salePriceMinor) throw fail("PAYMENT_EXCEEDS_TOTAL", "Initial payment cannot exceed the sale total");
    const paymentMethod = String(input.paymentMethod || "CASH").toUpperCase();
    if (!["CASH","BANK_TRANSFER","CARD","WALLET"].includes(paymentMethod)) throw fail("INVALID_PAYMENT_METHOD", "Unsupported payment method");
    const fingerprint = customerId || initialPaymentMinor > 0
      ? JSON.stringify({ operation: "ASSET_SALE", assetId, salePriceMinor, buyerName, customerId, initialPaymentMinor, paymentMethod })
      : JSON.stringify({ operation: "ASSET_SALE", assetId, salePriceMinor, buyerName });
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      // Serialize attempts using this key within the tenant before looking up or
      // creating a sale. This also makes concurrent retries deterministic.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId + ":" + idempotencyKey]);
      const prior = await client.query(
        `SELECT s.id, s.sale_number, s.idempotency_fingerprint, s.total_minor, s.paid_minor,
                s.total_minor-s.paid_minor AS due_minor, s.customer_id, s.currency, s.created_at
           FROM sales s
          WHERE s.tenant_id = $1 AND s.idempotency_key = $2
          LIMIT 1`,
        [tenantId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].idempotency_fingerprint !== fingerprint) {
          throw fail("IDEMPOTENCY_CONFLICT", "Idempotency key was already used for a different sale", 409);
        }
        return { ...prior.rows[0], replayed: true };
      }

      const found = await client.query(
        `SELECT id, branch_id, asset_type, title, purchase_cost_minor, repair_cost_minor,
                currency, status
           FROM assets
          WHERE tenant_id = $1 AND id = $2 AND branch_id = $3
          FOR UPDATE`,
        [tenantId, assetId, branchId]
      );
      const asset = found.rows[0];
      if (!asset) throw fail("ASSET_NOT_FOUND", "Asset not found in the selected branch", 404);
      if (asset.status !== "IN_STOCK") throw fail("ASSET_NOT_AVAILABLE", "Only in-stock assets can be sold");
      if (asset.currency !== (input.currency || asset.currency)) throw fail("CURRENCY_MISMATCH", "Sale currency must match asset currency");
      const totalCostMinor = Number(asset.purchase_cost_minor) + Number(asset.repair_cost_minor);
      if (!Number.isSafeInteger(totalCostMinor)) throw fail("AMOUNT_OVERFLOW", "Asset cost exceeds supported range");
      if (customerId) {
        const customer = await client.query(
          "SELECT id FROM customers WHERE tenant_id=$1 AND branch_id=$2 AND id=$3",
          [tenantId, branchId, customerId]);
        if (!customer.rows[0]) throw fail("CUSTOMER_NOT_FOUND", "Customer not found in this branch", 404);
      }
      const counter = await client.query(
        `INSERT INTO branch_invoice_counters (tenant_id, branch_id, last_number)
         VALUES ($1,$2,1)
         ON CONFLICT (tenant_id, branch_id)
         DO UPDATE SET last_number=branch_invoice_counters.last_number+1
         RETURNING last_number`, [tenantId, branchId]);
      const branch = await client.query("SELECT code FROM branches WHERE tenant_id=$1 AND id=$2", [tenantId, branchId]);
      const saleNumber = "RH-" + branch.rows[0].code + "-" + String(counter.rows[0].last_number).padStart(6, "0");
      const saleId = randomUUID();
      const inserted = await client.query(
        `INSERT INTO sales
          (id, tenant_id, branch_id, sale_number, idempotency_key, idempotency_fingerprint,
           currency, subtotal_minor, discount_minor, total_minor, buyer_name, customer_id, paid_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$8,$9,$10,$11)
         RETURNING id, sale_number, total_minor, paid_minor, total_minor-paid_minor AS due_minor, currency, created_at`,
        [saleId, tenantId, branchId, saleNumber, idempotencyKey, fingerprint,
          asset.currency, salePriceMinor, buyerName || null, customerId, initialPaymentMinor]
      );
      const sale = inserted.rows[0];
      await client.query(
        `INSERT INTO sale_lines
          (tenant_id, sale_id, asset_id, description, quantity, unit_price_minor, line_total_minor)
         VALUES ($1,$2,$3,$4,1,$5,$5)`,
        [tenantId, sale.id, asset.id, asset.title, salePriceMinor]
      );
      await client.query(
        `UPDATE assets SET status = 'SOLD', sold_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, asset.id]
      );
      await client.query(
        `INSERT INTO inventory_movements
          (tenant_id, branch_id, asset_id, movement_type, quantity_delta, reference)
         VALUES ($1,$2,$3,'SALE',-1,$4)`,
        [tenantId, branchId, asset.id, sale.sale_number]
      );
      if (initialPaymentMinor > 0) {
        const requestFingerprint = JSON.stringify({ saleId: sale.id, amountMinor: initialPaymentMinor, paymentMethod, reference: "" });
        const payment = await client.query(
          `INSERT INTO sale_payments
            (tenant_id, branch_id, sale_id, idempotency_key, request_fingerprint, amount_minor, currency, payment_method, reference, received_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9)
           RETURNING id`,
          [tenantId, branchId, sale.id, "initial:" + idempotencyKey, requestFingerprint, initialPaymentMinor, asset.currency, paymentMethod, userId]);
        await client.query(
          `INSERT INTO cashbook_entries
            (tenant_id, branch_id, entry_type, category, amount_minor, currency, payment_method, reference, notes, source_type, source_id, created_by)
           VALUES ($1,$2,'INCOME','SALE_PAYMENT',$3,$4,$5,$6,$7,'SALE_PAYMENT',$8,$9)`,
          [tenantId, branchId, initialPaymentMinor, asset.currency, paymentMethod, sale.sale_number,
            "Initial payment for invoice " + sale.sale_number, payment.rows[0].id, userId]);
      }
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'ASSET_SOLD','SALE',$3,$4::jsonb)`,
        [tenantId, userId, sale.id, JSON.stringify({ assetId, salePriceMinor, totalCostMinor, profitMinor: salePriceMinor - totalCostMinor, customerId, initialPaymentMinor })]
      );
      return { ...sale, assetId, customerId, totalCostMinor, profitMinor: salePriceMinor - totalCostMinor, replayed: false };
    });
  }

  async listHelmetStock(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `SELECT id, sku, name, brand, size, color, quantity, unit_cost_minor,
                unit_price_minor, currency, is_active, created_at
           FROM helmet_skus WHERE tenant_id=$1 AND branch_id=$2
          ORDER BY sku LIMIT 1000`, [tenantId, branchId]);
      return result.rows;
    });
  }

  async receiveHelmetStock(context, input = {}) {
    const branchId = branchFrom(context);
    const sku = required(input.sku, "sku").toUpperCase();
    const name = required(input.name, "name");
    const quantity = input.quantity;
    if (!Number.isSafeInteger(quantity) || quantity < 1) throw fail("INVALID_QUANTITY", "quantity must be a positive safe integer");
    const unitCostMinor = money(input.unitCostMinor, "unitCostMinor");
    const unitPriceMinor = money(input.unitPriceMinor, "unitPriceMinor");
    const currencyCode = currency(input.currency);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `INSERT INTO helmet_skus
          (tenant_id, branch_id, sku, name, quantity, unit_cost_minor, unit_price_minor, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (tenant_id, branch_id, sku) DO UPDATE
           SET name=EXCLUDED.name, quantity=helmet_skus.quantity + EXCLUDED.quantity,
               unit_cost_minor=EXCLUDED.unit_cost_minor, unit_price_minor=EXCLUDED.unit_price_minor
           WHERE helmet_skus.currency=EXCLUDED.currency AND helmet_skus.is_active=true
         RETURNING id, sku, name, quantity, unit_cost_minor, unit_price_minor, currency`,
        [tenantId, branchId, sku, name, quantity, unitCostMinor, unitPriceMinor, currencyCode]);
      if (!result.rows[0]) throw fail("SKU_CURRENCY_MISMATCH", "Existing SKU currency differs or SKU is inactive", 409);
      const product = result.rows[0];
      await client.query(
        `INSERT INTO inventory_movements
          (tenant_id, branch_id, helmet_sku_id, movement_type, quantity_delta, reference)
         VALUES ($1,$2,$3,'RECEIPT',$4,$5)`,
        [tenantId, branchId, product.id, quantity, "HELMET_STOCK_RECEIPT"]);
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'HELMET_STOCK_RECEIVED','HELMET_SKU',$3,$4::jsonb)`,
        [tenantId, userId, product.id, JSON.stringify({ sku, quantity, unitCostMinor, unitPriceMinor, currency: currencyCode })]);
      return product;
    });
  }

  async sellHelmetStock(context, input = {}) {
    const branchId = branchFrom(context);
    const sku = required(input.sku, "sku").toUpperCase();
    const quantity = input.quantity;
    if (!Number.isSafeInteger(quantity) || quantity < 1) throw fail("INVALID_QUANTITY", "quantity must be a positive safe integer");
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");
    const buyerName = String(input.buyerName || "").trim();
    const fingerprint = JSON.stringify({ operation: "HELMET_SALE", sku, quantity, buyerName });
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId + ":" + idempotencyKey]);
      const prior = await client.query(
        "SELECT id, idempotency_fingerprint, sale_number, total_minor, currency, created_at FROM sales WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1",
        [tenantId, idempotencyKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].idempotency_fingerprint !== fingerprint) throw fail("IDEMPOTENCY_CONFLICT", "Idempotency key was already used for a different sale", 409);
        return { ...prior.rows[0], replayed: true };
      }
      const found = await client.query(
        `SELECT id, name, quantity, unit_cost_minor, unit_price_minor, currency
           FROM helmet_skus WHERE tenant_id=$1 AND branch_id=$2 AND sku=$3 AND is_active=true FOR UPDATE`,
        [tenantId, branchId, sku]);
      const product = found.rows[0];
      if (!product) throw fail("SKU_NOT_FOUND", "Helmet SKU not found", 404);
      if (BigInt(product.quantity) < BigInt(quantity)) throw fail("INSUFFICIENT_STOCK", "Not enough helmet stock", 409);
      const unitPriceMinor = Number(product.unit_price_minor);
      const unitCostMinor = Number(product.unit_cost_minor);
      if (!Number.isSafeInteger(unitPriceMinor) || !Number.isSafeInteger(unitCostMinor)) throw fail("AMOUNT_OVERFLOW", "SKU unit amount exceeds supported range");
      const totalMinor = unitPriceMinor * quantity;
      const costMinor = unitCostMinor * quantity;
      if (!Number.isSafeInteger(totalMinor) || !Number.isSafeInteger(costMinor)) throw fail("AMOUNT_OVERFLOW", "Sale amount exceeds supported range");
      const saleId = randomUUID();
      const saleNumber = "RH-" + randomUUID();
      const sale = (await client.query(
        `INSERT INTO sales
          (id, tenant_id, branch_id, sale_number, idempotency_key, idempotency_fingerprint,
           currency, subtotal_minor, discount_minor, total_minor, buyer_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$8,$9)
         RETURNING id, sale_number, total_minor, currency, created_at`,
        [saleId, tenantId, branchId, saleNumber, idempotencyKey, fingerprint, product.currency, totalMinor, buyerName || null])).rows[0];
      await client.query(
        `INSERT INTO sale_lines
          (tenant_id, sale_id, helmet_sku_id, description, quantity, unit_price_minor, line_total_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [tenantId, sale.id, product.id, product.name, quantity, unitPriceMinor, totalMinor]);
      await client.query("UPDATE helmet_skus SET quantity=quantity-$1 WHERE tenant_id=$2 AND id=$3", [quantity, tenantId, product.id]);
      await client.query(
        `INSERT INTO inventory_movements
          (tenant_id, branch_id, helmet_sku_id, movement_type, quantity_delta, reference)
         VALUES ($1,$2,$3,'SALE',$4,$5)`,
        [tenantId, branchId, product.id, -quantity, sale.sale_number]);
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'HELMET_SOLD','SALE',$3,$4::jsonb)`,
        [tenantId, userId, sale.id, JSON.stringify({ sku, quantity, totalMinor, costMinor, profitMinor: totalMinor - costMinor })]);
      return { ...sale, sku, quantity, costMinor, profitMinor: totalMinor - costMinor, replayed: false };
    });
  }

  async addRepairExpense(context, input = {}) {
    const branchId = branchFrom(context);
    const assetId = required(input.assetId, "assetId");
    const amountMinor = money(input.amountMinor, "amountMinor");
    const note = String(input.note || "").trim().slice(0, 240);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `UPDATE assets SET repair_cost_minor=repair_cost_minor+$1
          WHERE tenant_id=$2 AND branch_id=$3 AND id=$4 AND status='IN_STOCK'
          RETURNING id, repair_cost_minor, currency`,
        [amountMinor, tenantId, branchId, assetId]);
      const asset = result.rows[0];
      if (!asset) throw fail("ASSET_NOT_FOUND_OR_UNAVAILABLE", "In-stock vehicle not found in this branch", 404);
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'REPAIR_EXPENSE_ADDED','ASSET',$3,$4::jsonb)`,
        [tenantId, userId, asset.id, JSON.stringify({ amountMinor, note, currency: asset.currency })]);
      return { ...asset, amountMinor, note };
    });
  }

  async listStaff(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `SELECT id, employee_code, full_name, phone, role_title, salary_minor,
                currency, joined_on, status, created_at
           FROM staff WHERE tenant_id=$1 AND branch_id=$2 ORDER BY employee_code LIMIT 1000`,
        [tenantId, branchId]);
      return result.rows;
    });
  }

  async addStaff(context, input = {}) {
    const branchId = branchFrom(context);
    const employeeCode = required(input.employeeCode, "employeeCode").toUpperCase();
    const fullName = required(input.fullName, "fullName");
    const roleTitle = required(input.roleTitle, "roleTitle").toUpperCase();
    const salaryMinor = money(input.salaryMinor ?? 0, "salaryMinor");
    const currencyCode = currency(input.currency);
    const phone = String(input.phone || "").trim().slice(0, 40);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `INSERT INTO staff (tenant_id, branch_id, employee_code, full_name, phone, role_title, salary_minor, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, employee_code, full_name, phone, role_title, salary_minor, currency, joined_on, status`,
        [tenantId, branchId, employeeCode, fullName, phone || null, roleTitle, salaryMinor, currencyCode]);
      return result.rows[0];
    });
  }

  async recordAttendance(context, input = {}) {
    const branchId = branchFrom(context);
    const staffId = required(input.staffId, "staffId");
    const date = required(input.date, "date");
    const status = required(input.status, "status").toUpperCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date + "T00:00:00.000Z").toISOString().slice(0, 10) !== date) throw fail("INVALID_DATE", "date must be a real YYYY-MM-DD date");
    if (!["PRESENT","ABSENT","LEAVE","HALF_DAY","OFF"].includes(status)) throw fail("INVALID_ATTENDANCE_STATUS", "Unsupported attendance status");
    const note = String(input.note || "").trim().slice(0, 240);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const staff = await client.query("SELECT id FROM staff WHERE tenant_id=$1 AND branch_id=$2 AND id=$3 AND status='ACTIVE'", [tenantId, branchId, staffId]);
      if (!staff.rows[0]) throw fail("STAFF_NOT_FOUND", "Active staff member not found in this branch", 404);
      const result = await client.query(
        `INSERT INTO attendance (tenant_id, staff_id, attendance_date, status, note)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, staff_id, attendance_date, status, note, created_at`,
        [tenantId, staffId, date, status, note || null]);
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'ATTENDANCE_RECORDED','ATTENDANCE',$3,$4::jsonb)`,
        [tenantId, userId, result.rows[0].id, JSON.stringify({ staffId, date, status })]);
      return result.rows[0];
    });
  }

  async listAttendance(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `SELECT a.id, a.staff_id, s.employee_code, s.full_name, a.attendance_date, a.status, a.note
           FROM attendance a JOIN staff s ON s.tenant_id=a.tenant_id AND s.id=a.staff_id
          WHERE a.tenant_id=$1 AND s.branch_id=$2
          ORDER BY a.attendance_date DESC, s.employee_code LIMIT 2000`,
        [tenantId, branchId]);
      return result.rows;
    });
  }

  async createPayrollDraft(context, input = {}) {
    const branchId = branchFrom(context);
    const staffId = required(input.staffId, "staffId");
    const period = required(input.period, "period");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw fail("INVALID_PERIOD", "period must use YYYY-MM");
    const bonusMinor = money(input.bonusMinor ?? 0, "bonusMinor");
    const deductionMinor = money(input.deductionMinor ?? 0, "deductionMinor");
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const staff = await client.query(
        "SELECT id, salary_minor, currency FROM staff WHERE tenant_id=$1 AND branch_id=$2 AND id=$3",
        [tenantId, branchId, staffId]);
      const member = staff.rows[0];
      if (!member) throw fail("STAFF_NOT_FOUND", "Staff member not found in this branch", 404);
      const baseSalaryMinor = Number(member.salary_minor);
      if (!Number.isSafeInteger(baseSalaryMinor)) throw fail("AMOUNT_OVERFLOW", "Base salary exceeds supported range");
      const netMinor = baseSalaryMinor + bonusMinor - deductionMinor;
      if (!Number.isSafeInteger(netMinor) || netMinor < 0) throw fail("INVALID_PAYROLL", "Payroll net amount is invalid");
      const result = await client.query(
        `INSERT INTO payroll_drafts
          (tenant_id, staff_id, period, base_salary_minor, bonus_minor, deduction_minor, net_minor, currency)
         VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8)
         RETURNING id, staff_id, period, base_salary_minor, bonus_minor, deduction_minor, net_minor, currency, status`,
        [tenantId, staffId, period + "-01", baseSalaryMinor, bonusMinor, deductionMinor, netMinor, member.currency]);
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'PAYROLL_DRAFT_CREATED','PAYROLL',$3,$4::jsonb)`,
        [tenantId, userId, result.rows[0].id, JSON.stringify({ staffId, period, netMinor })]);
      return result.rows[0];
    });
  }

  async listPayroll(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `SELECT p.id, p.staff_id, s.employee_code, s.full_name, p.period,
                p.base_salary_minor, p.bonus_minor, p.deduction_minor, p.net_minor, p.currency, p.status
           FROM payroll_drafts p JOIN staff s ON s.tenant_id=p.tenant_id AND s.id=p.staff_id
          WHERE p.tenant_id=$1 AND s.branch_id=$2
          ORDER BY p.period DESC, s.employee_code LIMIT 2000`,
        [tenantId, branchId]);
      return result.rows;
    });
  }


  async createBranch(context, input = {}) {
    const currentBranchId = branchFrom(context);
    const code = required(input.code, "code").toUpperCase();
    const name = required(input.name, "name");
    if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(code)) throw fail("INVALID_BRANCH_CODE", "Branch code must be 2–20 letters, numbers, hyphens or underscores");
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (!["OWNER","ADMIN"].includes(membership.role) || membership.branch_id !== null) {
        throw fail("BRANCH_ADMIN_REQUIRED", "A tenant-wide owner or administrator is required to create branches", 403);
      }
      const result = await client.query(
        "INSERT INTO branches (tenant_id, code, name) VALUES ($1,$2,$3) RETURNING id, tenant_id, code, name, is_active, created_at",
        [tenantId, code, name]
      );
      const branch = result.rows[0];
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'BRANCH_CREATED','BRANCH',$3,$4::jsonb)`,
        [tenantId, userId, branch.id, JSON.stringify({ code, name, createdFromBranchId: currentBranchId })]
      );
      return branch;
    });
  }



  async listFinanceSales(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `SELECT s.id, s.sale_number, s.buyer_name, c.full_name AS customer_name, s.customer_id,
                s.currency, s.total_minor, s.paid_minor,
                COALESCE((SELECT SUM(r.amount_minor) FROM sale_refunds r WHERE r.tenant_id=s.tenant_id AND r.sale_id=s.id),0)::bigint AS refunded_minor,
                s.total_minor-s.paid_minor AS due_minor,
                s.status, s.created_at
           FROM sales s LEFT JOIN customers c ON c.tenant_id=s.tenant_id AND c.id=s.customer_id
          WHERE s.tenant_id=$1 AND s.branch_id=$2
          ORDER BY s.created_at DESC LIMIT 500`,
        [tenantId, branchId]);
      return result.rows;
    });
  }

  async recordSalePayment(context, input = {}) {
    const branchId = branchFrom(context);
    const saleId = required(input.saleId, "saleId");
    if (!UUID.test(saleId)) throw fail("INVALID_SALE_ID", "saleId must be a UUID");
    const amountMinor = money(input.amountMinor, "amountMinor");
    if (amountMinor < 1) throw fail("INVALID_PAYMENT_AMOUNT", "Payment amount must be greater than zero");
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");
    if (idempotencyKey.length > 160) throw fail("INVALID_IDEMPOTENCY_KEY", "Idempotency key is too long");
    const paymentMethod = String(input.paymentMethod || "CASH").toUpperCase();
    if (!["CASH","BANK_TRANSFER","CARD","WALLET"].includes(paymentMethod)) throw fail("INVALID_PAYMENT_METHOD", "Unsupported payment method");
    const reference = String(input.reference || "").trim().slice(0, 120);
    const fingerprint = JSON.stringify({ saleId, amountMinor, paymentMethod, reference });
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId + ":PAYMENT:" + idempotencyKey]);
      const prior = await client.query(
        "SELECT id, request_fingerprint, amount_minor, payment_method, created_at FROM sale_payments WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1",
        [tenantId, idempotencyKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) throw fail("IDEMPOTENCY_CONFLICT", "Payment key was already used for a different request", 409);
        return { ...prior.rows[0], replayed: true };
      }
      const found = await client.query(
        "SELECT id, total_minor, paid_minor, currency, status FROM sales WHERE tenant_id=$1 AND branch_id=$2 AND id=$3 FOR UPDATE",
        [tenantId, branchId, saleId]);
      const sale = found.rows[0];
      if (!sale) throw fail("SALE_NOT_FOUND", "Sale not found in this branch", 404);
      if (sale.status !== "COMPLETED") throw fail("SALE_NOT_PAYABLE", "Only completed sales can receive payments", 409);
      const due = BigInt(sale.total_minor) - BigInt(sale.paid_minor);
      if (BigInt(amountMinor) > due) throw fail("PAYMENT_EXCEEDS_DUE", "Payment cannot exceed the outstanding balance", 409);
      const payment = (await client.query(
        `INSERT INTO sale_payments
          (tenant_id, branch_id, sale_id, idempotency_key, request_fingerprint, amount_minor, currency, payment_method, reference, received_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING id, sale_id, amount_minor, currency, payment_method, reference, created_at`,
        [tenantId, branchId, saleId, idempotencyKey, fingerprint, amountMinor, sale.currency, paymentMethod, reference || null, userId])).rows[0];
      const updated = (await client.query(
        "UPDATE sales SET paid_minor=paid_minor+$1 WHERE tenant_id=$2 AND branch_id=$3 AND id=$4 RETURNING paid_minor,total_minor,total_minor-paid_minor AS due_minor",
        [amountMinor, tenantId, branchId, saleId])).rows[0];
      await client.query(
        `INSERT INTO cashbook_entries
          (tenant_id, branch_id, entry_type, category, amount_minor, currency, payment_method, reference, notes, source_type, source_id, created_by)
         VALUES ($1,$2,'INCOME','SALE_PAYMENT',$3,$4,$5,$6,$7,'SALE_PAYMENT',$8,$9)`,
        [tenantId, branchId, amountMinor, sale.currency, paymentMethod, reference || null, "Payment received for sale " + saleId, payment.id, userId]);
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'SALE_PAYMENT_RECORDED','SALE',$3,$4::jsonb)`,
        [tenantId, userId, saleId, JSON.stringify({ paymentId: payment.id, amountMinor, paymentMethod, dueMinor: updated.due_minor })]);
      return { ...payment, ...updated, replayed: false };
    });
  }


  async recordSaleRefund(context, input = {}) {
    const branchId = branchFrom(context);
    const saleId = required(input.saleId, "saleId");
    if (!UUID.test(saleId)) throw fail("INVALID_SALE_ID", "saleId must be a UUID");
    const amountMinor = money(input.amountMinor, "amountMinor");
    if (amountMinor < 1) throw fail("INVALID_REFUND_AMOUNT", "Refund amount must be greater than zero");
    const idempotencyKey = required(input.idempotencyKey, "idempotencyKey");
    if (idempotencyKey.length > 160) throw fail("INVALID_IDEMPOTENCY_KEY", "Idempotency key is too long");
    const paymentMethod = String(input.paymentMethod || "CASH").toUpperCase();
    if (!["CASH","BANK_TRANSFER","CARD","WALLET"].includes(paymentMethod)) throw fail("INVALID_PAYMENT_METHOD", "Unsupported refund method");
    const reason = required(input.reason, "reason").slice(0, 240);
    const reference = String(input.reference || "").trim().slice(0, 120);
    const fingerprint = JSON.stringify({ saleId, amountMinor, paymentMethod, reason, reference });
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId + ":REFUND:" + idempotencyKey]);
      const prior = await client.query(
        "SELECT id, request_fingerprint, amount_minor, payment_method, reason, reference, created_at FROM sale_refunds WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1",
        [tenantId, idempotencyKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) throw fail("IDEMPOTENCY_CONFLICT", "Refund key was already used for a different request", 409);
        return { ...prior.rows[0], replayed: true };
      }
      const found = await client.query(
        "SELECT id, total_minor, paid_minor, currency, status FROM sales WHERE tenant_id=$1 AND branch_id=$2 AND id=$3 FOR UPDATE",
        [tenantId, branchId, saleId]);
      const sale = found.rows[0];
      if (!sale) throw fail("SALE_NOT_FOUND", "Sale not found in this branch", 404);
      if (sale.status !== "COMPLETED") throw fail("SALE_NOT_REFUNDABLE", "Only completed sales can be refunded", 409);
      const previous = await client.query(
        "SELECT COALESCE(SUM(amount_minor),0)::bigint AS refunded_minor FROM sale_refunds WHERE tenant_id=$1 AND sale_id=$2",
        [tenantId, saleId]);
      const refundable = BigInt(sale.paid_minor) - BigInt(previous.rows[0].refunded_minor);
      if (BigInt(amountMinor) > refundable) throw fail("REFUND_EXCEEDS_PAID", "Refund cannot exceed the amount actually received and not previously refunded", 409);
      const refund = (await client.query(
        `INSERT INTO sale_refunds
          (tenant_id, branch_id, sale_id, idempotency_key, request_fingerprint, amount_minor, currency, payment_method, reason, reference, issued_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING id, sale_id, amount_minor, currency, payment_method, reason, reference, created_at`,
        [tenantId, branchId, saleId, idempotencyKey, fingerprint, amountMinor, sale.currency, paymentMethod, reason, reference || null, userId])).rows[0];
      await client.query(
        `INSERT INTO cashbook_entries
          (tenant_id, branch_id, entry_type, category, amount_minor, currency, payment_method, reference, notes, source_type, source_id, created_by)
         VALUES ($1,$2,'EXPENSE','SALE_REFUND',$3,$4,$5,$6,$7,'SALE_REFUND',$8,$9)`,
        [tenantId, branchId, amountMinor, sale.currency, paymentMethod, reference || null, reason, refund.id, userId]);
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'SALE_REFUND_RECORDED','SALE',$3,$4::jsonb)`,
        [tenantId, userId, saleId, JSON.stringify({ refundId: refund.id, amountMinor, paymentMethod, reason })]);
      return { ...refund, refunded_minor: (BigInt(previous.rows[0].refunded_minor) + BigInt(amountMinor)).toString(), replayed: false };
    });
  }

  async listCashbook(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `SELECT id, entry_type, category, amount_minor, currency, payment_method,
                reference, notes, source_type, source_id, created_at
           FROM cashbook_entries
          WHERE tenant_id=$1 AND branch_id=$2
          ORDER BY created_at DESC LIMIT 1000`,
        [tenantId, branchId]);
      return result.rows;
    });
  }

  async recordCashbookExpense(context, input = {}) {
    const branchId = branchFrom(context);
    const category = required(input.category, "category").slice(0, 80);
    const amountMinor = money(input.amountMinor, "amountMinor");
    if (amountMinor < 1) throw fail("INVALID_EXPENSE_AMOUNT", "Expense amount must be greater than zero");
    const currencyCode = currency(input.currency);
    const paymentMethod = String(input.paymentMethod || "CASH").toUpperCase();
    if (!["CASH","BANK_TRANSFER","CARD","WALLET","OTHER"].includes(paymentMethod)) throw fail("INVALID_PAYMENT_METHOD", "Unsupported payment method");
    const reference = String(input.reference || "").trim().slice(0, 120);
    const notes = String(input.notes || "").trim().slice(0, 500);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const entry = (await client.query(
        `INSERT INTO cashbook_entries
          (tenant_id, branch_id, entry_type, category, amount_minor, currency, payment_method, reference, notes, source_type, created_by)
         VALUES ($1,$2,'EXPENSE',$3,$4,$5,$6,$7,$8,'MANUAL_EXPENSE',$9)
         RETURNING id, entry_type, category, amount_minor, currency, payment_method, reference, notes, created_at`,
        [tenantId, branchId, category, amountMinor, currencyCode, paymentMethod, reference || null, notes || null, userId])).rows[0];
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'CASHBOOK_EXPENSE_RECORDED','CASHBOOK_ENTRY',$3,$4::jsonb)`,
        [tenantId, userId, entry.id, JSON.stringify({ category, amountMinor, currency: currencyCode, paymentMethod })]);
      return entry;
    });
  }


  async listCustomers(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        "SELECT id, full_name, phone, email, address, notes, created_at FROM customers WHERE tenant_id=$1 AND branch_id=$2 ORDER BY full_name LIMIT 2000",
        [tenantId, branchId]);
      return result.rows;
    });
  }

  async createCustomer(context, input = {}) {
    const branchId = branchFrom(context);
    const fullName = required(input.fullName, "fullName");
    const phone = input.phone ? String(input.phone).trim().slice(0, 40) : null;
    const email = input.email ? String(input.email).trim().slice(0, 254) : null;
    const address = input.address ? String(input.address).trim().slice(0, 240) : null;
    const notes = input.notes ? String(input.notes).trim().slice(0, 1000) : null;
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `INSERT INTO customers (tenant_id, branch_id, full_name, phone, email, address, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING id, full_name, phone, email, address, notes, created_at`,
        [tenantId, branchId, fullName, phone, email, address, notes]);
      await client.query(
        "INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata) VALUES ($1,$2,'CUSTOMER_CREATED','CUSTOMER',$3,$4::jsonb)",
        [tenantId, userId, result.rows[0].id, JSON.stringify({ fullName })]);
      return result.rows[0];
    });
  }

  async listCustomerBalances(context) {
    const branchId = branchFrom(context);
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      const result = await client.query(
        `SELECT c.id, c.full_name, c.phone,
                (COALESCE(SUM(s.total_minor),0)-COALESCE(SUM(COALESCE(rf.refunded_minor,0)),0))::bigint AS billed_minor,
                (COALESCE(SUM(s.paid_minor),0)-COALESCE(SUM(COALESCE(rf.refunded_minor,0)),0))::bigint AS paid_minor,
                COALESCE(SUM(s.total_minor-s.paid_minor),0)::bigint AS due_minor,
                COALESCE(SUM(COALESCE(rf.refunded_minor,0)),0)::bigint AS refunded_minor
           FROM customers c LEFT JOIN sales s
             ON s.tenant_id=c.tenant_id AND s.customer_id=c.id AND s.branch_id=c.branch_id AND s.status='COMPLETED'
           LEFT JOIN (
             SELECT tenant_id,sale_id,SUM(amount_minor)::bigint AS refunded_minor
               FROM sale_refunds GROUP BY tenant_id,sale_id
           ) rf ON rf.tenant_id=s.tenant_id AND rf.sale_id=s.id
          WHERE c.tenant_id=$1 AND c.branch_id=$2
          GROUP BY c.id ORDER BY c.full_name LIMIT 500`,
        [tenantId, branchId]);
      return result.rows;
    });
  }

}
