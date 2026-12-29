-- Operator only. Run after old writers have stopped and before reopening.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $scope$
BEGIN
  IF current_user <> 'postgres'
    OR to_regprocedure('public.consume_password_reset(uuid,text)') IS NULL
    OR to_regprocedure('public.password_reset_is_usable(uuid)') IS NULL
    OR NOT EXISTS (
      SELECT FROM pg_class WHERE oid = 'public.password_reset_tokens'::regclass
        AND relkind = 'r' AND relowner = 'postgres'::regrole AND relrowsecurity
    )
    OR has_table_privilege('anon','public.password_reset_tokens','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('authenticated','public.password_reset_tokens','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_any_column_privilege('anon','public.password_reset_tokens','SELECT,INSERT,UPDATE,REFERENCES')
    OR has_any_column_privilege('authenticated','public.password_reset_tokens','SELECT,INSERT,UPDATE,REFERENCES')
    OR EXISTS (
      SELECT FROM pg_trigger WHERE tgrelid = 'public.password_reset_tokens'::regclass
        AND NOT tgisinternal AND tgenabled <> 'D'
    )
  THEN
    RAISE EXCEPTION 'Unexpected password reset scope; keep traffic closed';
  END IF;
END;
$scope$;

LOCK TABLE public.password_reset_tokens IN SHARE ROW EXCLUSIVE MODE;

DO $invalidate$
DECLARE
  cutoff timestamptz := clock_timestamp();
  before_count bigint;
  changed_count bigint;
  after_count bigint;
BEGIN
  SELECT count(*) INTO before_count FROM public.password_reset_tokens
    WHERE NOT used AND expires_at > cutoff;

  UPDATE public.password_reset_tokens SET used = true
    WHERE NOT used AND expires_at > cutoff;
  GET DIAGNOSTICS changed_count = ROW_COUNT;

  SELECT count(*) INTO after_count FROM public.password_reset_tokens
    WHERE NOT used AND expires_at > cutoff;

  IF changed_count <> before_count OR after_count <> 0 THEN
    RAISE EXCEPTION 'Unexpected reset link counts; keep traffic closed';
  END IF;

  RAISE NOTICE 'Usable before: %, invalidated: %, usable after: %', before_count, changed_count, after_count;
END;
$invalidate$;

COMMIT;
