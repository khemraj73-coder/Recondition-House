-- Customer ledger and readable sequential invoice numbers.
-- Payment and cashbook storage are supplied by migration 004_finance_payments_cashbook.sql.
BEGIN;

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  full_name text NOT NULL CHECK (length(trim(full_name)) BETWEEN 1 AND 160),
  phone text,
  email text,
  address text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE sales ADD COLUMN customer_id uuid;
ALTER TABLE sales ADD CONSTRAINT sales_customer_fk
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id);

CREATE TABLE branch_invoice_counters (
  tenant_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  last_number bigint NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  PRIMARY KEY (tenant_id, branch_id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customers','branch_invoice_counters']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

CREATE INDEX customers_branch_name_idx ON customers(tenant_id, branch_id, full_name);
CREATE INDEX sales_customer_idx ON sales(tenant_id, customer_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'recondition_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON customers, branch_invoice_counters TO recondition_app;
    GRANT SELECT, INSERT, UPDATE ON sales TO recondition_app;
  END IF;
END $$;

COMMIT;
