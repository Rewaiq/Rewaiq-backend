/* Rewaiq Resend sync migration. ADDITIVE ONLY: no table or column is dropped, renamed or rewritten.
   Safe to run more than once. Run it BEFORE deploying the code that uses it.
   Existing users get marketing_opt_in = FALSE, meaning no marketing consent. */
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS marketing_opt_in_updated_at TIMESTAMPTZ;

/* Audit log of every consent change. source is signup, profile or resend_webhook. */
CREATE TABLE IF NOT EXISTS marketing_consent_events (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event VARCHAR(10) NOT NULL CHECK (event IN ('opt_in', 'opt_out')),
  source VARCHAR(30) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_consent_events_user ON marketing_consent_events (user_id, created_at);

/* Retry queue for Resend work. dedupe_key is unique so the same job can never be queued twice. */
CREATE TABLE IF NOT EXISTS integration_outbox (
  id BIGSERIAL PRIMARY KEY,
  kind VARCHAR(30) NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  dedupe_key VARCHAR(120) NOT NULL UNIQUE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  last_error TEXT,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON integration_outbox (status, next_attempt_at);

/* Supabase exposes public tables through its REST API to the anon and authenticated roles.
   These two tables hold user ids and consent history, so take those roles' access away.
   The backend does not use those roles. Skipped automatically where the roles do not exist. */
DO $$
DECLARE r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE marketing_consent_events, integration_outbox FROM %I', r);
      EXECUTE format('REVOKE ALL ON SEQUENCE marketing_consent_events_id_seq, integration_outbox_id_seq FROM %I', r);
    END IF;
  END LOOP;
END $$;

COMMIT;
