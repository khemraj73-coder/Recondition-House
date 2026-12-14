# Database and tenant security baseline

The first PostgreSQL migration lives at `packages/recondition-house-domain/migrations/001_initial_schema.sql`.

## Important security contract
- Every tenant-owned row carries `tenant_id`; child relations use composite tenant-aware foreign keys.
- PostgreSQL row-level security is enabled and forced on tenant tables.
- The API must authenticate a user, verify an active membership, then set `app.tenant_id` using `SET LOCAL` / `set_config(..., true)` inside the same transaction.
- The application database role must not own tables and must not have `BYPASSRLS`. Use a separate migration owner.
- Never accept tenant identity, role, branch authorization or user ID as trusted input from the client.
- Keep passwords as modern adaptive hashes (Argon2id preferred), use secure session cookies, CSRF protection for cookie-authenticated mutations, rate limits and audited role changes.
- Vehicle identity numbers and personal data need strict access controls, retention policy and encrypted backups. Do not log secrets or full identity documents.

## Current limitation
This is a schema baseline, not a running persistence integration. There is no PostgreSQL connection pool, migration runner, API authentication, tested RLS integration, backup system or deployment. The in-memory domain service and browser preview remain prototypes. Do not store real customer or employee data until integration and security tests are complete.

## Migration test
The repository CI checks schema presence and key constraints. A real PostgreSQL CI service job and cross-tenant RLS integration tests remain release blockers.
