# Maintenance mode: deployment runbook

Set `MAINTENANCE_MODE=true` on the backend to turn it on. Any other value, or no value, is off. The frontend needs no new variable; it asks `GET /api/status`.

## Open while maintenance is on
1. `GET /` (health check) and `GET /api/status`
2. `POST /api/auth/login`, `GET /api/auth/google` and its callback (administrators only get a session)
3. `GET /api/email/unsubscribe`
4. `POST /api/webhooks/paystack` (signature checked)

Everything else needs a valid JWT whose user has `role = 'admin'`. Sign up, OTP and password reset are closed, including for administrators.

## Before deploying
1. Run these read only queries. Anyone could register as an administrator, so check every row is someone you know.
   ```sql
   SELECT id, full_name, email, role, is_email_verified, created_at
   FROM users WHERE role NOT IN ('user', 'artist') ORDER BY created_at;
   ```
2. Confirm your own administrator account has `role = 'admin'` exactly, a verified email, and that you know its password (or can sign in with Google).

## Deploy (backend first)
1. Merge `feature/maintenance-mode` into `main`. It contains `security/admin-route-protection`. Leave `MAINTENANCE_MODE` unset.
2. In Render, deploy `main`. Check: `curl https://YOUR-BACKEND/api/status` returns `{"maintenance":false}`.
3. Sign in as administrator and as an ordinary user. Both should work as before.
4. Merge the frontend branch and let Netlify deploy. Confirm `NEXT_PUBLIC_API_URL` in Netlify points to the Render backend.

## Turn on
1. Render > your service > Environment: set `MAINTENANCE_MODE` to `true`, then save and deploy.
2. Check the logs for `Maintenance mode is ON`.
3. Check:
   ```bash
   curl -i https://YOUR-BACKEND/api/profile                      # 503
   curl -i https://YOUR-BACKEND/api/admin/stats                  # 503
   curl -i -H "Authorization: Bearer $USER_TOKEN"  https://YOUR-BACKEND/api/coins/balance  # 503
   curl -i -H "Authorization: Bearer $ADMIN_TOKEN" https://YOUR-BACKEND/api/admin/stats    # 200
   ```
4. In a private window the app shows the maintenance page. "Staff sign in" lets an administrator in.

## Turn off
Set `MAINTENANCE_MODE` to `false` and deploy. Open pages recover within a minute.

## If something goes wrong
Turn maintenance off with the variable. Avoid rolling back to a build older than this branch, because that reopens the administrator holes.

## Payments
A payment started just before maintenance can succeed at Paystack while the follow up request gets 503. Afterwards, compare successful Paystack payments with `campaign_requests`, `tracks` and `transactions`.
