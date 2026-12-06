-- Opportunities Hub, migration 001 (UP)
-- Additive only. Creates: opportunities, opportunity_saves, opportunity_reports.
-- Does not alter or reference wallet, transactions, tasks, tracks or campaign tables.
-- Only foreign keys point at users(id).

-- Guard: refuse to run if users.id is not INTEGER, because the foreign keys below are INTEGER.
DO $$
DECLARE t text;
BEGIN
  SELECT data_type INTO t FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'id';
  IF t IS NULL THEN
    RAISE EXCEPTION 'users.id not found. Run src/migrations/verify_users_schema.sql and review.';
  ELSIF t <> 'integer' THEN
    RAISE EXCEPTION 'users.id is %, expected integer. Adjust migration FK types before running.', t;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS opportunities (
  id                    SERIAL PRIMARY KEY,
  title                 VARCHAR(200)  NOT NULL,
  organisation          VARCHAR(200)  NOT NULL,
  description           TEXT          NOT NULL,
  category              VARCHAR(30)   NOT NULL,
  eligibility           TEXT,
  location              VARCHAR(200),
  work_mode             VARCHAR(10),
  benefits              TEXT,
  compensation_type     VARCHAR(20)   NOT NULL DEFAULT 'non_monetary',
  compensation_details  TEXT,
  deadline              DATE,
  application_url       VARCHAR(1000) NOT NULL,
  contact_email         VARCHAR(200),
  contact_phone         VARCHAR(50),
  image_url             VARCHAR(500),
  visibility            VARCHAR(12)   NOT NULL DEFAULT 'public',
  status                VARCHAR(16)   NOT NULL DEFAULT 'draft',
  published_at          TIMESTAMPTZ,
  rejection_reason      TEXT,

  -- Trust and verification (admin only, never exposed as "genuine" unless verified)
  is_verified           BOOLEAN       NOT NULL DEFAULT FALSE,
  verified_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verified_at           TIMESTAMPTZ,
  verification_notes    TEXT,

  -- Revenue preparation (data structure only: no payments, no pricing)
  is_featured           BOOLEAN       NOT NULL DEFAULT FALSE,
  featured_until        TIMESTAMPTZ,
  is_sponsored          BOOLEAN       NOT NULL DEFAULT FALSE,
  sponsor_name          VARCHAR(200),
  listing_tier          VARCHAR(30)   NOT NULL DEFAULT 'standard',
  package_ref           VARCHAR(100),

  created_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),

  CONSTRAINT opp_category_chk CHECK (category IN (
    'scholarship','grant','internship','job','competition',
    'fellowship','training','freelance','creator','research')),
  CONSTRAINT opp_work_mode_chk CHECK (work_mode IS NULL OR work_mode IN ('remote','hybrid','on_site')),
  CONSTRAINT opp_compensation_chk CHECK (compensation_type IN ('paid','unpaid','funded','non_monetary')),
  CONSTRAINT opp_visibility_chk CHECK (visibility IN ('public','registered')),
  CONSTRAINT opp_status_chk CHECK (status IN ('draft','pending_review','published','expired','rejected','archived')),
  CONSTRAINT opp_published_at_chk CHECK (status <> 'published' OR published_at IS NOT NULL),
  CONSTRAINT opp_verified_chk CHECK (is_verified = FALSE OR verified_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_opp_status_pub    ON opportunities (status, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_opp_category      ON opportunities (category, status);
CREATE INDEX IF NOT EXISTS idx_opp_deadline      ON opportunities (deadline) WHERE deadline IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_opp_visibility    ON opportunities (visibility, status);
CREATE INDEX IF NOT EXISTS idx_opp_featured      ON opportunities (is_featured, featured_until) WHERE is_featured;
CREATE INDEX IF NOT EXISTS idx_opp_created_by    ON opportunities (created_by);
CREATE INDEX IF NOT EXISTS idx_opp_title_lower   ON opportunities (LOWER(title));
CREATE INDEX IF NOT EXISTS idx_opp_org_lower     ON opportunities (LOWER(organisation));

CREATE TABLE IF NOT EXISTS opportunity_saves (
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opportunity_id  INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, opportunity_id)
);
CREATE INDEX IF NOT EXISTS idx_opp_saves_user ON opportunity_saves (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_opp_saves_opp  ON opportunity_saves (opportunity_id);

CREATE TABLE IF NOT EXISTS opportunity_reports (
  id               SERIAL PRIMARY KEY,
  opportunity_id   INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  reporter_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason           VARCHAR(20) NOT NULL,
  details          TEXT,
  status           VARCHAR(12) NOT NULL DEFAULT 'open',
  resolution_note  TEXT,
  resolved_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  resolved_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT opp_report_reason_chk CHECK (reason IN ('suspicious','inaccurate','expired','scam','other')),
  CONSTRAINT opp_report_status_chk CHECK (status IN ('open','reviewing','resolved','dismissed'))
);
CREATE INDEX IF NOT EXISTS idx_opp_reports_status ON opportunity_reports (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_opp_reports_opp    ON opportunity_reports (opportunity_id);
-- One open report per user per listing, to limit spam
CREATE UNIQUE INDEX IF NOT EXISTS uq_opp_report_open
  ON opportunity_reports (opportunity_id, reporter_id) WHERE status = 'open' AND reporter_id IS NOT NULL;
