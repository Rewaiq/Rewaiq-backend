# Recommended Staging Setup and Deployment Requirements

Status: no staging environment was found in the repositories. This document is a recommendation only. Nothing here has been executed against production.

## 1. Why staging is needed
The security patch and the Opportunities migrations both touch live behaviour. Automated tests use a reconstructed schema, so they cannot prove compatibility with the real production schema. A staging copy closes that gap.

## 2. Staging environment
1. A separate Postgres instance (same major version as production) with its own credentials. Never reuse the production DATABASE_URL.
2. Load a sanitised copy of production: `pg_dump` from a read replica or backup, then mask emails, phone numbers, password hashes, bank details, Paystack references and tokens before loading.
3. A separate backend service (own JWT_SECRET, own Cloudinary folder, Paystack TEST keys only, webhook URL pointing at staging, no real SMTP).
4. A separate frontend deployment pointing NEXT_PUBLIC API URL at the staging backend.
5. Restrict access (basic auth or IP allowlist) so staging is not indexed or abused.
6. Seed at least one admin, one ordinary user and one artist account for the checklist below.

## 3. Mandatory step before the Opportunities migration: verify users.id
Run the read only script `src/migrations/verify_users_schema.sql` (on the feature/opportunities-hub branch) against staging first, then against production only with the owner's approval. It reports the type of `users.id`. Migration 001 aborts by design if the type is not integer, so a mismatch cannot cause a partial change. If the type differs, stop and adapt the migration before proceeding.

## 4. Deployment order (each step needs the owner's approval)
Security patch (branch security/admin-route-protection)
1. Deploy to staging. Run `node --test test/admin-security.test.js` against a disposable local DB, then run the manual checklist in section 5 on staging.
2. Review the read only investigation results (docs/security/README.md) if authorised, so any past abuse is understood before the fix hides it.
3. Production: backend only, no database change. Roll back by redeploying the previous commit.

Opportunities Hub (branch feature/opportunities-hub)
1. Take a production backup. Confirm the backup restores.
2. Run the users.id verification (section 3).
3. `node src/migrations/run.js status`, then `up` on staging, then run the Opportunities tests and checklist.
4. Production: apply migrations (`--confirm-remote`), deploy backend, then frontend. Rollback: `down 002`, `down 001`, redeploy previous builds.
5. Publish only real, administrator verified listings. No seed data is loaded.

## 4a. Keep the two branches separate
Merge and deploy the security branch independently of the Opportunities branch. They share no files.

## 5. Staging regression checklist
Authentication: register, login, Google login, password reset.
Admin permissions: an ordinary user gets 403 on /api/admin/*, /api/campaigns/all, approve and reject routes, and /api/tracks?admin=true. An admin can use every admin screen.
Wallet: balance, history and a below minimum cashout request are unchanged. Use Paystack TEST mode only.
Brand Promotion: public campaign submit works, admin approve creates the task.
Tasks: submit proof, admin approves, coins credited once.
Navigation: five items, Stream page still reachable by URL.
Opportunities: browse, filter, save, report, admin create, verify, publish, unpublish.

## 6. Production hygiene items found during the audit
Use TLS certificate verification for the database connection where the provider allows it, restrict CORS to the Rewaiq origins, rate limit /api/campaigns/submit, stop returning raw error messages to clients, and mount or remove the unused fraud review routes.
