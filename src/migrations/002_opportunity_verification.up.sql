-- Opportunities Hub, migration 002 (UP): verification before publication + permanent verification history.
-- Additive. Touches only opportunities tables. Does not touch users, wallet, transactions or any other table.

-- 1. Append only history of every verification decision.
CREATE TABLE IF NOT EXISTS opportunity_verification_log (
  id                        SERIAL PRIMARY KEY,
  opportunity_id            INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  action                    VARCHAR(20) NOT NULL,
  actor_id                  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes                     TEXT,
  organisation_snapshot     VARCHAR(200),
  application_url_snapshot  VARCHAR(1000),
  unpublished               BOOLEAN NOT NULL DEFAULT FALSE,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT opp_vlog_action_chk CHECK (action IN ('verified', 'unverified', 'auto_cleared', 'backfill'))
);
CREATE INDEX IF NOT EXISTS idx_opp_vlog_opp ON opportunity_verification_log (opportunity_id, created_at DESC, id DESC);

-- Rows can be added but never changed or removed through SQL UPDATE or DELETE.
CREATE OR REPLACE FUNCTION opportunity_verification_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'opportunity_verification_log is append only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_opp_vlog_immutable ON opportunity_verification_log;
CREATE TRIGGER trg_opp_vlog_immutable BEFORE UPDATE OR DELETE ON opportunity_verification_log
  FOR EACH ROW EXECUTE FUNCTION opportunity_verification_log_immutable();

-- 2. Preserve history that already exists on opportunities rows (verification done before this migration).
INSERT INTO opportunity_verification_log (opportunity_id, action, actor_id, notes, organisation_snapshot, application_url_snapshot, created_at)
SELECT o.id, 'backfill', o.verified_by, o.verification_notes, o.organisation, o.application_url, COALESCE(o.verified_at, NOW())
  FROM opportunities o
 WHERE o.is_verified = TRUE
   AND NOT EXISTS (SELECT 1 FROM opportunity_verification_log l WHERE l.opportunity_id = o.id);

-- 3. An unverified listing must not stay published. Pull any such rows back to draft before enforcing the rule.
UPDATE opportunities SET status = 'draft', updated_at = NOW() WHERE status = 'published' AND is_verified = FALSE;

-- 4. Database level enforcement of the rule, in addition to the API check.
ALTER TABLE opportunities
  ADD CONSTRAINT opp_published_verified_chk CHECK (status <> 'published' OR is_verified = TRUE);
