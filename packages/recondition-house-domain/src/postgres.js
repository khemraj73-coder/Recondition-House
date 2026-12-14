const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class TenantAccessError extends Error {
  constructor() {
    super("User is not an active member of this tenant");
    this.name = "TenantAccessError";
    this.code = "TENANT_ACCESS_DENIED";
    this.statusCode = 403;
  }
}

/**
 * Runs work in a transaction scoped to one tenant.
 *
 * tenantId must come from a validated tenant selection and userId from the
 * authenticated server-side session, never from an untrusted request body.
 * The tenant GUC is transaction-local and membership is checked before the
 * callback can access tenant data.
 */
export async function withTenantTransaction(pool, context, work) {
  const tenantId = context?.tenantId;
  const userId = context?.userId;
  if (typeof tenantId !== "string" || !UUID.test(tenantId) ||
      typeof userId !== "string" || !UUID.test(userId)) {
    const error = new TypeError("A valid tenantId and authenticated userId are required");
    error.code = "INVALID_TENANT_CONTEXT";
    throw error;
  }
  if (!pool || typeof pool.connect !== "function" || typeof work !== "function") {
    throw new TypeError("A PostgreSQL pool and transaction callback are required");
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;

    // RLS is enabled on memberships, so establish the requested tenant scope
    // before checking membership. No application data is read before this check.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await client.query(
      `SELECT m.id, m.tenant_id, m.user_id, m.branch_id, m.role
         FROM memberships AS m
         JOIN users AS u ON u.id = m.user_id
        WHERE m.tenant_id = $1
          AND m.user_id = $2
          AND u.disabled_at IS NULL
        LIMIT 1`,
      [tenantId, userId]
    );
    const membership = result.rows?.[0];
    if (!membership) throw new TenantAccessError();

    const value = await work({ client, tenantId, userId, membership });
    await client.query("COMMIT");
    transactionOpen = false;
    return value;
  } catch (error) {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
    }
    throw error;
  } finally {
    client.release();
  }
}
