-- Run after 001_initial_schema.sql as the database owner.
\set ON_ERROR_STOP on

CREATE ROLE recondition_app LOGIN PASSWORD 'ci-only-password' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

INSERT INTO tenants (id, legal_name, slug) VALUES
 ('00000000-0000-4000-8000-000000000001','Tenant One','tenant-one'),
 ('00000000-0000-4000-8000-000000000002','Tenant Two','tenant-two')
ON CONFLICT (id) DO NOTHING;

INSERT INTO branches (id, tenant_id, code, name) VALUES
 ('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','MAIN','Main One'),
 ('10000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002','MAIN','Main Two')
ON CONFLICT (id) DO NOTHING;

INSERT INTO assets (id, tenant_id, branch_id, asset_type, title, purchase_cost_minor, currency)
VALUES
 ('20000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','MOTORCYCLE','Tenant One Bike',100000,'NPR'),
 ('20000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000002','SCOOTER','Tenant Two Scooter',90000,'NPR')
ON CONFLICT (id) DO NOTHING;

GRANT USAGE ON SCHEMA public TO recondition_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON branches, assets, helmet_skus, staff, attendance,
 payroll_drafts, sales, sale_lines, inventory_movements, audit_log, sessions TO recondition_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, branch_invoice_counters,
 sale_payments, cashbook_entries TO recondition_app;
GRANT SELECT, INSERT ON tenants, branches, users, memberships TO recondition_app;
GRANT EXECUTE ON FUNCTION auth_memberships_for_user(uuid) TO recondition_app;

SET ROLE recondition_app;
SELECT set_config('app.tenant_id','00000000-0000-4000-8000-000000000001',false);

DO $$
DECLARE visible_count integer;
BEGIN
  SELECT count(*) INTO visible_count FROM assets;
  IF visible_count <> 1 THEN
    RAISE EXCEPTION 'RLS read isolation failed: expected 1 asset, got %', visible_count;
  END IF;

  BEGIN
    INSERT INTO assets (tenant_id, branch_id, asset_type, title, purchase_cost_minor, currency)
    VALUES ('00000000-0000-4000-8000-000000000002',
            '10000000-0000-4000-8000-000000000002',
            'MOTORCYCLE','Cross-tenant write attempt',1,'NPR');
    RAISE EXCEPTION 'RLS write isolation failed: cross-tenant insert was accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- Expected PostgreSQL row-level security rejection.
  END;
END $$;

RESET ROLE;
