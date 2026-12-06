# Opportunities Hub

Branch: feature/opportunities-hub (backend and frontend). Not deployed. Not merged.

## API (mounted at /api/opportunities)

Public, optional sign in (a bad or expired token is treated as anonymous, never a 401):
| Method | Path | Notes |
|---|---|---|
| GET | / | Published, unexpired listings. Query: category, q, compensation_type, work_mode, visibility, include_expired=true, page, limit (max 50) |
| GET | /:id | Detail. Registered only listings hide application_url and contact details from anonymous visitors (locked: true) |

Signed in (protect):
| Method | Path | Notes |
|---|---|---|
| GET | /me/saved | Own bookmarks only |
| POST | /:id/save | Own bookmark. Idempotent |
| DELETE | /:id/save | Own bookmark |
| POST | /:id/report | reason: suspicious, inaccurate, expired, scam, other. One open report per user per listing. 10 per hour per user |

Admin (protect + requireAdmin, database role check):
| Method | Path | Notes |
|---|---|---|
| GET | /admin/list | Filter by status, category, q |
| GET | /admin/:id | Full record for preview, including internal fields |
| POST | /admin | Creates a draft only |
| PUT | /admin/:id | Edit. Changing organisation or application URL clears verification |
| POST | /admin/upload-image | Separate Cloudinary uploader, folder rewaiq/opportunities, JPG PNG WebP, 2MB |
| PATCH | /admin/:id/review, publish, unpublish, archive, expire, reject, verify | Guarded status transitions. **Publish is refused (409) unless an administrator has verified the listing.** Publish is also refused if the deadline has passed. Reject needs a reason. Verify needs notes. Removing verification needs a reason and unpublishes a live listing |
| GET | /admin/:id/verification-history | Permanent history of every verification decision: who, when, notes, and the organisation and link that were checked |
| POST | /admin/expire-overdue | Marks published listings past their deadline as expired |
| GET | /admin/reports | Filter by status |
| PATCH | /admin/reports/:reportId | status: reviewing, resolved, dismissed |

## Verification rule (migration 002)
- Only a verified listing can be published. Enforced in the API and by a database CHECK constraint (`opp_published_verified_chk`).
- Public endpoints only ever return verified listings, whatever their status.
- Editing the organisation or the application link of a verified listing clears the verification, pulls the listing back to draft, and writes an `auto_cleared` entry. It must be verified again before it can be republished.
- Removing verification from a live listing unpublishes it in the same transaction.
- Unpublish then republish does not need re verification as long as the organisation and link are unchanged.
- History lives in `opportunity_verification_log`, an append only table (a trigger blocks UPDATE and DELETE; the foreign key blocks deleting a listing that has history). Existing verification information is backfilled when the migration runs.
- No opportunities are seeded. The application ships with an empty directory. Real listings must be entered by an administrator from official sources.

Deadlines use the Africa/Lagos calendar date. Expired status is also computed at read time, so a listing is flagged the moment its deadline passes.

## Database
Migration 001_opportunities (see src/migrations/README.md): opportunities, opportunity_saves, opportunity_reports, plus schema_migrations.
Migration 002_opportunity_verification: opportunity_verification_log, backfill of existing verification history, pulls any published but unverified rows back to draft, then adds the publish rule constraint.
Revenue preparation columns exist (is_featured, featured_until, is_sponsored, sponsor_name, listing_tier, package_ref) with no payment or pricing logic.

## Tests
    TEST_DATABASE_URL=postgres://postgres@localhost:5433/rewaiq_test npm test
44 tests against the real app and a disposable local database. The suite refuses any non local database.

## Deployment steps (only after explicit approval)
1. Run src/migrations/verify_users_schema.sql (read only) on production and confirm users.id is integer.
2. Back up or snapshot the production database.
3. Deploy backend branch to a staging environment if one exists and run the regression checklist.
4. Run: DATABASE_URL=... node src/migrations/run.js up --confirm-remote (applies 001 then 002)
5. Deploy the backend, then the frontend (set NEXT_PUBLIC_API_URL as today).
6. Sign in as an admin, create one real listing from an official source, verify it (notes required), publish it, check it as a visitor.
Rollback: revert the deployments, then run `down 002_opportunity_verification` (deletes the verification history, so export it first) and, to remove the feature entirely, `down 001_opportunities` (deletes all opportunities data), both with --confirm-remote.

## Regression checklist
Authentication
- [ ] Register, log in, log out, Google sign in, forgot password still work
- [ ] Expired token on a protected page still redirects to login
- [ ] Opportunities pages never log a visitor out
Navigation
- [ ] Bottom nav shows Home, Tasks, Opportunities, Wallet, Profile on phone widths (320, 360, 390, 430)
- [ ] /stream still opens by direct link and its history is intact
Admin permissions
- [ ] A normal user gets 403 on every /api/opportunities/admin/* route
- [ ] Admin can create, edit, upload image, preview, verify, publish, unpublish, archive, expire, reject, review reports
- [ ] Publishing an unverified listing is refused; editing the link or organisation of a live listing takes it offline
- [ ] Existing admin tabs (Tasks, Cashouts, Tracks, Campaigns, Users, Settings) behave as before
Brand Promotion
- [ ] Brand campaign submit, approve and reject behave as before
- [ ] Promo code redeem still works
Wallet
- [ ] Balance, history and cashout request show the same numbers as before
- [ ] No row in transactions or users.coin_balance changes from using Opportunities
Opportunities
- [ ] Anonymous browsing, search, category and pay type filters
- [ ] Registered only listing shows sign in prompt, no application URL in the page source
- [ ] Application link opens in a new tab to the official URL
- [ ] Expired listings hidden by default, flagged when shown
- [ ] Save, unsave, Saved tab. Report a listing
