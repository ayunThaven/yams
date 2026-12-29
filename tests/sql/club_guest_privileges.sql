DO $verify$
DECLARE
  client name;
BEGIN
  FOREACH client IN ARRAY ARRAY['anon','authenticated','public_probe'] LOOP
    IF EXISTS (
      SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','v')
      AND (has_table_privilege(client,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
           OR has_any_column_privilege(client,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
    ) OR EXISTS (
      SELECT FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND has_function_privilege(client,p.oid,'EXECUTE')
    ) THEN RAISE EXCEPTION 'Unexpected effective privileges for %',client;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace
    AND ((c.relkind='r' AND NOT c.relrowsecurity) OR
         (c.relkind='v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'],false)))
  ) THEN RAISE EXCEPTION 'Missing RLS or invoker view';
  END IF;
  IF EXISTS (
    SELECT FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
    AND (p.prosecdef OR NOT coalesce(p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],false))
  ) THEN RAISE EXCEPTION 'Unexpected routine security configuration';
  END IF;
  IF has_table_privilege('service_role','public.guest_sessions','UPDATE,DELETE,TRUNCATE')
     OR has_column_privilege('service_role','public.guest_sessions','nickname','UPDATE')
     OR NOT has_column_privilege('service_role','public.guest_sessions','last_active_at','UPDATE')
     OR has_table_privilege('service_role','public.game_players','DELETE')
     OR has_table_privilege('service_role','public.game_results','DELETE')
     OR has_function_privilege('service_role','public.update_user_stats(uuid,integer,boolean,boolean,integer)','EXECUTE')
  THEN RAISE EXCEPTION 'Unexpected service_role grant';
  END IF;
END
$verify$;
