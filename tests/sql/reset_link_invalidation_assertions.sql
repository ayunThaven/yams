DO $verify$
BEGIN
  IF (SELECT count(*) FROM public.password_reset_tokens WHERE used AND token IN (
      '00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000102',
      '00000000-0000-0000-0000-000000000103','00000000-0000-0000-0000-000000000104',
      '00000000-0000-0000-0000-000000000106')) <> 5
    OR (SELECT count(*) FROM public.password_reset_tokens WHERE NOT used AND token IN (
      '00000000-0000-0000-0000-000000000105','00000000-0000-0000-0000-000000000107')) <> 2
    OR (SELECT array_agg(a.password_hash ORDER BY a.id) FROM public.auth_local_users a
      JOIN public.users u USING (id) WHERE a.email IN (
        'targeted@example.invalid','untargeted@example.invalid','changed@example.invalid'))
      IS DISTINCT FROM ARRAY['!yams-password-reset-required','fixture-original','fixture-new']
  THEN RAISE EXCEPTION 'Reset link invalidation changed unexpected data'; END IF;
END;
$verify$;

BEGIN;
SET LOCAL ROLE service_role;
DO $reopen$
DECLARE
  fresh uuid;
BEGIN
  INSERT INTO public.password_reset_tokens(user_id) VALUES ('00000000-0000-0000-0000-000000000053')
    RETURNING token INTO fresh;
  IF NOT public.password_reset_is_usable(fresh)
    OR NOT public.consume_password_reset(fresh,'$2b$10$' || repeat('x',53))
    OR public.password_reset_is_usable(fresh)
  THEN RAISE EXCEPTION 'New link failed after reopening'; END IF;
END;
$reopen$;
ROLLBACK;
