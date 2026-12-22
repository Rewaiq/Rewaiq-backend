# Resend contact sync, team alerts and marketing consent

Branch: `feature/resend-sync`. Nothing here runs against production until you approve each step.

## What it does
- When a user verifies their email (or signs up with Google), two jobs are written to a database outbox in the same transaction: `contact_sync` and `admin_notify`.
- A background worker (started in `server.js`) sends them to Resend, retrying with backoff. A Resend outage never affects registration or verification.
- `contact_sync` creates or updates one Resend contact (name, user ID, role, registered_at, marketing_consent, signup_source) and adds it to the "Rewaiq Users" segment.
- `admin_notify` emails everyone in `REGISTRATION_NOTIFY_EMAILS` once per account (name, email, account ID, UTC and Lagos time).
- Registration is not consent. The signup checkbox is optional and unticked. Users can change it at Profile (`PUT /api/profile/marketing`).
- Consent policy: Rewaiq's own record (`users.marketing_opt_in`) decides. Only an explicit ticked signup box or a later profile opt in sets it. An earlier waitlist subscription is NOT consent for Rewaiq marketing.
- Users without consent are always written to Resend as unsubscribed, new or existing contacts alike. This only ever moves toward unsubscribed. Because a Resend unsubscribe covers the whole contact, a non consenting waitlist contact also stops receiving General broadcasts until they opt in.
- Users with consent are written as subscribed only at creation, for the activation job of a ticked signup, or after an explicit consent change. Routine syncs never write `unsubscribed: false`, so nobody is resubscribed by an update.
- People recorded in the existing `email_unsubscribes` table (waitlist unsubscribe page) stay unsubscribed: the sync forces `unsubscribed: true` for them and records an opt out, unless they later opt in from their profile. The unsubscribe page itself is unchanged.
- Unsubscribes made in Resend reach the database through the signed webhook `POST /api/webhooks/resend` (turns consent off only).
- No backfill: existing users are not synced. No broadcast is ever sent by this code.

## Environment variables (Render)
| Name | Purpose |
| --- | --- |
| RESEND_USERS_SEGMENT_ID | ID of the "Rewaiq Users" segment |
| REGISTRATION_NOTIFY_EMAILS | Comma separated admin addresses (kept out of the repo) |
| RESEND_WEBHOOK_SECRET | Signing secret of the Resend webhook (starts with whsec_) |
| ADMIN_NOTIFY_DAILY_BUDGET | Optional. Max alert emails per UTC day, counted per recipient. Default 30 |
| OUTBOX_WORKER | Optional. `off` stops the worker (emergency switch) |
| RESEND_API_BASE | Tests only. Do not set in production |

Until RESEND_USERS_SEGMENT_ID and REGISTRATION_NOTIFY_EMAILS are set, jobs wait safely (no attempts used) and flush once configured.

## Exact production steps (each needs your approval; maintenance stays ON throughout)
0. Supabase SQL editor: run `docs/resend-sync/000_precheck_readonly.sql` (read only) and check the expected results in its comments.
1. Supabase SQL editor: run `docs/resend-sync/001_resend_sync.sql` (additive, safe to repeat). Existing users get marketing_opt_in = false. The two new tables are also closed to Supabase's anon and authenticated roles.
2. Resend, Segments: create "Rewaiq Users" (plan allows 3, 1 used). Copy its ID.
3. Resend, Contact properties: create `rewaiq_user_id`, `role`, `registered_at`, `marketing_consent`, `signup_source` (type string). `full_name` exists.
4. Merge `feature/resend-sync` to main (backend and frontend). Deploy backend first.
5. Render: set RESEND_USERS_SEGMENT_ID, REGISTRATION_NOTIFY_EMAILS, RESEND_WEBHOOK_SECRET (set after step 6, then redeploy), optional ADMIN_NOTIFY_DAILY_BUDGET.
6. Resend, Webhooks: add endpoint `https://<your-render-backend>/api/webhooks/resend`, event `contact.updated`; copy the signing secret into Render.
7. Test while maintenance is ON. Visitors get 503 on register and verify, so the test must send an admin bearer token with each request, for example:
   `curl -X POST https://<backend>/api/auth/register -H "Authorization: Bearer <admin JWT>" -H "Content-Type: application/json" -d '{"full_name":"Test One","email":"<an inbox you own>","password":"...","marketing_consent":true}'`, then the same with `/api/auth/verify-otp` and the code from the email. Check the three admin inboxes, the contact in Rewaiq Users, and `GET /api/admin/outbox`. Google signup cannot be tested for a new user while maintenance is on (only existing admins may sign in); check it in the first minutes after reopening.
8. Reopen the platform only when you decide to.

## Operating it
- Health: `GET /api/admin/outbox` (admin only) shows counts and failing jobs.
- Recover dead jobs: `POST /api/admin/outbox/retry` with `{ "id": 12 }` or `{}` for all.
- SQL: `SELECT kind, status, COUNT(*) FROM integration_outbox GROUP BY 1,2;`
- Rollback: set OUTBOX_WORKER=off or revert the merge. The migration is additive and can stay.

## Quota note
The free plan allows 100 emails a day. Each signup costs about 2 (OTP, welcome) plus alerts. OTP and welcome emails are never queued behind alerts or budgeted, but a daily plan upgrade (or SES) is advised before reopening.
