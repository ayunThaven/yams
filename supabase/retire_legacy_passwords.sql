-- Operator-run. Use after containment with an approved account recovery window.
-- A bcryptjs input with this marker always fails. Email reset replaces the marker.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.auth_local_users, public.password_reset_tokens IN SHARE ROW EXCLUSIVE MODE;
WITH affected AS (
  UPDATE public.auth_local_users SET password_hash = '!yams-password-reset-required'
  WHERE encode(sha256(convert_to(password_hash,'utf8')),'hex') = 'a62e6128d062015f0335f79a9413ca135dd9481ce692b8e1bf5745ae6f7861d6'
  RETURNING id
), invalidated AS (
  UPDATE public.password_reset_tokens SET used = true
  WHERE NOT used AND user_id IN (SELECT id FROM affected)
  RETURNING 1
)
SELECT (SELECT count(*) FROM affected) accounts_locked,
       (SELECT count(*) FROM invalidated) reset_links_invalidated;
COMMIT;
