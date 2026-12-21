# Waitlist unsubscribe sync to Resend

Branch: `feature/waitlist-unsubscribe-sync` (built on `feature/resend-sync`, which provides the retry queue). Separate change, separate commit.

## What changes
- `GET /api/email/unsubscribe` behaves exactly as before: it records the unsubscribe in `email_unsubscribes` and shows the same page, whatever happens next.
- When a row is newly recorded, one `resend_unsubscribe` job is queued (key is a hash of the lowercased email, so it is queued once). The worker then sends `PATCH /contacts/{email}` with `{ "unsubscribed": true }` and nothing else.
- If Resend is down, the job retries with backoff like every other outbox job. Without an API key it waits. Failed jobs can be recovered with `POST /api/admin/outbox/retry`.
- If Resend has no such contact, nothing is created there and the job completes.
- It can never resubscribe anyone: the only body ever sent is `unsubscribed: true`. Contact segments are not touched.
- If the queue table is missing (migration not run), the page still works and the problem is logged.
- A registered user who unsubscribes this way has their consent switched off by the existing Resend webhook once Resend reports the change.

## Production findings (read only checks, 21 Dec 2026)
- `email_unsubscribes` exists with columns id, email, token, unsubscribed_at, and has 0 rows.
- No `waitlist` table and no `unsubscribe_token` column exist in any schema.
- So the existing unsubscribe page cannot work today: its lookup joins a table that does not exist, so every click returns "Error processing unsubscribe". This branch cannot do anything in production until the page itself is fixed or replaced. Do not merge it expecting an effect.
- Existing Resend unsubscribes already reach the database through the signed Resend webhook in `feature/resend-sync`.

## Production steps
Needs the `integration_outbox` table from `docs/resend-sync/001_resend_sync.sql` and `RESEND_API_KEY`. No new environment variables or Resend settings. Merge after `feature/resend-sync`.
