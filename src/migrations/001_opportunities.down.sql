-- Opportunities Hub, migration 001 (DOWN / ROLLBACK)
-- WARNING: permanently deletes all opportunities, saves and reports.
-- Does not touch users, wallet, transactions, tasks, tracks, campaigns or Stream to Earn data.
DROP TABLE IF EXISTS opportunity_reports;
DROP TABLE IF EXISTS opportunity_saves;
DROP TABLE IF EXISTS opportunities;
