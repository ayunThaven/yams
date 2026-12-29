BEGIN;
DO $assert$
DECLARE
  client text;
  obj record;
BEGIN
  IF EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
    AND relkind='r' AND NOT relrowsecurity) THEN RAISE EXCEPTION 'Missing RLS'; END IF;
  FOREACH client IN ARRAY ARRAY['anon','authenticated','public_probe'] LOOP
    FOR obj IN SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','v') LOOP
      IF has_table_privilege(client,obj.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
         OR has_any_column_privilege(client,obj.oid,'SELECT,INSERT,UPDATE,REFERENCES')
      THEN RAISE EXCEPTION 'Client retains relation access'; END IF;
    END LOOP;
    IF EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace
      AND has_function_privilege(client,oid,'EXECUTE')) THEN RAISE EXCEPTION 'Client retains routine access'; END IF;
  END LOOP;
END
$assert$;
SET LOCAL ROLE service_role;
SELECT id FROM public.leaderboard LIMIT 0;
SELECT public.consume_auth_rate_limit('p0-fixture',1,60);
INSERT INTO public.users (id,username) VALUES ('00000000-0000-0000-0000-000000000022','P0 fixture');
INSERT INTO public.games (id,owner,variant) VALUES ('ABCDEX23','00000000-0000-0000-0000-000000000022','classic');
SELECT public.save_game_snapshot('ABCDEX23','{}',0,null);
ROLLBACK;
