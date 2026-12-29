BEGIN;
CREATE TABLE public.future_table(id integer);
ALTER TABLE public.future_table ENABLE ROW LEVEL SECURITY;
CREATE SEQUENCE public.future_sequence;
CREATE FUNCTION public.future_rpc() RETURNS int LANGUAGE sql AS 'SELECT 1';

DO $test$
DECLARE
  client text;
  obj record;
  stmt text;
BEGIN
  IF EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace AND
    ((relkind IN ('r','p') AND NOT relrowsecurity) OR
     (relkind='v' AND NOT coalesce(reloptions @> ARRAY['security_invoker=true'],false))))
    OR EXISTS (SELECT FROM pg_policies WHERE schemaname='public')
    OR EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace
      AND proname <> 'future_rpc' AND (prosecdef OR NOT coalesce(proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],false)))
  THEN RAISE EXCEPTION 'Unsafe RLS, view or routine'; END IF;

  FOREACH client IN ARRAY ARRAY['anon','authenticated','public_probe'] LOOP
    EXECUTE format('SET LOCAL ROLE %I',client);
    FOR obj IN SELECT oid,relname,relkind FROM pg_class
      WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','m','v','S','f')
    LOOP
      IF obj.relkind='S' THEN
        IF has_sequence_privilege(obj.oid,'USAGE,SELECT,UPDATE') THEN RAISE EXCEPTION 'Sequence exposed'; END IF;
        CONTINUE;
      END IF;
      IF has_table_privilege(obj.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
         OR has_any_column_privilege(obj.oid,'SELECT,INSERT,UPDATE,REFERENCES')
      THEN RAISE EXCEPTION '% has access to %',client,obj.relname; END IF;
      BEGIN
        EXECUTE format('SELECT * FROM public.%I LIMIT 0',obj.relname);
        RAISE EXCEPTION 'Unexpected read of %',obj.relname;
      EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    END LOOP;
    FOR obj IN SELECT oid FROM pg_proc WHERE pronamespace='public'::regnamespace LOOP
      IF has_function_privilege(obj.oid,'EXECUTE') THEN RAISE EXCEPTION 'Exposed %',obj.oid::regprocedure; END IF;
    END LOOP;
    FOREACH stmt IN ARRAY ARRAY[
      'UPDATE public.users SET xp=0','DELETE FROM public.games',
      'INSERT INTO public.game_results DEFAULT VALUES','UPDATE public.game_snapshots SET version=1',
      'INSERT INTO public.game_score_actions DEFAULT VALUES','INSERT INTO public.user_achievements DEFAULT VALUES',
      'TRUNCATE public.auth_rate_limits','SELECT public.consume_password_reset(null,null)',
      'SELECT public.update_user_stats(null,1,true,false,0,1)',
      'SELECT public.unlock_achievement(null,null)','SELECT public.finalize_game(null,null)',
      'SELECT public.consume_auth_rate_limit(null,1,1)','SELECT public.save_game_snapshot(null,null,0,null)'
    ] LOOP
      BEGIN
        EXECUTE stmt;
        RAISE EXCEPTION 'Unexpected success for % on %',client,stmt;
      EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    END LOOP;
    RESET ROLE;
  END LOOP;
END
$test$;

-- Default arguments overlap. Isolate the five-argument overload for a real
-- permission check, then restore the six-argument name before server tests.
ALTER FUNCTION public.update_user_stats(uuid,integer,boolean,boolean,integer,integer)
  RENAME TO test_stats_six;
DO $legacy$
DECLARE client text;
BEGIN
  FOREACH client IN ARRAY ARRAY['anon','authenticated','public_probe','service_role'] LOOP
    EXECUTE format('SET LOCAL ROLE %I',client);
    BEGIN
      PERFORM public.update_user_stats(NULL::uuid,0,false,false,0);
      RAISE EXCEPTION 'Legacy RPC accessible by %', client;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    RESET ROLE;
  END LOOP;
END
$legacy$;
ALTER FUNCTION public.test_stats_six(uuid,integer,boolean,boolean,integer,integer)
  RENAME TO update_user_stats;

CREATE FUNCTION pg_temp.reject_reset_fixture_hash() RETURNS trigger LANGUAGE plpgsql AS $fail$
BEGIN
  IF NEW.password_hash = '$2b$10$' || repeat('x',53) THEN
    RAISE check_violation USING MESSAGE = 'Synthetic password update failure';
  END IF;
  RETURN NEW;
END
$fail$;
CREATE TRIGGER reject_reset_fixture_hash BEFORE UPDATE ON public.auth_local_users
FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_reset_fixture_hash();

SET LOCAL ROLE service_role;
DO $server$
DECLARE
  player uuid := gen_random_uuid();
  actor uuid := gen_random_uuid();
  results jsonb;
  reset_token uuid;
BEGIN
  IF has_table_privilege('public.users','TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
     OR has_table_privilege('public.achievements','UPDATE,INSERT,DELETE')
  THEN RAISE EXCEPTION 'Excessive server privileges'; END IF;
  IF NOT public.consume_auth_rate_limit('test',1,60) OR public.consume_auth_rate_limit('test',1,60)
  THEN RAISE EXCEPTION 'Rate limiting failed'; END IF;
  INSERT INTO public.users(id,username) VALUES(player,'Fixture');
  INSERT INTO public.auth_local_users(id,email,password_hash) VALUES(player,'test@example.invalid','fixture');
  INSERT INTO public.password_reset_tokens(user_id) VALUES(player) RETURNING token INTO reset_token;
  BEGIN
    PERFORM public.consume_password_reset(reset_token,'$2b$10$' || repeat('x',53));
    RAISE EXCEPTION 'Synthetic reset should have failed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  IF NOT EXISTS (SELECT FROM public.password_reset_tokens WHERE token=reset_token AND NOT used)
     OR NOT EXISTS (SELECT FROM public.auth_local_users WHERE id=player AND password_hash='fixture')
  THEN RAISE EXCEPTION 'Password reset left intermediate state'; END IF;
  INSERT INTO public.games(id,owner,variant) VALUES('ABCDEF23',player,'classic'),
    ('ABCDEF24',player,'ascending'),('ABCDEF25',player,'descending');
  IF public.save_game_snapshot('ABCDEF23','{}',0,null) <> 1 THEN RAISE EXCEPTION 'Snapshot'; END IF;
  PERFORM public.record_score_action_and_snapshot('ABCDEF23',player,'Fixture',1,'ones',
    ARRAY[1,2,3,4,5]::smallint[],1,1,null,'{}',1,null);
  results := jsonb_build_array(jsonb_build_object('user_id',player,'player_name','Fixture',
    'score',50,'won',true,'abandoned',false,'yams_count',0,'score_sheet','{}'::jsonb));
  PERFORM public.finalize_game('ABCDEF23',results);
  PERFORM public.finalize_game('ABCDEF23',results);
  IF NOT public.record_canonical_game_result('ABCDEF24',player,'Fixture',0,false,true,0,
       ARRAY[]::smallint[],0,'{}','timeout')
     OR public.record_canonical_game_result('ABCDEF24',player,'Fixture',0,false,true,0,
       ARRAY[]::smallint[],0,'{}','timeout')
  THEN RAISE EXCEPTION 'Canonical retry regression'; END IF;
  PERFORM public.unlock_achievement(player,'create_game');
  PERFORM * FROM public.achievements_with_rarity_rank;
  IF NOT EXISTS (SELECT FROM public.leaderboard WHERE id=player AND parties_jouees=2 AND xp>0)
    OR NOT EXISTS (SELECT FROM public.user_achievements WHERE user_id=player)
    OR NOT EXISTS (SELECT FROM public.game_snapshots WHERE version=2)
  THEN RAISE EXCEPTION 'Persistence regression'; END IF;
  IF to_regclass('public.backoffice_users') IS NOT NULL THEN
    INSERT INTO public.backoffice_users(id,email,password_hash,role) VALUES(actor,'staff@example.invalid','fixture','admin');
    PERFORM public.backoffice_revoke_achievement(actor,player,'create_game','Fixture');
    PERFORM public.backoffice_grant_achievement(actor,player,'create_game','Fixture',null,null);
    PERFORM public.backoffice_update_player_stats(actor,player,'{"xp":100}','Fixture',null,null);
    IF NOT EXISTS (SELECT FROM public.users WHERE id=player AND xp=100) THEN RAISE EXCEPTION 'Stats correction'; END IF;
    IF (SELECT count(*) FROM public.backoffice_audit_logs WHERE actor_id=actor) <> 3
    THEN RAISE EXCEPTION 'Missing audit entries'; END IF;
  END IF;
END
$server$;
ROLLBACK;
