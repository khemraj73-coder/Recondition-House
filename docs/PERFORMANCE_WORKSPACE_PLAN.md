# Recondition House — Workspace UI, API & Database Performance Plan

**Status:** Static source audit completed; profiling and implementation pending.  
**Branch:** `perf/workspace-ui-api-audit`  
**Architecture:** Node.js 22 API, PostgreSQL repository, browser workspace, tenant-scoped transactions and RLS.

## 1. Preserve the commercial product architecture

This repository is the commercial Recondition House product, separate from the private Shuvam application. Keep the PostgreSQL-backed API, tenant/branch security and existing browser workspace direction. Do not replace the product with the historical localStorage demo or merge it into RetailFlow ERP.

## 2. Source-audit findings

- The production workspace is a static HTML/CSS/JavaScript page with inline styling and client logic; the current visual foundation is relatively light and avoids a large frontend runtime.
- The page contains a three-column dashboard summary, data tables and responsive workspace layout; large operational tables need bounded server queries and pagination rather than loading every record.
- The API uses Node.js built-in HTTP handling, bounded JSON request bodies and PostgreSQL repository/tenant transaction abstractions.
- Password hashing uses Node scrypt with a bounded memory setting. Authentication changes must preserve safe hashing, rate limiting and secure session behavior.
- Tenant context is applied inside transactions and relies on PostgreSQL row-level security. Performance work must never bypass RLS or cache tenant-owned data across tenant boundaries.
- The legacy `index.html` browser prototype is localStorage-only and explicitly not for real business records. It must not become the active data path.

## 3. Performance and UX rules

1. Fetch only the fields and records needed by the active workspace screen.
2. Paginate vehicle inventory, sales, repairs, staff, attendance and finance histories; do not render unbounded tables.
3. Add indexes only after reviewing query plans and tenant/branch filters; keep RLS predicates and composite relations intact.
4. Cache only safe reference data with explicit tenant, branch and permission scoping; do not cache personal or financial records across sessions.
5. Keep UI state updates local to the active panel and avoid rerendering every table after a small mutation.
6. Use compact, accessible tables with sticky headers only where useful; preserve keyboard navigation and mobile card/table behavior.
7. Keep graphics CSS/SVG-based and lightweight; avoid large charting/animation dependencies unless a real feature needs them.
8. Use bounded request timeouts, cancellation and loading/error states; prevent duplicate submissions while a mutation is in flight.
9. Keep request body limits, output encoding, audit events and authorization checks.
10. Keep tenant/branch identity server-derived and never weaken transaction or RLS security for speed.

## 4. Measurement plan

Record reproducible results using synthetic tenant/branch datasets:

- Cold workspace load, time to interactive and route/panel switching.
- Browser JS heap and total process memory after navigating through all modules.
- API p50/p95 latency for dashboard, inventory, acquisition, sale, repairs, staff and finance.
- PostgreSQL query plans, rows scanned, lock waits and connection pool saturation.
- Browser long tasks, table render time and DOM node count at 100, 1,000 and 10,000 records.
- Concurrent authenticated sessions with tenant and branch isolation checks.

Record browser, OS, Node, PostgreSQL version, dataset size, hardware and concurrency. Do not use real customer or employee data for benchmarks.

## 5. Proposed acceptance gates

These are goals to measure, not current measured results:

- No unbounded list response or unbounded DOM table rendering.
- No cross-tenant or cross-branch cache/data leakage.
- No regression in row-level security, authorization, audit events, transaction atomicity or idempotency.
- Dashboard and primary workflows remain responsive on ordinary laptops and mobile browsers.
- Memory does not grow without bound during repeated workspace navigation.
- No real business records are handled by the legacy browser-only prototype.

## 6. Safe implementation sequence

1. Capture browser, API and PostgreSQL baselines with synthetic data.
2. Inventory each workspace API call and identify duplicate/over-fetch patterns.
3. Add bounded pagination and explicit response projections where needed.
4. Review query plans and add justified indexes in migrations with rollback notes.
5. Reduce client-side rerenders and table DOM only where traces identify a bottleneck.
6. Run unit, API and real PostgreSQL RLS integration tests, plus browser E2E and accessibility checks.
7. Re-run tenant-isolation and security tests before any production rollout.

## 7. Non-goals

- No weakening of tenant isolation, branch access, audit or authentication.
- No migration back to localStorage for real records.
- No arbitrary frontend framework rewrite.
- No performance claims without measured evidence.
