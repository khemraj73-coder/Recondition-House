-- Persistent opaque sessions for the production API.
-- Session tokens are never stored in plaintext; only SHA-256 token hashes are persisted.
BEGIN;

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL,
  token_hash char(64) NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)
);
CREATE INDEX sessions_user_expiry_idx ON sessions(user_id, expires_at);

-- Login may enumerate only memberships for the already identified user.
-- SECURITY DEFINER is narrowly scoped to this read-only membership lookup.
CREATE OR REPLACE FUNCTION auth_memberships_for_user(p_user_id uuid)
RETURNS TABLE (
  tenant_id uuid, branch_id uuid, role text,
  legal_name text, branch_name text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT m.tenant_id, b.id, m.role, t.legal_name, b.name
    FROM memberships m
    JOIN tenants t ON t.id = m.tenant_id
    JOIN branches b ON b.tenant_id = m.tenant_id
      AND (m.branch_id IS NULL OR m.branch_id = b.id)
   WHERE m.user_id = p_user_id AND b.is_active = true
$$;
REVOKE ALL ON FUNCTION auth_memberships_for_user(uuid) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'recondition_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO recondition_app;
    GRANT SELECT, INSERT ON tenants, branches, users, memberships TO recondition_app;
    GRANT SELECT ON users, memberships, tenants, branches TO recondition_app;
    GRANT EXECUTE ON FUNCTION auth_memberships_for_user(uuid) TO recondition_app;
  END IF;
END $$;

COMMIT;
