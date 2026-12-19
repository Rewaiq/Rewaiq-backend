/* READ ONLY. Run in the Supabase SQL editor BEFORE 001_resend_sync.sql. Changes nothing. */

/* 1. users.id must be integer or bigint. Expect: integer (or bigint), not uuid. */
SELECT column_name, data_type FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'users' AND column_name IN ('id', 'email', 'created_at', 'is_email_verified', 'marketing_opt_in', 'marketing_opt_in_updated_at');

/* 2. Nothing with these names should exist yet. Expect: 0 rows. */
SELECT table_name FROM information_schema.tables
WHERE table_schema = 'public' AND table_name IN ('integration_outbox', 'marketing_consent_events');

/* 3. Which role does the backend use? Look at the user name inside DATABASE_URL on Render
      (usually postgres.<project ref>, meaning the postgres role). Expect rolbypassrls = true and the owner of users = postgres. */
SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'postgres';
SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'users';

/* 4. Existing row level security state of users, for information. */
SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('users') AND relnamespace = 'public'::regnamespace;
