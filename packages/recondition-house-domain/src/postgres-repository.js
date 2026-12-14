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
    const fingerprint = JSON.stringify({ operation: "ASSET_SALE", assetId, salePriceMinor, buyerName });
    return withTenantTransaction(this.pool, context, async ({ client, tenantId, userId, membership }) => {
      if (membership.branch_id && membership.branch_id !== branchId) throw fail("BRANCH_ACCESS_DENIED", "User is not a member of the selected branch", 403);
      // Serialize attempts using this key within the tenant before looking up or
      // creating a sale. This also makes concurrent retries deterministic.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId + ":" + idempotencyKey]);
      const prior = await client.query(
        `SELECT s.id, s.idempotency_fingerprint, s.total_minor, s.currency, s.created_at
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
      const saleNumber = "RH-" + randomUUID();
      const saleId = randomUUID();
      const inserted = await client.query(
        `INSERT INTO sales
          (id, tenant_id, branch_id, sale_number, idempotency_key, idempotency_fingerprint,
           currency, subtotal_minor, discount_minor, total_minor, buyer_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$8,$9)
         RETURNING id, sale_number, total_minor, currency, created_at`,
        [saleId, tenantId, branchId, saleNumber, idempotencyKey, fingerprint,
          asset.currency, salePriceMinor, buyerName || null]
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
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1,$2,'ASSET_SOLD','SALE',$3,$4::jsonb)`,
        [tenantId, userId, sale.id, JSON.stringify({ assetId, salePriceMinor, totalCostMinor, profitMinor: salePriceMinor - totalCostMinor })]
      );
      return { ...sale, assetId, totalCostMinor, profitMinor: salePriceMinor - totalCostMinor, replayed: false };
    });
  }
}
