import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { PostgresReconditionHouseRepository } from "../../packages/recondition-house-domain/src/postgres-repository.js";
import { withTenantTransaction } from "../../packages/recondition-house-domain/src/postgres.js";

const scrypt = promisify(scryptCallback);
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE = "rh_session";
const hashToken = token => createHash("sha256").update(token).digest("hex");
const json = (res, status, value, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  res.end(JSON.stringify(value));
};
const parseCookies = header => Object.fromEntries(String(header || "").split(";").map(part => {
  const i = part.indexOf("=");
  return i < 0 ? ["", ""] : [part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim())];
}).filter(([k]) => k));
const cookieHeader = (token, secure) => `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_MS / 1000)}${secure ? "; Secure" : ""}`;
const clearCookie = secure => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
const emailValue = value => {
  if (typeof value !== "string" || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw Object.assign(new Error("A valid email address is required"), { statusCode: 422, code: "INVALID_EMAIL" });
  return value.trim().toLowerCase();
};
const slugValue = value => {
  const slug = String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 63);
  if (slug.length < 2) throw Object.assign(new Error("Business slug must contain at least two characters"), { statusCode: 422, code: "INVALID_SLUG" });
  return slug;
};
const passwordHash = async password => {
  if (typeof password !== "string" || password.length < 12 || password.length > 256) throw Object.assign(new Error("Password must be 12–256 characters"), { statusCode: 422, code: "WEAK_PASSWORD" });
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt:${salt.toString("hex")}:${Buffer.from(derived).toString("hex")}`;
};
const verifyPassword = async (password, stored) => {
  if (typeof password !== "string" || typeof stored !== "string") return false;
  const [scheme, saltHex, hashHex] = stored.split(":");
  if (scheme !== "scrypt" || !/^[0-9a-f]{32}$/.test(saltHex || "") || !/^[0-9a-f]{128}$/.test(hashHex || "")) return false;
  const derived = Buffer.from(await scrypt(password, Buffer.from(saltHex, "hex"), 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }));
  return timingSafeEqual(derived, Buffer.from(hashHex, "hex"));
};
async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 65536) throw Object.assign(new Error("Request body is too large"), { statusCode: 413, code: "BODY_TOO_LARGE" });
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error("Request body must be valid JSON"), { statusCode: 400, code: "INVALID_JSON" }); }
}
const safeUser = row => ({ id: row.user_id || row.id, email: row.email, displayName: row.display_name, tenantId: row.tenant_id, tenantName: row.legal_name, branchId: row.branch_id, branchName: row.branch_name, role: row.role });

export function createApiHandler({ pool, bootstrapKey, secureCookies = process.env.NODE_ENV === "production" }) {
  if (!pool || typeof pool.query !== "function" || typeof pool.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
  const repository = new PostgresReconditionHouseRepository(pool);
  const loginAttempts = new Map();

  async function sessionFor(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token || token.length < 32 || token.length > 256) return null;
    const result = await pool.query(
      `SELECT s.id AS session_id, s.user_id, s.tenant_id, s.branch_id, u.email, u.display_name
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL
          AND s.expires_at > now() AND u.disabled_at IS NULL
        LIMIT 1`,
      [hashToken(token)]
    );
    const row = result.rows[0];
    if (!row) return null;
    const scoped = await withTenantTransaction(pool, { tenantId: row.tenant_id, userId: row.user_id }, async ({ client, membership }) => {
      if (membership.branch_id && membership.branch_id !== row.branch_id) return null;
      const branch = await client.query(
        "SELECT id, name FROM branches WHERE tenant_id=$1 AND id=$2 AND is_active=true",
        [row.tenant_id, row.branch_id]
      );
      return branch.rows[0] ? { role: membership.role, branchName: branch.rows[0].name } : null;
    });
    if (!scoped) return null;
    return { userId: row.user_id, sessionId: row.session_id, tenantId: row.tenant_id,
      branchId: row.branch_id, email: row.email, displayName: row.display_name,
      role: scoped.role, branchName: scoped.branchName };
  }

  async function issueSession(userId, tenantId, branchId, res) {
    const token = randomBytes(32).toString("base64url");
    await pool.query(
      "INSERT INTO sessions (user_id, tenant_id, branch_id, token_hash, expires_at) VALUES ($1,$2,$3,$4,now() + interval '7 days')",
      [userId, tenantId, branchId, hashToken(token)]
    );
    res.setHeader("set-cookie", cookieHeader(token, secureCookies));
  }

  return async function handleApi(req, res) {
    const path = new URL(req.url || "/", "http://localhost").pathname;
    if (!path.startsWith("/api/")) return false;
    try {
      if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
        const origin = req.headers.origin;
        const host = req.headers.host;
        if (origin) {
          const parsed = new URL(origin);
          if (parsed.host !== host || !["http:", "https:"].includes(parsed.protocol)) return json(res, 403, { error: "Cross-origin request denied", code: "ORIGIN_DENIED" }), true;
        }
      }

      if (req.method === "GET" && path === "/api/setup/status") {
        const result = await pool.query("SELECT EXISTS (SELECT 1 FROM tenants) AS initialized");
        json(res, 200, { setupRequired: !result.rows[0].initialized });
        return true;
      }

      if (req.method === "GET" && path === "/api/health") {
        await pool.query("SELECT 1");
        json(res, 200, { status: "ok", database: "connected" });
        return true;
      }

      if (req.method === "POST" && path === "/api/setup/bootstrap") {
        if (!bootstrapKey || typeof bootstrapKey !== "string") return json(res, 404, { error: "Not found" }), true;
        const body = await readBody(req);
        const supplied = String(body.setupKey || "");
        const expected = Buffer.from(bootstrapKey);
        const actual = Buffer.from(supplied);
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return json(res, 403, { error: "Setup key is invalid", code: "SETUP_DENIED" }), true;
        const email = emailValue(body.email);
        const displayName = String(body.ownerName || "").trim().slice(0, 120);
        const legalName = String(body.businessName || "").trim().slice(0, 180);
        if (!displayName || !legalName) return json(res, 422, { error: "Owner and business names are required" }), true;
        const slug = slugValue(body.slug || legalName);
        const password = await passwordHash(body.password);
        const client = await pool.connect();
        let open = false;
        try {
          await client.query("BEGIN"); open = true;
          await client.query("SELECT pg_advisory_xact_lock(hashtext('recondition-house-initial-setup'))");
          const existing = await client.query("SELECT id FROM tenants LIMIT 1");
          if (existing.rows.length) {
            await client.query("ROLLBACK"); open = false;
            json(res, 409, { error: "Initial setup has already been completed", code: "ALREADY_BOOTSTRAPPED" });
            return true;
          }
          const tenant = (await client.query("INSERT INTO tenants (legal_name, slug) VALUES ($1,$2) RETURNING id", [legalName, slug])).rows[0];
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.id]);
          const branch = (await client.query("INSERT INTO branches (tenant_id, code, name) VALUES ($1,'MAIN','Main Branch') RETURNING id", [tenant.id])).rows[0];
          const user = (await client.query("INSERT INTO users (email,password_hash,display_name) VALUES ($1,$2,$3) RETURNING id", [email,password,displayName])).rows[0];
          await client.query("INSERT INTO memberships (tenant_id,user_id,branch_id,role) VALUES ($1,$2,NULL,'OWNER')", [tenant.id,user.id]);
          await client.query("COMMIT"); open = false;
          await issueSession(user.id, tenant.id, branch.id, res);
          json(res, 201, { user: { id: user.id, email, displayName, tenantId: tenant.id, tenantName: legalName, branchId: branch.id, branchName: "Main Branch", role: "OWNER" } });
          return true;
        } catch (error) {
          if (open) { try { await client.query("ROLLBACK"); } catch {} }
          throw error;
        } finally { client.release(); }
      }

      if (req.method === "POST" && path === "/api/auth/login") {
        const body = await readBody(req);
        const email = emailValue(body.email);
        const ip = String(req.socket?.remoteAddress || "unknown");
        const key = ip + ":" + email;
        const attempts = loginAttempts.get(key) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
        if (attempts.resetAt < Date.now()) { attempts.count = 0; attempts.resetAt = Date.now() + 15 * 60 * 1000; }
        if (attempts.count >= 10) return json(res, 429, { error: "Too many login attempts. Try again later.", code: "RATE_LIMITED" }), true;
        const userResult = await pool.query(
          "SELECT id AS user_id, email, display_name, password_hash FROM users WHERE lower(email)=lower($1) AND disabled_at IS NULL LIMIT 1",
          [email]
        );
        const user = userResult.rows[0];
        if (!user || !(await verifyPassword(body.password, user.password_hash))) {
          attempts.count++; loginAttempts.set(key, attempts);
          return json(res, 401, { error: "Email or password is incorrect", code: "INVALID_CREDENTIALS" }), true;
        }
        const membershipResult = await pool.query("SELECT * FROM auth_memberships_for_user($1) ORDER BY legal_name, branch_name LIMIT 1", [user.user_id]);
        const membership = membershipResult.rows[0];
        if (!membership) return json(res, 403, { error: "This account has no active branch membership", code: "NO_ACTIVE_MEMBERSHIP" }), true;
        loginAttempts.delete(key);
        await issueSession(user.user_id, membership.tenant_id, membership.branch_id, res);
        json(res, 200, { user: { id: user.user_id, email: user.email, displayName: user.display_name,
          tenantId: membership.tenant_id, tenantName: membership.legal_name, branchId: membership.branch_id,
          branchName: membership.branch_name, role: membership.role } });
        return true;
      }

      const session = await sessionFor(req);
      if (req.method === "GET" && path === "/api/auth/me") {
        if (!session) return json(res, 401, { error: "Authentication required", code: "UNAUTHENTICATED" }), true;
        json(res, 200, { user: { id: session.userId, email: session.email, displayName: session.displayName, tenantId: session.tenantId, tenantName: session.tenantName, branchId: session.branchId, branchName: session.branchName, role: session.role } });
        return true;
      }
      if (req.method === "GET" && path === "/api/auth/contexts") {
        if (!session) return json(res, 401, { error: "Authentication required", code: "UNAUTHENTICATED" }), true;
        const result = await pool.query(
          "SELECT tenant_id, branch_id, role, legal_name, branch_name FROM auth_memberships_for_user($1) ORDER BY legal_name, branch_name",
          [session.userId]
        );
        json(res, 200, { contexts: result.rows });
        return true;
      }
      if (req.method === "POST" && path === "/api/auth/context") {
        if (!session) return json(res, 401, { error: "Authentication required", code: "UNAUTHENTICATED" }), true;
        const body = await readBody(req);
        if (typeof body.tenantId !== "string" || typeof body.branchId !== "string") {
          return json(res, 422, { error: "tenantId and branchId are required", code: "INVALID_CONTEXT" }), true;
        }
        const available = await pool.query(
          "SELECT tenant_id, branch_id, role, legal_name, branch_name FROM auth_memberships_for_user($1)",
          [session.userId]
        );
        const selected = available.rows.find(row => row.tenant_id === body.tenantId && row.branch_id === body.branchId);
        if (!selected) return json(res, 403, { error: "You do not have access to that branch", code: "BRANCH_ACCESS_DENIED" }), true;
        const updated = await pool.query(
          "UPDATE sessions SET tenant_id=$1, branch_id=$2 WHERE id=$3 AND user_id=$4 AND revoked_at IS NULL AND expires_at>now()",
          [selected.tenant_id, selected.branch_id, session.sessionId, session.userId]
        );
        if (updated.rowCount !== 1) return json(res, 401, { error: "Session expired", code: "UNAUTHENTICATED" }), true;
        json(res, 200, { user: { id: session.userId, email: session.email, displayName: session.displayName,
          tenantId: selected.tenant_id, tenantName: selected.legal_name, branchId: selected.branch_id,
          branchName: selected.branch_name, role: selected.role } });
        return true;
      }

      if (req.method === "POST" && path === "/api/auth/logout") {
        if (session) await pool.query("UPDATE sessions SET revoked_at=now() WHERE id=$1", [session.sessionId]);
        res.setHeader("set-cookie", clearCookie(secureCookies));
        json(res, 200, { ok: true });
        return true;
      }
      if (!session) return json(res, 401, { error: "Authentication required", code: "UNAUTHENTICATED" }), true;

      const context = { tenantId: session.tenantId, userId: session.userId, branchId: session.branchId };
      if (req.method === "GET" && path === "/api/assets") {
        const data = await repository.listAssets(context);
        json(res, 200, { assets: data });
        return true;
      }
      if (req.method === "POST" && path === "/api/assets") {
        if (!["OWNER","ADMIN","MANAGER"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const body = await readBody(req);
        const asset = await repository.acquireAsset(context, body);
        json(res, 201, { asset });
        return true;
      }
      if (req.method === "POST" && path === "/api/branches") {
        if (!["OWNER","ADMIN"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const branch = await repository.createBranch(context, await readBody(req));
        json(res, 201, { branch });
        return true;
      }
      if (req.method === "GET" && path === "/api/helmets") {
        json(res, 200, { helmets: await repository.listHelmetStock(context) });
        return true;
      }
      if (req.method === "POST" && path === "/api/helmets") {
        if (!["OWNER","ADMIN","MANAGER"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 201, { helmet: await repository.receiveHelmetStock(context, await readBody(req)) });
        return true;
      }
      const helmetSaleMatch = path.match(/^\/api\/helmets\/([A-Za-z0-9._-]{1,80})\/sell$/);
      if (req.method === "POST" && helmetSaleMatch) {
        if (!["OWNER","ADMIN","MANAGER","SALES"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const body = await readBody(req);
        json(res, 200, { sale: await repository.sellHelmetStock(context, { ...body, sku: decodeURIComponent(helmetSaleMatch[1]) }) });
        return true;
      }
      const repairMatch = path.match(/^\/api\/assets\/([0-9a-f-]{36})\/repairs$/i);
      if (req.method === "POST" && repairMatch) {
        if (!["OWNER","ADMIN","MANAGER","MECHANIC"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const body = await readBody(req);
        json(res, 201, { repair: await repository.addRepairExpense(context, { ...body, assetId: repairMatch[1] }) });
        return true;
      }
      if (req.method === "GET" && path === "/api/staff") {
        if (!["OWNER","ADMIN","MANAGER","HR","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 200, { staff: await repository.listStaff(context) });
        return true;
      }
      if (req.method === "POST" && path === "/api/staff") {
        if (!["OWNER","ADMIN","MANAGER","HR"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 201, { staff: await repository.addStaff(context, await readBody(req)) });
        return true;
      }
      if (req.method === "GET" && path === "/api/attendance") {
        if (!["OWNER","ADMIN","MANAGER","HR"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 200, { attendance: await repository.listAttendance(context) });
        return true;
      }
      if (req.method === "POST" && path === "/api/attendance") {
        if (!["OWNER","ADMIN","MANAGER","HR"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 201, { attendance: await repository.recordAttendance(context, await readBody(req)) });
        return true;
      }
      if (req.method === "GET" && path === "/api/payroll") {
        if (!["OWNER","ADMIN","MANAGER","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 200, { payroll: await repository.listPayroll(context) });
        return true;
      }
      if (req.method === "POST" && path === "/api/payroll") {
        if (!["OWNER","ADMIN","MANAGER","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 201, { payroll: await repository.createPayrollDraft(context, await readBody(req)) });
        return true;
      }
      if (req.method === "GET" && path === "/api/customers") {
        if (![ "OWNER","ADMIN","MANAGER","SALES","ACCOUNTANT" ].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 200, { customers: await repository.listCustomers(context) });
        return true;
      }
      if (req.method === "POST" && path === "/api/customers") {
        if (![ "OWNER","ADMIN","MANAGER","SALES","ACCOUNTANT" ].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 201, { customer: await repository.createCustomer(context, await readBody(req)) });
        return true;
      }
      if (req.method === "GET" && path === "/api/finance/customers") {
        if (![ "OWNER","ADMIN","MANAGER","SALES","ACCOUNTANT" ].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 200, { customers: await repository.listCustomerBalances(context) });
        return true;
      }
      if (req.method === "GET" && path === "/api/finance/sales") {
        if (!["OWNER","ADMIN","MANAGER","SALES","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 200, { sales: await repository.listFinanceSales(context) });
        return true;
      }
      const printMatch = path.match(/^\/api\/finance\/sales\/([0-9a-f-]{36})\/(invoice|receipt)$/i);
      if (req.method === "GET" && printMatch) {
        if (!["OWNER","ADMIN","MANAGER","SALES","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const saleId = printMatch[1];
        const document = await withTenantTransaction(pool, context, async ({ client, tenantId, membership }) => {
          if (membership.branch_id && membership.branch_id !== context.branchId) return null;
          const found = await client.query(
            `SELECT s.id, s.sale_number, s.currency, s.subtotal_minor, s.discount_minor, s.total_minor,
                    s.paid_minor, s.buyer_name, s.status, s.created_at,
                    b.name AS branch_name, b.code AS branch_code, t.legal_name AS business_name,
                    c.full_name AS customer_name, c.phone AS customer_phone,
                    c.email AS customer_email, c.address AS customer_address
               FROM sales s
               JOIN branches b ON b.tenant_id=s.tenant_id AND b.id=s.branch_id
               JOIN tenants t ON t.id=s.tenant_id
               LEFT JOIN customers c ON c.tenant_id=s.tenant_id AND c.id=s.customer_id
              WHERE s.tenant_id=$1 AND s.branch_id=$2 AND s.id=$3 LIMIT 1`,
            [tenantId, context.branchId, saleId]);
          if (!found.rows[0]) return null;
          const [lines, payments, refunds] = await Promise.all([
            client.query(
              `SELECT description, quantity, unit_price_minor, line_total_minor
                 FROM sale_lines WHERE tenant_id=$1 AND sale_id=$2 ORDER BY id`,
              [tenantId, saleId]),
            client.query(
              `SELECT id, amount_minor, currency, payment_method, reference, created_at
                 FROM sale_payments WHERE tenant_id=$1 AND branch_id=$2 AND sale_id=$3
                ORDER BY created_at, id`,
              [tenantId, context.branchId, saleId]),
            client.query(
              `SELECT id, amount_minor, currency, payment_method, reason, reference, created_at
                 FROM sale_refunds WHERE tenant_id=$1 AND branch_id=$2 AND sale_id=$3
                ORDER BY created_at, id`,
              [tenantId, context.branchId, saleId])
          ]);
          return { sale: found.rows[0], lines: lines.rows, payments: payments.rows, refunds: refunds.rows };
        });
        if (!document) return json(res, 404, { error: "Sale not found in the selected branch", code: "SALE_NOT_FOUND" }), true;
        json(res, 200, { documentType: printMatch[2], ...document });
        return true;
      }
      const paymentMatch = path.match(/^\/api\/finance\/sales\/([0-9a-f-]{36})\/payments$/i);
      if (req.method === "POST" && paymentMatch) {
        if (!["OWNER","ADMIN","MANAGER","SALES","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const body = await readBody(req);
        const payment = await repository.recordSalePayment(context, { ...body, saleId: paymentMatch[1] });
        json(res, 201, { payment });
        return true;
      }
      const refundMatch = path.match(/^\/api\/finance\/sales\/([0-9a-f-]{36})\/refunds$/i);
      if (req.method === "POST" && refundMatch) {
        if (!["OWNER","ADMIN","MANAGER","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const body = await readBody(req);
        const refund = await repository.recordSaleRefund(context, { ...body, saleId: refundMatch[1] });
        json(res, 201, { refund });
        return true;
      }
      if (req.method === "GET" && path === "/api/finance/cashbook") {
        if (!["OWNER","ADMIN","MANAGER","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        json(res, 200, { entries: await repository.listCashbook(context) });
        return true;
      }
      if (req.method === "POST" && path === "/api/finance/expenses") {
        if (!["OWNER","ADMIN","MANAGER","ACCOUNTANT"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const expense = await repository.recordCashbookExpense(context, await readBody(req));
        json(res, 201, { expense });
        return true;
      }
      const sellMatch = path.match(/^\/api\/assets\/([0-9a-f-]{36})\/sell$/i);
      if (req.method === "POST" && sellMatch) {
        if (!["OWNER","ADMIN","MANAGER","SALES"].includes(session.role)) return json(res, 403, { error: "Insufficient role", code: "FORBIDDEN" }), true;
        const body = await readBody(req);
        const sale = await repository.sellAsset(context, { ...body, assetId: sellMatch[1] });
        json(res, 200, { sale });
        return true;
      }
      return json(res, 404, { error: "API route not found", code: "NOT_FOUND" }), true;
    } catch (error) {
      let status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      let code = error.code || "INTERNAL_ERROR";
      let message = status >= 500 ? "Internal server error" : error.message;
      if (error.code === "23505") { status = 409; code = "DUPLICATE_RECORD"; message = "A record with this unique identifier already exists."; }
      else if (error.code === "23503" || error.code === "23514") { status = 422; code = "DATA_CONSTRAINT"; message = "The submitted data does not satisfy a business rule."; }
      if (status >= 500) console.error("Recondition House API error:", error);
      json(res, status, { error: message, code });
      return true;
    }
  };
}
