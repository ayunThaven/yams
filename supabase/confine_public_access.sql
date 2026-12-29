-- Operator-run emergency containment. Run only on a verified Yams v1 schema.
-- Keep existing server privileges, policies, routine bodies and view semantics.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public, pg_temp;
DO $confine$
DECLARE
  obj record;
  client text;
  rights text;
  allowed_tables text[] := ARRAY[
    'users','auth_local_users','email_verification_tokens','password_reset_tokens',
    'auth_rate_limits','games','game_players','game_results','game_snapshots',
    'game_score_actions','achievements','user_achievements','game_player_results',
    'backoffice_users','backoffice_invitations','backoffice_access_links','backoffice_devices',
    'backoffice_recovery_codes','backoffice_audit_logs','bug_tickets','bug_ticket_attachments'
  ];
BEGIN
  IF current_user <> 'postgres'
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role' AND rolbypassrls)
     OR to_regclass('public.auth_local_users') IS NULL OR to_regclass('public.game_results') IS NULL
  THEN RAISE EXCEPTION 'Unexpected operator, role or schema'; END IF;

  REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated;
  FOREACH client IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF has_schema_privilege(client,'public','CREATE') OR pg_has_role(client,'service_role','MEMBER')
       OR EXISTS (SELECT FROM pg_roles WHERE rolname=client AND (rolsuper OR rolbypassrls))
    THEN RAISE EXCEPTION 'Unsafe client role %', client; END IF;
  END LOOP;

  FOR obj IN SELECT oid,relname,relkind,relowner FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v','m','S','f')
  LOOP
    IF obj.relowner <> 'postgres'::regrole OR NOT (
      (obj.relkind='r' AND obj.relname=ANY(allowed_tables)) OR
      (obj.relkind='v' AND obj.relname IN ('leaderboard','achievements_with_rarity_rank')))
    THEN RAISE EXCEPTION 'Review relation % before confinement',obj.relname; END IF;
    -- Materialize any grants inherited from PUBLIC before removing them.
    FOREACH rights IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] LOOP
      IF rights = 'MAINTAIN' AND current_setting('server_version_num')::int < 170000 THEN CONTINUE; END IF;
      IF obj.relkind='v' AND rights NOT IN ('SELECT','INSERT','UPDATE','DELETE','TRIGGER') THEN CONTINUE; END IF;
      IF has_table_privilege('service_role',obj.oid,rights)
      THEN EXECUTE format('GRANT %s ON public.%I TO service_role',rights,obj.relname); END IF;
    END LOOP;
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated',obj.relname);
    IF obj.relkind='r' THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',obj.relname);
    END IF;
    FOREACH client IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF has_table_privilege(client,obj.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(client,obj.oid,'SELECT,INSERT,UPDATE,REFERENCES')
         OR (current_setting('server_version_num')::int >= 170000 AND has_table_privilege(client,obj.oid,'MAINTAIN'))
      THEN RAISE EXCEPTION 'Inherited privileges on % for %',obj.relname,client; END IF;
    END LOOP;
  END LOOP;

  FOR obj IN SELECT oid,oid::regprocedure AS signature,proowner,prokind
    FROM pg_proc WHERE pronamespace='public'::regnamespace
  LOOP
    IF obj.proowner <> 'postgres'::regrole OR obj.prokind <> 'f'
       OR EXISTS (SELECT FROM pg_depend WHERE classid='pg_proc'::regclass
         AND objid=obj.oid AND deptype='e')
    THEN RAISE EXCEPTION 'Review routine % before confinement',obj.signature; END IF;
    -- PUBLIC may be the server's only EXECUTE path. Preserve its effective access.
    IF has_function_privilege('service_role',obj.oid,'EXECUTE')
    THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',obj.signature); END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated',obj.signature);
    IF has_function_privilege('anon',obj.oid,'EXECUTE') OR has_function_privilege('authenticated',obj.oid,'EXECUTE')
    THEN RAISE EXCEPTION 'Inherited execute on %',obj.signature; END IF;
  END LOOP;
END
$confine$;
COMMIT;
