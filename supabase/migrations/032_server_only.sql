-- Run as postgres on PostgreSQL 15+. Both the core schema and main with
-- backoffice are supported. Refuse unfamiliar objects rather than grant
-- service_role access or silently leave them publicly accessible.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

DO $secure$
DECLARE
  core text[] := ARRAY[
    'users','auth_local_users','email_verification_tokens','password_reset_tokens',
    'auth_rate_limits','games','game_players','game_results','game_snapshots',
    'game_score_actions','achievements','user_achievements'
  ];
  optional_tables text[] := ARRAY[
    'game_player_results','backoffice_users','backoffice_invitations',
    'backoffice_access_links','backoffice_devices','backoffice_recovery_codes',
    'backoffice_audit_logs','bug_tickets','bug_ticket_attachments'
  ];
  views text[] := ARRAY['leaderboard','achievements_with_rarity_rank'];
  core_functions text[] := ARRAY[
    'consume_auth_rate_limit(text,integer,integer)',
    'finalize_game(text,jsonb)',
    'handle_updated_at()',
    'level_from_xp(integer)',
    'record_score_action_and_snapshot(text,uuid,text,integer,text,smallint[],integer,integer,smallint,jsonb,integer,timestamp with time zone)',
    'save_game_snapshot(text,jsonb,integer,timestamp with time zone)',
    'unlock_achievement(uuid,text)',
    'update_user_stats(uuid,integer,boolean,boolean,integer)',
    'update_user_stats(uuid,integer,boolean,boolean,integer,integer)',
    'xp_for_level(integer)'
  ];
  optional_functions text[] := ARRAY[
    'backoffice_grant_achievement(uuid,uuid,text,text,uuid,text)',
    'backoffice_resolve_ticket_with_reward(uuid,uuid,text)',
    'backoffice_revoke_achievement(uuid,uuid,text,text)',
    'backoffice_update_player_stats(uuid,uuid,jsonb,text,uuid,text)',
    'complete_backoffice_activation(uuid,uuid,text[])',
    'consume_backoffice_access_link(text,text,text,timestamp with time zone)',
    'consume_backoffice_recovery_code(uuid,text)',
    'prevent_backoffice_audit_mutation()',
    'record_canonical_game_result(text,uuid,text,integer,boolean,boolean,integer,smallint[],integer,jsonb,text)',
    'record_game_player_result(text,uuid,text,integer,boolean,boolean,integer,integer,text)'
  ];
  obj record;
  pol record;
  client text;
  required_name text;
  rights text;
BEGIN
  IF current_user <> 'postgres' OR current_setting('server_version_num')::int < 150000
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role' AND rolbypassrls)
  THEN RAISE EXCEPTION 'Check migration owner, server version and service role'; END IF;

  FOREACH required_name IN ARRAY core || views LOOP
    IF NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
      AND relname=required_name AND relkind=CASE WHEN required_name=ANY(views) THEN 'v' ELSE 'r' END)
    THEN RAISE EXCEPTION 'Missing or unexpected relation %', required_name; END IF;
  END LOOP;

  FOREACH required_name IN ARRAY core_functions LOOP
    IF to_regprocedure('public.' || required_name) IS NULL THEN
      RAISE EXCEPTION 'Missing core function %', required_name;
    END IF;
  END LOOP;

  REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, service_role;
  GRANT USAGE ON SCHEMA public TO service_role;
  FOREACH client IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF has_schema_privilege(client,'public','CREATE')
       OR pg_has_role(client,'service_role','MEMBER')
       OR EXISTS (SELECT FROM pg_roles WHERE rolname=client AND (rolsuper OR rolbypassrls))
    THEN RAISE EXCEPTION 'Unsafe role %', client; END IF;
  END LOOP;

  FOR obj IN SELECT oid, relname, relkind, relowner FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v','m','S','f')
  LOOP
    IF obj.relowner <> 'postgres'::regrole OR NOT (
      (obj.relkind='r' AND obj.relname=ANY(core || optional_tables)) OR
      (obj.relkind='v' AND obj.relname=ANY(views)))
    THEN RAISE EXCEPTION 'Review relation % and its owner', obj.relname; END IF;

    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role',obj.relname);
    rights := 'SELECT';
    IF obj.relkind='v' THEN
      EXECUTE format('ALTER VIEW public.%I SET (security_invoker=true)',obj.relname);
    ELSE
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',obj.relname);
      FOR pol IN SELECT polname FROM pg_policy WHERE polrelid=obj.oid LOOP
        EXECUTE format('DROP POLICY %I ON public.%I',pol.polname,obj.relname);
      END LOOP;
      IF obj.relname <> 'achievements' THEN rights := rights || ', INSERT'; END IF;
      IF obj.relname NOT IN ('achievements','backoffice_audit_logs','game_score_actions','bug_ticket_attachments')
      THEN rights := rights || ', UPDATE'; END IF;
      IF obj.relname IN ('users','user_achievements') THEN rights := rights || ', DELETE'; END IF;
    END IF;
    EXECUTE format('GRANT %s ON public.%I TO service_role',rights,obj.relname);

    FOREACH client IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF has_table_privilege(client,obj.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(client,obj.oid,'SELECT,INSERT,UPDATE,REFERENCES')
         OR (current_setting('server_version_num')::int >= 170000 AND has_table_privilege(client,obj.oid,'MAINTAIN'))
      THEN RAISE EXCEPTION 'Inherited privileges on % for %',obj.relname,client; END IF;
    END LOOP;
  END LOOP;

  FOR obj IN SELECT oid, oid::regprocedure AS signature, proname, proowner, prokind
    FROM pg_proc WHERE pronamespace='public'::regnamespace
  LOOP
    IF obj.proowner <> 'postgres'::regrole OR obj.prokind <> 'f'
       OR NOT (obj.signature::text=ANY(core_functions || optional_functions))
    THEN RAISE EXCEPTION 'Review routine % and its owner',obj.signature; END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role',obj.signature);
    EXECUTE format('ALTER FUNCTION %s SECURITY INVOKER SET search_path = pg_catalog, pg_temp',obj.signature);
    -- Preserve both historical signatures for dependencies. Only the six-argument
    -- version is needed by the current server. Triggers need no direct RPC grant.
    IF obj.proname NOT IN ('handle_updated_at','prevent_backoffice_audit_mutation')
       AND obj.signature::text <> 'update_user_stats(uuid,integer,boolean,boolean,integer)'
    THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',obj.signature); END IF;
    IF has_function_privilege('anon',obj.oid,'EXECUTE') OR has_function_privilege('authenticated',obj.oid,'EXECUTE')
    THEN RAISE EXCEPTION 'Inherited execute on %',obj.signature; END IF;
  END LOOP;
END
$secure$;

-- Schema-specific revokes cannot cancel PostgreSQL's global PUBLIC EXECUTE.
-- Only change future objects created by the verified migration owner.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
