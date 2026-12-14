-- Auditable, idempotent customer refunds with cashbook expense linkage.
BEGIN;

ALTER TABLE cashbook_entries
  DROP CONSTRAINT IF EXISTS cashbook_entries_source_type_check;
ALTER TABLE cashbook_entries
  ADD CONSTRAINT cashbook_entries_source_type_check
  CHECK (source_type IN ('SALE_PAYMENT','MANUAL_EXPENSE','SALE_REFUND'));

CREATE TABLE sale_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  request_fingerprint text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  payment_method text NOT NULL CHECK (payment_method IN ('CASH','BANK_TRANSFER','CARD','WALLET')),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 240),
  reference text,
  issued_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id,id),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES sales(tenant_id,id)
);

ALTER TABLE sale_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE sale_refunds FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sale_refunds
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE INDEX sale_refunds_tenant_sale_idx
  ON sale_refunds(tenant_id,sale_id,created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='recondition_app') THEN
    GRANT SELECT,INSERT ON sale_refunds TO recondition_app;
    GRANT SELECT,INSERT ON cashbook_entries TO recondition_app;
  END IF;
END $$;

COMMIT;
