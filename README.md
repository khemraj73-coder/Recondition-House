# Recondition House

**A commercial business-management platform for second-hand motorcycle and scooter dealers, recondition businesses and helmet retailers.**

Built by **Khemraj Bhattarai** · **Khemraj73-coder** · [Khemraj73@gmail.com](mailto:Khemraj73@gmail.com)

> One Platform. Complete Business Control.

## Product modules
- Motorcycle and scooter acquisition, asset register, unique chassis/engine/registration checks.
- Repair-cost ledger and per-vehicle margin calculation.
- Helmet SKU inventory, stock receipts and counter sales.
- Staff directory, attendance and monthly payroll drafts.
- Nepali (नेपाली) and English interface with a language switch; the selected language is saved in the browser. Common workflow alerts are localized and NPR amounts use Nepali numerals in Nepali mode.
- Planned: workshop job cards, vehicle inspection/document workflows, invoices, customer dues, cashbook, branch controls, reports and localized BS/AD support.

## Current status — development prototype
The current domain service is **in-memory only** and the browser preview stores demo data in the browser's local storage. There is no production database, authentication, tenant isolation, encrypted backup or production-grade access control. Do not enter real customer, vehicle-document, financial or employee data.

This repository is the single commercial **Recondition House** project. The separate `shuvam-recondition-house` repository remains the owner's private own-business application. RetailFlow ERP and Pasal Khata are separate products.

## Requirements and run
Node.js 22 or newer.

```bash
npm install
npm test
npm run dev
```

Open http://127.0.0.1:4180 for the local browser preview.

## Release gates
1. PostgreSQL schema, migrations and transactional repositories.
2. Secure authentication, tenant/branch isolation, server-side roles and audit log.
3. Vehicle inspection, document privacy and workshop job cards.
4. Helmet variants, barcode, stock adjustment and returns.
5. Invoices, split payments, dues, refunds, cashbook and accounting reports.
6. Payroll approval/payment workflow and leave management.
7. BS/AD dates, localization and jurisdiction-specific tax review.
8. Complete Nepali/English translation review, BS/AD dates and locale-aware number/date formatting.
9. Encrypted backup/restore, offline sync and conflict handling.
10. Automated integration/E2E tests, security/accessibility review and signed installers.
11. Real-shop pilot and documented acceptance.

No claim is made that the prototype verifies vehicle ownership, roadworthiness, tax compliance or regulatory certification. These require local professional review before launch.
