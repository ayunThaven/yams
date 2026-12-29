-- Apply after 034. Only 034 may consume a token.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.password_reset_is_usable(p_token uuid)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT FROM public.password_reset_tokens
    WHERE token = p_token AND NOT used AND expires_at > clock_timestamp()
  );
$$;

REVOKE ALL ON FUNCTION public.password_reset_is_usable(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.password_reset_is_usable(uuid) TO service_role;

DO $check$
BEGIN
  IF to_regprocedure('public.consume_password_reset(uuid,text)') IS NULL
    OR has_function_privilege('anon','public.password_reset_is_usable(uuid)','EXECUTE')
    OR has_function_privilege('authenticated','public.password_reset_is_usable(uuid)','EXECUTE')
  THEN
    RAISE EXCEPTION 'Missing 034 or unexpected password reset precheck access';
  END IF;
END;
$check$;

COMMIT;
