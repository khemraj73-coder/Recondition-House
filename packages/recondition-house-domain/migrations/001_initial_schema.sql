-- Recondition House PostgreSQL baseline schema.
-- The API must set app.tenant_id from an authenticated membership on every transaction.
-- Never accept tenant_id directly from an untrusted request body.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name text NOT NULL CHECK (length(trim(legal_name)) BETWEEN 1 AND 180),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  default_currency char(3) NOT NULL DEFAULT 'NPR' CHECK (default_currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  is_platform_admin boolean NOT NULL DEFAULT false,
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch_id uuid,
  role text NOT NULL CHECK (role IN ('OWNER','ADMIN','MANAGER','SALES','MECHANIC','ACCOUNTANT','HR','VIEWER')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, branch_id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)
);

CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  asset_type text NOT NULL CHECK (asset_type IN ('MOTORCYCLE','SCOOTER','HELMET')),
  title text NOT NULL,
  make text,
  model text,
  model_year integer CHECK (model_year BETWEEN 1900 AND 2200),
  color text,
  condition text NOT NULL DEFAULT 'USED',
  chassis_number text,
  engine_number text,
  registration_number text,
  serial_number text,
  purchase_cost_minor bigint NOT NULL CHECK (purchase_cost_minor >= 0),
  repair_cost_minor bigint NOT NULL DEFAULT 0 CHECK (repair_cost_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'IN_STOCK' CHECK (status IN ('IN_STOCK','RESERVED','SOLD','WRITTEN_OFF')),
  seller_name text,
  purchase_reference text,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  sold_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)
);
CREATE UNIQUE INDEX assets_tenant_chassis_uq ON assets(tenant_id, upper(chassis_number)) WHERE chassis_number IS NOT NULL;
CREATE UNIQUE INDEX assets_tenant_engine_uq ON assets(tenant_id, upper(engine_number)) WHERE engine_number IS NOT NULL;
CREATE UNIQUE INDEX assets_tenant_registration_uq ON assets(tenant_id, upper(registration_number)) WHERE registration_number IS NOT NULL;
CREATE UNIQUE INDEX assets_tenant_serial_uq ON assets(tenant_id, upper(serial_number)) WHERE serial_number IS NOT NULL;

CREATE TABLE helmet_skus (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  brand text,
  size text,
  color text,
  quantity bigint NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, branch_id, sku),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)
);

CREATE TABLE staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  employee_code text NOT NULL,
  full_name text NOT NULL,
  phone text,
  role_title text NOT NULL,
  salary_minor bigint NOT NULL DEFAULT 0 CHECK (salary_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  joined_on date NOT NULL DEFAULT CURRENT_DATE,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE','SUSPENDED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, employee_code),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)
);

CREATE TABLE attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  attendance_date date NOT NULL,
  status text NOT NULL CHECK (status IN ('PRESENT','ABSENT','LEAVE','HALF_DAY','OFF')),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, staff_id, attendance_date),
  FOREIGN KEY (tenant_id, staff_id) REFERENCES staff(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE payroll_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  period date NOT NULL CHECK (extract(day FROM period) = 1),
  base_salary_minor bigint NOT NULL CHECK (base_salary_minor >= 0),
  bonus_minor bigint NOT NULL DEFAULT 0 CHECK (bonus_minor >= 0),
  deduction_minor bigint NOT NULL DEFAULT 0 CHECK (deduction_minor >= 0),
  net_minor bigint NOT NULL CHECK (net_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','PAID','VOID')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, staff_id, period),
  FOREIGN KEY (tenant_id, staff_id) REFERENCES staff(tenant_id, id)
);

CREATE TABLE sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  sale_number text NOT NULL,
  idempotency_key text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  status text NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('DRAFT','COMPLETED','REFUNDED','VOID')),
  buyer_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, sale_number),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id),
  CHECK (discount_minor <= subtotal_minor),
  CHECK (total_minor = subtotal_minor - discount_minor)
);

CREATE TABLE sale_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  asset_id uuid,
  helmet_sku_id uuid,
  description text NOT NULL,
  quantity bigint NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  line_total_minor bigint NOT NULL CHECK (line_total_minor >= 0),
  CHECK ((asset_id IS NOT NULL)::int + (helmet_sku_id IS NOT NULL)::int = 1),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES sales(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets(tenant_id, id),
  FOREIGN KEY (tenant_id, helmet_sku_id) REFERENCES helmet_skus(tenant_id, id)
);

CREATE TABLE inventory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  helmet_sku_id uuid,
  asset_id uuid,
  movement_type text NOT NULL CHECK (movement_type IN ('RECEIPT','SALE','RETURN','ADJUSTMENT','TRANSFER')),
  quantity_delta bigint NOT NULL CHECK (quantity_delta <> 0),
  reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((helmet_sku_id IS NOT NULL)::int + (asset_id IS NOT NULL)::int = 1),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id),
  FOREIGN KEY (tenant_id, helmet_sku_id) REFERENCES helmet_skus(tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets(tenant_id, id)
);

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users(id),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- RLS is defense in depth. Application DB role must not own tables or have BYPASSRLS.
-- Set app.tenant_id only inside a transaction after validating active membership.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['branches','memberships','assets','helmet_skus','staff','attendance','payroll_drafts','sales','sale_lines','inventory_movements','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

CREATE INDEX assets_tenant_branch_status_idx ON assets(tenant_id, branch_id, status);
CREATE INDEX helmet_skus_tenant_branch_idx ON helmet_skus(tenant_id, branch_id, is_active);
CREATE INDEX attendance_tenant_date_idx ON attendance(tenant_id, attendance_date);
CREATE INDEX sales_tenant_created_idx ON sales(tenant_id, created_at DESC);
CREATE INDEX audit_tenant_created_idx ON audit_log(tenant_id, created_at DESC);

COMMIT;
