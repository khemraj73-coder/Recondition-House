# Deployment guide

This guide is for a controlled test deployment. Do not expose the service publicly until the remaining release gates and a security review are complete.

## 1. Provision PostgreSQL roles

Create a dedicated runtime role before applying migrations. It must not own application tables and must not have SUPERUSER or BYPASSRLS.

Example (choose a unique strong password and keep it in your secret manager):

\`\`\`sql
CREATE ROLE recondition_app LOGIN
  PASSWORD 'REPLACE_WITH_A_LONG_RANDOM_SECRET'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
\`\`\`

Run migrations 001 through 005 as a trusted migration owner. Migration 003 grants the runtime role its required privileges when the role already exists. The migration owner must be able to create the narrowly scoped auth_memberships_for_user(uuid) security-definer function and must be able to read the RLS-protected membership tables. Keep ownership of this function with a trusted database owner that can bypass RLS; never transfer it to the runtime role.

\`\`\`bash
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/recondition-house-domain/migrations/001_initial_schema.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/recondition-house-domain/migrations/002_sales_idempotency_fingerprint.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/recondition-house-domain/migrations/003_persistent_sessions.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/recondition-house-domain/migrations/004_finance_payments_cashbook.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/recondition-house-domain/migrations/005_customer_ledger_invoice_numbers.sql
\`\`\`

The runtime role must remain a non-owner with no RLS bypass. Never use the migration-owner credentials in the application process.

## 2. Configure the application

Required environment variables:

- DATABASE_URL: connection string for recondition_app, not the migration owner.
- RH_BOOTSTRAP_KEY: high-entropy, one-time setup secret. Keep it out of source control and rotate/remove it from the deployment environment after initial setup.
- NODE_ENV=production: enables Secure session cookies.
- PORT: HTTP listener port (default 4180).
- HOST: bind address (default 127.0.0.1).
- PG_POOL_MAX: optional pool size (default 10).
- PGSSL=require: optional TLS mode for providers that support standard CA validation.

Install dependencies and start:

\`\`\`bash
npm install --omit=dev
npm start
\`\`\`

Place the app behind an HTTPS reverse proxy. Configure trusted proxy headers and database TLS according to the hosting provider. The app itself does not terminate TLS.

## 3. First-run owner setup

Visit the application root. The setup screen appears only while no tenant exists. Create the business owner using the setup key. The setup transaction creates the tenant, main branch, owner user and membership. The setup route is serialized with a PostgreSQL advisory lock so concurrent first-run requests cannot create multiple initial tenants.

After setup, the application uses an HttpOnly, SameSite=Strict session cookie. Passwords are hashed using Node.js scrypt; raw session tokens are not stored in the database.

## 4. Current API surface

- GET /api/health
- GET /api/setup/status
- POST /api/setup/bootstrap (one-time)
- POST /api/auth/login
- GET /api/auth/me
- GET /api/auth/contexts
- POST /api/auth/context
- POST /api/auth/logout
- POST /api/branches (tenant-wide owner/admin only)
- GET|POST /api/assets
- POST /api/assets/:id/sell
- POST /api/assets/:id/repairs
- GET|POST /api/helmets
- POST /api/helmets/:sku/sell
- GET|POST /api/staff
- GET|POST /api/attendance
- GET|POST /api/payroll
- GET|POST /api/customers
- GET /api/finance/customers
- GET /api/finance/sales
- POST /api/finance/sales/:saleId/payments
- GET /api/finance/cashbook
- POST /api/finance/expenses

Tenant, user and branch identifiers are derived from the authenticated server-side session. Do not add endpoints that accept those identifiers from request bodies.

## 5. Validation

\`\`\`bash
npm test
npm run test:integration
\`\`\`

The integration suite requires the CI-style PostgreSQL test database, migrations 001–005, and a non-owner recondition_app role with the grants from packages/recondition-house-domain/test/postgres-rls.integration.sql.

## 6. Not yet production-ready

Before using real customer or employee data, complete: managed secrets and key rotation, password reset and MFA/passkeys, operational rate limiting, multi-tenant selection, role/permission review, backups and restore drills, monitoring and alerting, audit-log retention, full browser E2E and accessibility tests, dependency/security scanning, privacy/legal review, and a real-shop pilot. Payroll currently creates drafts only; it does not approve or pay wages or calculate statutory deductions.
