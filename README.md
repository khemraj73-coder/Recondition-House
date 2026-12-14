# Recondition House

**A commercial business-management platform for second-hand motorcycle and scooter dealers, recondition businesses and helmet retailers.**

Built by **Khemraj Bhattarai** · **Khemraj73-coder** · [Khemraj73@gmail.com](mailto:Khemraj73@gmail.com)

> One Platform. Complete Business Control.

## Product modules
- Motorcycle and scooter acquisition, inventory, branch-scoped sales and profit calculation.
- Vehicle repair expenses and audit trail.
- Helmet SKU receipts, stock quantities and idempotent counter sales.
- Staff directory, attendance and monthly payroll drafts.
- Branch-scoped customer register, customer-linked vehicle sales, sequential invoice numbers and outstanding customer balances.
- Partial/split sale payments and branch cashbook for income and expenses.
- English and Nepali demo interface; the production workspace is currently English-first.
- Planned: workshop job cards, vehicle inspection/document workflows, refunds/returns, cash reconciliation, accounting reports, branch controls and full BS/AD localization.

## Current status — production API MVP in development
The default application entry point now provides a PostgreSQL-backed workspace with one-time owner bootstrap, login, persistent hashed sessions, vehicle acquisition/sales, helmet stock, repair expenses, staff, attendance and payroll-draft APIs.

Tenant data access uses PostgreSQL row-level security and server-derived tenant/user/branch context. Purchases and sales are transactional, with inventory movements and audit events. Do not treat this milestone as a public production launch yet: deployment configuration, full browser E2E, backup/restore, security review, monitoring and real-shop acceptance remain release gates.

The legacy browser-only prototype remains available at /index.html; it stores demo data in localStorage and must not be used for real business records.

## Requirements and local run
- Node.js 22 or newer
- PostgreSQL 16 or newer

```bash
npm install
npm test
npm run dev
```

Open http://127.0.0.1:4180. Without DATABASE_URL, the server exposes the static preview but returns 503 for API routes. For the authenticated workspace, configure PostgreSQL, apply migrations 001–005 and set the environment variables described in docs/DEPLOYMENT.md. A non-root Node 22 Docker image is also provided; build it with `docker build -t recondition-house .`.

## Release gates
1. Production PostgreSQL provisioning and least-privilege runtime credentials.
2. Browser E2E, accessibility, responsive and Nepali language QA.
3. Full tenant/branch administration and role/permission matrix review.
4. Password reset, MFA or passkey support, session expiry/revocation controls and operational rate limiting.
5. Backup/restore, monitoring, alerting, log redaction and incident response.
6. Refunds/returns, invoice print/PDF layouts, reconciliation and full accounting reports (sequential invoice numbers, customer balances, payments and cashbook foundations are implemented).
7. Payroll approval/payment, leave and jurisdiction-specific tax review.
8. Vehicle inspection and document privacy workflows; local legal/ownership checks remain human responsibilities.
9. Workshop job cards, parts consumption, returns and stock adjustments.
10. BS/AD dates and complete localization.
11. Signed desktop/mobile distribution if required.
12. Pilot with a real shop and documented acceptance.

No claim is made that the application verifies vehicle ownership, roadworthiness, tax compliance or regulatory certification. These require local professional review before launch.
