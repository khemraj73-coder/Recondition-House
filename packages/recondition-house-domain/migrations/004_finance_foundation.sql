-- Finance foundation: customer ledger, payment allocations, invoice counters and cashbook.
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

CREATE TABLE sale_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method text NOT NULL CHECK (method IN ('CASH','BANK','CARD','WALLET','OTHER')),
  reference text,
  idempotency_key text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, sale_id) REFERENCES sales(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE cashbook_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  entry_type text NOT NULL CHECK (entry_type IN ('INCOME','EXPENSE')),
  category text NOT NULL CHECK (length(trim(category)) BETWEEN 1 AND 80),
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 240),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  payment_method text NOT NULL CHECK (payment_method IN ('CASH','BANK','CARD','WALLET','OTHER')),
  sale_payment_id uuid,
  reference text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (sale_payment_id) REFERENCES sale_payments(id) ON DELETE SET NULL
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customers','branch_invoice_counters','sale_payments','cashbook_entries']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

CREATE INDEX customers_branch_name_idx ON customers(tenant_id, branch_id, full_name);
CREATE INDEX sale_payments_sale_idx ON sale_payments(tenant_id, sale_id, received_at);
CREATE INDEX cashbook_branch_created_idx ON cashbook_entries(tenant_id, branch_id, created_at DESC);
CREATE INDEX sales_customer_idx ON sales(tenant_id, customer_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'recondition_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON customers, branch_invoice_counters, sale_payments, cashbook_entries TO recondition_app;
    GRANT SELECT, INSERT, UPDATE ON sales TO recondition_app;
  END IF;
END $$;

COMMIT;
