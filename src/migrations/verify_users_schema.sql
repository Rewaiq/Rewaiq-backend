-- READ ONLY. Safe to run against any database. Run against production BEFORE migrating
-- and confirm users.id is "integer". Share the output if anything differs.
SELECT column_name, data_type, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'users'
 ORDER BY ordinal_position;

SELECT conname, contype, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint WHERE conrelid = 'public.users'::regclass;

SELECT to_regclass('public.opportunities') AS opportunities_exists,
       to_regclass('public.opportunity_saves') AS saves_exists,
       to_regclass('public.opportunity_reports') AS reports_exists;
