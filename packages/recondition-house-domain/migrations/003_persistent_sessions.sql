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
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO recondition_app;

-- The runtime role needs tenant-scoped membership reads plus controlled writes
-- for the one-time bootstrap endpoint. Bootstrap is guarded by a server secret.
GRANT SELECT, INSERT ON tenants, branches, users, memberships TO recondition_app;
GRANT SELECT ON users, memberships, tenants, branches TO recondition_app;

COMMIT;
