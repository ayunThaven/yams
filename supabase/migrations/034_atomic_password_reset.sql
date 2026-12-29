-- Apply after 032 and 033. No table or data changes are required.
BEGIN;

CREATE OR REPLACE FUNCTION public.consume_password_reset(p_token uuid, p_password_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $reset$
DECLARE
  target_user uuid;
BEGIN
  IF p_password_hash IS NULL OR p_password_hash !~ '^\$2[aby]\$10\$[./A-Za-z0-9]{53}$' THEN
    RAISE EXCEPTION 'Invalid password hash' USING ERRCODE = '22023';
  END IF;

  -- Lock before checking expiration so time spent waiting counts too.
  PERFORM 1 FROM public.password_reset_tokens
  WHERE token = p_token AND NOT used FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.password_reset_tokens
  SET used = true
  WHERE token = p_token AND NOT used AND expires_at > clock_timestamp()
  RETURNING user_id INTO target_user;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.auth_local_users
  SET password_hash = p_password_hash
  WHERE id = target_user;

  IF NOT FOUND THEN
    -- The exception rolls the token update back too.
    RAISE EXCEPTION 'Password reset account update failed' USING ERRCODE = 'P0001';
  END IF;

  RETURN true;
END;
$reset$;

REVOKE ALL ON FUNCTION public.consume_password_reset(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_password_reset(uuid,text) TO service_role;

DO $check$
BEGIN
  IF has_function_privilege('anon','public.consume_password_reset(uuid,text)','EXECUTE')
    OR has_function_privilege('authenticated','public.consume_password_reset(uuid,text)','EXECUTE')
  THEN
    RAISE EXCEPTION 'Inherited client execute on consume_password_reset';
  END IF;
END;
$check$;

COMMIT;
