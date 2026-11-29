CREATE TABLE ethiosms.email_verifications (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES ethiosms.tenants(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES ethiosms.applications(id) ON DELETE CASCADE,
  email text NOT NULL,
  purpose text NOT NULL,
  code_digest text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  superseded_at timestamptz,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  delivery_status text NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending','sent','failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX email_verification_idempotency
  ON ethiosms.email_verifications(tenant_id, application_id, request_key);
CREATE INDEX email_verification_recent
  ON ethiosms.email_verifications(tenant_id, application_id, email, created_at DESC);
