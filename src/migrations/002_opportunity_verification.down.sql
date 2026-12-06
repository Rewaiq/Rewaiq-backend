-- Opportunities Hub, migration 002 (DOWN / ROLLBACK)
-- WARNING: permanently deletes the verification history table. Export it first if you need the audit trail.
-- The verified flag, verified_by, verified_at and verification_notes columns on opportunities are NOT removed.
ALTER TABLE opportunities DROP CONSTRAINT IF EXISTS opp_published_verified_chk;
DROP TRIGGER IF EXISTS trg_opp_vlog_immutable ON opportunity_verification_log;
DROP TABLE IF EXISTS opportunity_verification_log;
DROP FUNCTION IF EXISTS opportunity_verification_log_immutable();
