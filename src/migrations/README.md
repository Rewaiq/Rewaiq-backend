# Migrations (Opportunities Hub)

Numbered SQL files, `NNN_name.up.sql` and `NNN_name.down.sql`, applied by `run.js` inside one transaction each.
Applied versions are recorded in a new `schema_migrations` table. Existing `config/migrate2-5.js` scripts are untouched.

## Before running anywhere real
1. Run `verify_users_schema.sql` (read only) and confirm `users.id` is `integer`.
   The migration also aborts by itself if it is not.
2. Take a database backup or snapshot.

## Commands (from the backend folder, with DATABASE_URL set)
    node src/migrations/run.js status
    node src/migrations/run.js up
    node src/migrations/run.js down 001_opportunities

A non local database requires `--confirm-remote` on `up` and `down`. Never run against production without approval.

## What 001 creates
`opportunities`, `opportunity_saves`, `opportunity_reports` (plus `schema_migrations`).
Foreign keys point only to `users(id)`. Nothing touches wallet, transactions, tasks, tracks, campaigns or streams.

## What 002 adds
`opportunity_verification_log` (append only), backfill of existing verification history, a CHECK constraint that a published listing must be verified, and it first pulls any published but unverified rows back to draft.
Rollback: `node src/migrations/run.js down 002_opportunity_verification` removes the log and constraint. Export the log first if you need the audit trail.

## Rollback (001)
`node src/migrations/run.js down 001_opportunities` drops the three tables. This permanently deletes all
opportunities, saves and reports. `schema_migrations` and all existing data are left alone.
If the runner is unavailable, run `001_opportunities.down.sql` manually, then
`DELETE FROM schema_migrations WHERE version = '001_opportunities';`.
