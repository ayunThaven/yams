-- Catalog fingerprint captures the observed public schema, independent of row contents.
BEGIN;
SET LOCAL search_path TO public, pg_catalog;
SET LOCAL lock_timeout TO '5s';
SET LOCAL statement_timeout TO '30s';

LOCK TABLE public.achievements, public.auth_local_users, public.auth_rate_limits,
  public.email_verification_tokens, public.game_players, public.game_results,
  public.game_score_actions, public.game_snapshots, public.games,
  public.password_reset_tokens, public.user_achievements, public.users IN ACCESS EXCLUSIVE MODE;

DO $preflight$
DECLARE
  observed jsonb;
  differences text[];
  expected constant jsonb := '{"column":"850602c72b97db7fa1a3012ee12387e2","constraint":"95a0e24701f91a35348eb8484995d6ad","default":"c8fe674278ce7ff29be0cb79336ad750","index":"b98df2087044a98aef92945dc63b5a58","relation":"2e659ea08fd4a449d99ff10294357c6a","routine":"15ef15370657ef3b8f1f797014bdd235","trigger":"e8d34a3376a30f6e7cef348b304546cb"}';
  client name;
BEGIN
  IF current_user <> 'postgres' OR current_setting('server_version_num')::integer / 10000 <> 17 THEN
    RAISE EXCEPTION 'Club & Guest requires PostgreSQL 17 and migration owner postgres';
  END IF;
  SELECT jsonb_object_agg(kind, fingerprint) INTO observed FROM (
    WITH entries AS (
      SELECT 'relation' kind, c.relname::text key, jsonb_build_array(c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.reloptions,
        (SELECT jsonb_agg(x::text ORDER BY x::text) FROM unnest(c.relacl) x),
        CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, false) END) value
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','S','f')
      UNION ALL
      SELECT 'column', c.relname::text || '.' || a.attname, jsonb_build_array(a.attnum, format_type(a.atttypid,a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
        pg_get_expr(d.adbin,d.adrelid), a.attacl::text)
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','S','f') AND a.attnum>0 AND NOT a.attisdropped
      UNION ALL
      SELECT 'constraint', c.relname::text || '.' || k.conname, jsonb_build_array(pg_get_constraintdef(k.oid),k.convalidated)
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace='public'::regnamespace
      UNION ALL
      SELECT 'index', c.relname, jsonb_build_array(pg_get_indexdef(c.oid),i.indisvalid)
      FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid WHERE c.relnamespace='public'::regnamespace
      UNION ALL
      SELECT 'trigger', c.relname::text || '.' || t.tgname, jsonb_build_array(pg_get_triggerdef(t.oid),t.tgenabled)
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal
      UNION ALL
      SELECT 'policy', tablename || '.' || policyname, to_jsonb(p) FROM pg_policies p WHERE schemaname='public'
      UNION ALL
      SELECT 'routine', p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')',
        jsonb_build_array(pg_get_userbyid(p.proowner), p.prokind, p.prosecdef, p.proconfig,
          (SELECT jsonb_agg(x::text ORDER BY x::text) FROM unnest(p.proacl) x),
          CASE WHEN p.prokind <> 'a' THEN replace(pg_get_functiondef(p.oid),chr(13),'') END)
      FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      UNION ALL
      SELECT 'default', defaclobjtype::text || ':' || CASE WHEN defaclnamespace=0 THEN 'global' ELSE 'public' END,
        (SELECT jsonb_agg(x::text ORDER BY x::text) FROM unnest(defaclacl) x)
      FROM pg_default_acl WHERE defaclrole='postgres'::regrole AND defaclnamespace IN (0,'public'::regnamespace)
    )
    SELECT kind, md5(jsonb_agg(jsonb_build_array(key,value) ORDER BY key COLLATE "C")::text) AS fingerprint
    FROM entries GROUP BY kind ORDER BY kind
  ) AS catalog;
  IF observed IS DISTINCT FROM expected THEN
    SELECT array_agg(k ORDER BY k) INTO differences
    FROM jsonb_object_keys(expected || coalesce(observed, '{}'::jsonb)) AS keys(k)
    WHERE observed->k IS DISTINCT FROM expected->k;
    RAISE EXCEPTION 'Unexpected post-Hotfix catalog groups: %', differences;
  END IF;
  FOREACH client IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF has_schema_privilege(client,'public','CREATE')
       OR EXISTS (SELECT FROM pg_auth_members WHERE member=client::regrole)
       OR pg_has_role(client,'service_role','MEMBER') OR pg_has_role(client,'postgres','MEMBER')
       OR EXISTS (SELECT FROM pg_roles WHERE rolname=client AND (rolsuper OR rolbypassrls))
       OR EXISTS (
         SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','v')
         AND (has_table_privilege(client,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
              OR has_any_column_privilege(client,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
       )
       OR EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND has_function_privilege(client,p.oid,'EXECUTE'))
    THEN RAISE EXCEPTION 'Unexpected effective privileges for %', client;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role' AND rolbypassrls AND NOT rolsuper)
     OR has_schema_privilege('service_role','public','CREATE')
     OR EXISTS (SELECT FROM pg_auth_members WHERE member='service_role'::regrole)
     OR pg_has_role('service_role','postgres','MEMBER')
  THEN RAISE EXCEPTION 'Unexpected service_role configuration';
  END IF;
  IF EXISTS (SELECT FROM public.games g WHERE
    (g.owner IS NULL AND g.status NOT IN ('finished','server_interrupted'))
    OR (g.owner IS NOT NULL AND NOT EXISTS (SELECT FROM public.users u WHERE u.id=g.owner))
  ) THEN RAISE EXCEPTION 'Unresolved historical game ownership'; END IF;
  IF EXISTS (
    SELECT FROM public.game_results r LEFT JOIN public.game_players p USING (game_id,user_id) WHERE p.user_id IS NULL
  ) OR EXISTS (
    SELECT FROM public.game_score_actions a LEFT JOIN public.game_players p USING (game_id,user_id) WHERE p.user_id IS NULL
  ) THEN RAISE EXCEPTION 'Unresolved historical result or score participant'; END IF;
  IF EXISTS (SELECT FROM public.game_snapshots s WHERE jsonb_typeof(s.state->'players') IS DISTINCT FROM 'array') THEN
    RAISE EXCEPTION 'Unexpected historical snapshot shape';
  END IF;
  IF EXISTS (
    SELECT FROM public.game_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.state->'players') entry
    WHERE NOT EXISTS (SELECT FROM public.users u WHERE u.id::text=entry->>'userId')
  ) THEN RAISE EXCEPTION 'Unresolved historical snapshot identity'; END IF;
END
$preflight$;

ALTER TABLE public.achievements
  DROP CONSTRAINT IF EXISTS achievements_rarity_check;

-- Some older environments were created from the migrations rather than the
-- bootstrap script and do not contain this part of the catalogue yet.
INSERT INTO public.achievements (
  id, name, description, image_path, rarity, category, is_active
)
VALUES
  ('all_in_one', 'All-in-One', 'Faire une partie "All-in-One".', '/images/achievements/Bronze/Medals_Bronze_AllInOne.webp', 'Bronze', 'variant', FALSE),
  ('friend_1', 'Premier ami', 'Ajouter son premier ami.', '/images/achievements/Argent/Medals_Argent_AddFriend.webp', 'Argent', 'action', FALSE),
  ('top_1', 'Top 1', 'Atteindre le top 1 du classement.', '/images/achievements/Obsidienne/Medals_Obsidienne_Top1.webp', 'Obsidienne', 'classement', TRUE),
  ('top_3', 'Top 3', 'Atteindre le top 3 du classement.', '/images/achievements/Or/Medals_Or_Top3.webp', 'Or', 'classement', TRUE),
  ('top_5', 'Top 5', 'Atteindre le top 5 du classement.', '/images/achievements/Argent/Medals_Argent_Top5.webp', 'Argent', 'classement', TRUE),
  ('yatzhee', 'Yahtzee', 'Gagner une partie en réalisant un Yahtzee.', '/images/achievements/Obsidienne/Medals_Obsidienne_Yahtzee.webp', 'Obsidienne', 'special', TRUE)
ON CONFLICT (id) DO NOTHING;

WITH catalogue(id, image_path, rarity) AS (
  VALUES
    ('all_in_one', '/images/achievements/Bronze/Medals_Bronze_AllInOne.webp', 'Bronze'),
    ('create_game', '/images/achievements/Bronze/Medals_Bronze_CreateGame.webp', 'Bronze'),
    ('create_private_game', '/images/achievements/Bronze/Medals_Bronze_CreatePrivateGame.webp', 'Bronze'),
    ('give_up', '/images/achievements/Bronze/Medals_Bronze_GiveUp.webp', 'Bronze'),
    ('join_game', '/images/achievements/Bronze/Medals_Bronze_JoinGame.webp', 'Bronze'),
    ('level_5', '/images/achievements/Bronze/Medals_Bronze_Lv5.webp', 'Bronze'),
    ('level_10', '/images/achievements/Bronze/Medals_Bronze_Lv10.webp', 'Bronze'),
    ('loose_game', '/images/achievements/Bronze/Medals_Bronze_LoseGame.webp', 'Bronze'),
    ('play_game', '/images/achievements/Bronze/Medals_Bronze_PlayGame.webp', 'Bronze'),
    ('variant_ascending', '/images/achievements/Bronze/Medals_Bronze_Montante.webp', 'Bronze'),
    ('variant_descending', '/images/achievements/Bronze/Medals_Bronze_Descendante.webp', 'Bronze'),
    ('bonus', '/images/achievements/Argent/Medals_Argent_Bonus.webp', 'Argent'),
    ('friend_1', '/images/achievements/Argent/Medals_Argent_AddFriend.webp', 'Argent'),
    ('level_20', '/images/achievements/Argent/Medals_Argent_Lv20.webp', 'Argent'),
    ('level_30', '/images/achievements/Argent/Medals_Argent_Lv30.webp', 'Argent'),
    ('score_200', '/images/achievements/Argent/Medals_Argent_200Score.webp', 'Argent'),
    ('streak_3', '/images/achievements/Argent/Medals_Argent_3Streak.webp', 'Argent'),
    ('top_5', '/images/achievements/Argent/Medals_Argent_Top5.webp', 'Argent'),
    ('win_game', '/images/achievements/Argent/Medals_Argent_WinGame.webp', 'Argent'),
    ('level_40', '/images/achievements/Or/Medals_Or_Lv40.webp', 'Or'),
    ('score_250', '/images/achievements/Or/Medals_Or_250Score.webp', 'Or'),
    ('streak_5', '/images/achievements/Or/Medals_Or_5Streak.webp', 'Or'),
    ('top_3', '/images/achievements/Or/Medals_Or_Top3.webp', 'Or'),
    ('yams', '/images/achievements/Or/Medals_Or_Yams.webp', 'Or'),
    ('yams_1', '/images/achievements/Or/Medals_Or_Yams1.webp', 'Or'),
    ('yams_2', '/images/achievements/Or/Medals_Or_Yams2.webp', 'Or'),
    ('yams_3', '/images/achievements/Or/Medals_Or_Yams3.webp', 'Or'),
    ('yams_4', '/images/achievements/Or/Medals_Or_Yams4.webp', 'Or'),
    ('yams_5', '/images/achievements/Or/Medals_Or_Yams5.webp', 'Or'),
    ('yams_6', '/images/achievements/Or/Medals_Or_Yams6.webp', 'Or'),
    ('bug_finder', '/images/achievements/Rubis/Medals_Rubis_BugFinder.webp', 'Rubis'),
    ('champion', '/images/achievements/Rubis/Medals_Rubis_Champion.webp', 'Rubis'),
    ('level_33', '/images/achievements/Rubis/Medals_Rubis_Lv33.webp', 'Rubis'),
    ('perfect_game', '/images/achievements/Rubis/Medals_Rubis_PerfectGame.webp', 'Rubis'),
    ('score_300', '/images/achievements/Obsidienne/Medals_Obsidienne_300Score.webp', 'Obsidienne'),
    ('level_50', '/images/achievements/Obsidienne/Medals_Obsidienne_Lv50.webp', 'Obsidienne'),
    ('top_1', '/images/achievements/Obsidienne/Medals_Obsidienne_Top1.webp', 'Obsidienne'),
    ('yatzhee', '/images/achievements/Obsidienne/Medals_Obsidienne_Yahtzee.webp', 'Obsidienne')
)
UPDATE public.achievements AS achievement
SET image_path = catalogue.image_path,
    rarity = catalogue.rarity
FROM catalogue
WHERE achievement.id = catalogue.id;

-- The only display-name correction directly established by the supplied asset.
UPDATE public.achievements
SET name = 'Yahtzee'
WHERE id = 'yatzhee';

-- The new Bronze Top 10 replaces the retired Top 2 medal.  It is deliberately
-- a new id: changing an existing id would rewrite users' historical unlocks.
INSERT INTO public.achievements (
  id, name, description, image_path, rarity, category, is_active
)
VALUES (
  'top_10', 'Top 10', 'Atteindre le top 10 du classement.',
  '/images/achievements/Bronze/Medals_Bronze_Top10.webp', 'Bronze', 'classement', TRUE
)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    image_path = EXCLUDED.image_path,
    rarity = EXCLUDED.rarity,
    category = EXCLUDED.category;

-- These medals no longer have an asset in the new catalogue.  Keep their rows
-- (and users' past unlocks), but do not expose or award them again.
UPDATE public.achievements
SET is_active = FALSE,
    rarity = CASE id
      WHEN 'win_all_in_one' THEN 'Argent'
      WHEN 'streak_10' THEN 'Or'
      WHEN 'top_2' THEN 'Or'
      WHEN 'win_ayun' THEN 'Obsidienne'
      ELSE rarity
    END
WHERE id IN ('win_all_in_one', 'streak_10', 'top_2', 'win_ayun');

-- No row may retain one of the legacy English rarity values before tightening
-- the database constraint.  Failing here is intentional: it protects any
-- custom achievement not represented by the supplied medal assets.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.achievements
    WHERE rarity NOT IN ('Bronze', 'Argent', 'Or', 'Rubis', 'Obsidienne')
  ) THEN
    RAISE EXCEPTION 'Achievement rarity migration is missing one or more catalogue entries';
  END IF;
END;
$$;

ALTER TABLE public.achievements
  ADD CONSTRAINT achievements_rarity_check
  CHECK (rarity IN ('Bronze', 'Argent', 'Or', 'Rubis', 'Obsidienne'));

-- Preserve the existing view column order (rank precedes is_active) and its grants.
CREATE OR REPLACE VIEW public.achievements_with_rarity_rank WITH (security_invoker = true) AS
SELECT a.id, a.name, a.description, a.image_path, a.rarity, a.category, a.created_at,
  CASE a.rarity
    WHEN 'Bronze' THEN 0 WHEN 'Argent' THEN 1 WHEN 'Or' THEN 2
    WHEN 'Obsidienne' THEN 3 WHEN 'Rubis' THEN 4 ELSE 99
  END AS rarity_rank,
  a.is_active
FROM public.achievements a
WHERE a.is_active IS TRUE;

CREATE OR REPLACE FUNCTION public.unlock_achievement(p_user_id uuid, p_achievement_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.user_achievements (user_id, achievement_id)
  SELECT p_user_id, id FROM public.achievements WHERE id = p_achievement_id AND is_active IS TRUE
  ON CONFLICT (user_id, achievement_id) DO NOTHING;
  RETURN FOUND;
END
$$;


CREATE TABLE public.guest_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nickname text NOT NULL CHECK (length(trim(nickname)) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  last_active_at timestamptz
);
ALTER TABLE public.guest_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.guest_sessions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.guest_sessions TO service_role;
GRANT UPDATE (last_active_at) ON public.guest_sessions TO service_role;

ALTER TABLE public.games
  ADD COLUMN visibility text NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE','PUBLIC')),
  ADD COLUMN match_type text NOT NULL DEFAULT 'CASUAL' CHECK (match_type IN ('CASUAL','RANKED')),
  ADD COLUMN guest_owner_session_id uuid REFERENCES public.guest_sessions(id) ON DELETE RESTRICT,
  ADD COLUMN legacy_hostless boolean NOT NULL DEFAULT false,
  ALTER COLUMN owner DROP NOT NULL,
  ALTER COLUMN owner DROP DEFAULT,
  ADD CONSTRAINT games_owner_users_fk FOREIGN KEY (owner) REFERENCES public.users(id) ON DELETE RESTRICT;

-- No owner is synthesized. The V1 schema requires one, but keep the terminal-only
-- invariant for matching historical imports without allowing new hostless games.
UPDATE public.games SET legacy_hostless = true WHERE owner IS NULL;
ALTER TABLE public.games ADD CONSTRAINT games_owner_identity_check CHECK (
  (legacy_hostless AND status IN ('finished','server_interrupted') AND owner IS NULL AND guest_owner_session_id IS NULL)
  OR (NOT legacy_hostless AND num_nonnulls(owner,guest_owner_session_id) = 1)
);

ALTER TABLE public.game_players ADD COLUMN id uuid;
ALTER TABLE public.game_players ADD COLUMN guest_session_id uuid REFERENCES public.guest_sessions(id) ON DELETE RESTRICT;
UPDATE public.game_players SET id = gen_random_uuid();
ALTER TABLE public.game_players
  ALTER COLUMN id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN id SET NOT NULL,
  DROP CONSTRAINT game_players_pkey,
  ADD CONSTRAINT game_players_pkey PRIMARY KEY (id),
  ADD CONSTRAINT game_players_game_user_key UNIQUE (game_id,user_id),
  ADD CONSTRAINT game_players_game_guest_key UNIQUE (game_id,guest_session_id),
  ADD CONSTRAINT game_players_id_game_key UNIQUE (id,game_id),
  ALTER COLUMN user_id DROP NOT NULL,
  DROP CONSTRAINT game_players_user_id_fkey,
  ADD CONSTRAINT game_players_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT game_players_identity_check CHECK (num_nonnulls(user_id,guest_session_id) = 1);

ALTER TABLE public.game_results ADD COLUMN game_player_id uuid;
UPDATE public.game_results r SET game_player_id = p.id
FROM public.game_players p WHERE p.game_id=r.game_id AND p.user_id=r.user_id;
ALTER TABLE public.game_results
  ALTER COLUMN game_player_id SET NOT NULL,
  DROP CONSTRAINT game_results_pkey,
  ADD CONSTRAINT game_results_pkey PRIMARY KEY (game_player_id),
  ADD CONSTRAINT game_results_game_user_key UNIQUE (game_id,user_id),
  ALTER COLUMN user_id DROP NOT NULL,
  DROP CONSTRAINT game_results_user_id_fkey,
  ADD CONSTRAINT game_results_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT game_results_player_game_fk FOREIGN KEY (game_player_id,game_id) REFERENCES public.game_players(id,game_id) ON DELETE RESTRICT,
  ADD CONSTRAINT game_results_guest_xp_check CHECK (user_id IS NOT NULL OR xp_gained=0);

ALTER TABLE public.game_score_actions ADD COLUMN game_player_id uuid;
UPDATE public.game_score_actions a SET game_player_id = p.id
FROM public.game_players p WHERE p.game_id=a.game_id AND p.user_id=a.user_id;
ALTER TABLE public.game_score_actions
  ALTER COLUMN game_player_id SET NOT NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  DROP CONSTRAINT game_score_actions_user_id_fkey,
  ADD CONSTRAINT game_score_actions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT game_score_actions_player_category_key UNIQUE (game_player_id,category),
  ADD CONSTRAINT game_score_actions_player_game_fk FOREIGN KEY (game_player_id,game_id) REFERENCES public.game_players(id,game_id) ON DELETE RESTRICT;


CREATE OR REPLACE FUNCTION public.protect_guest_session_expiry()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'guest session identity and expiration are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_legacy_hostless()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.legacy_hostless)
     OR (TG_OP = 'UPDATE' AND NOT OLD.legacy_hostless AND NEW.legacy_hostless) THEN
    RAISE EXCEPTION 'legacy_hostless is reserved for migration of finished games';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_game_player_identity()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.game_id IS DISTINCT FROM OLD.game_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.guest_session_id IS DISTINCT FROM OLD.guest_session_id THEN
    RAISE EXCEPTION 'game player identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_game_player_user_id()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_user_id UUID;
BEGIN
  SELECT user_id INTO v_user_id FROM public.game_players
  WHERE id = NEW.game_player_id AND game_id = NEW.game_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'game player % does not belong to game %', NEW.game_player_id, NEW.game_id;
  END IF;
  NEW.user_id := v_user_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER protect_guest_session_expiry BEFORE UPDATE ON public.guest_sessions
  FOR EACH ROW EXECUTE FUNCTION public.protect_guest_session_expiry();
CREATE TRIGGER protect_legacy_hostless BEFORE INSERT OR UPDATE OF legacy_hostless ON public.games
  FOR EACH ROW EXECUTE FUNCTION public.protect_legacy_hostless();
CREATE TRIGGER protect_game_player_identity BEFORE UPDATE ON public.game_players
  FOR EACH ROW EXECUTE FUNCTION public.protect_game_player_identity();
CREATE TRIGGER sync_game_results_user_id BEFORE INSERT OR UPDATE ON public.game_results
  FOR EACH ROW EXECUTE FUNCTION public.sync_game_player_user_id();
CREATE TRIGGER sync_game_score_actions_user_id BEFORE INSERT OR UPDATE ON public.game_score_actions
  FOR EACH ROW EXECUTE FUNCTION public.sync_game_player_user_id();

REVOKE ALL ON FUNCTION public.protect_guest_session_expiry() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_legacy_hostless() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_game_player_identity() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_game_player_user_id() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ensure_user_game_player(p_game_id TEXT, p_user_id UUID, p_player_name TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id UUID;
BEGIN
  IF p_user_id IS NULL THEN RAISE EXCEPTION 'user_id is required'; END IF;
  INSERT INTO public.game_players(game_id, user_id, player_name)
  VALUES (p_game_id, p_user_id, p_player_name)
  ON CONFLICT (game_id, user_id) DO NOTHING;
  SELECT id INTO STRICT v_id FROM public.game_players WHERE game_id = p_game_id AND user_id = p_user_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_score_action_and_snapshot(
  p_game_id TEXT, p_user_id UUID, p_player_name TEXT, p_turn_number INTEGER,
  p_category TEXT, p_dice_values SMALLINT[], p_score INTEGER, p_total_after INTEGER,
  p_yams_face SMALLINT, p_state JSONB, p_expected_version INTEGER,
  p_turn_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS INTEGER LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_version INTEGER; v_player_id UUID;
BEGIN
  v_player_id := public.ensure_user_game_player(p_game_id, p_user_id, p_player_name);
  INSERT INTO public.game_score_actions(
    game_id, game_player_id, user_id, player_name, turn_number, category,
    dice_values, score, total_after, yams_face
  ) VALUES (
    p_game_id, v_player_id, p_user_id, p_player_name, p_turn_number, p_category,
    p_dice_values, p_score, p_total_after, p_yams_face
  ) ON CONFLICT (game_id, user_id, category) DO NOTHING;
  SELECT public.save_game_snapshot(p_game_id, p_state, p_expected_version, p_turn_expires_at) INTO v_version;
  RETURN v_version;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_canonical_game_result(
  p_game_id TEXT, p_user_id UUID, p_player_name TEXT, p_score INTEGER,
  p_won BOOLEAN, p_abandoned BOOLEAN, p_yams_count INTEGER,
  p_yams_faces SMALLINT[], p_xp_gained INTEGER, p_score_sheet JSONB, p_reason TEXT
)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_inserted UUID; v_player_id UUID;
BEGIN
  -- Serialize an early abandon with a simultaneous whole-game finalization.
  PERFORM 1 FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'game % does not exist', p_game_id; END IF;
  v_player_id := public.ensure_user_game_player(p_game_id, p_user_id, p_player_name);
  IF p_abandoned THEN
    UPDATE public.game_players SET abandoned = TRUE, left_at = COALESCE(left_at, NOW())
    WHERE id = v_player_id AND NOT abandoned;
  END IF;
  INSERT INTO public.game_results(
    game_id, game_player_id, user_id, player_name, score, won, abandoned,
    yams_count, yams_faces, xp_gained, score_sheet, reason
  ) VALUES (
    p_game_id, v_player_id, p_user_id, p_player_name, p_score, p_won, p_abandoned,
    p_yams_count, COALESCE(p_yams_faces, '{}'), p_xp_gained,
    COALESCE(p_score_sheet, '{}'), p_reason
  ) ON CONFLICT (game_id, user_id) DO NOTHING RETURNING game_player_id INTO v_inserted;
  IF v_inserted IS NULL THEN RETURN FALSE; END IF;
  PERFORM public.update_user_stats(p_user_id, p_score, p_won, p_abandoned, p_yams_count, p_xp_gained);
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.join_casual_game(p_game_id TEXT, p_user_id UUID, p_guest_session_id UUID, p_player_name TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_game public.games; v_id UUID; v_name TEXT;
BEGIN
  IF num_nonnulls(p_user_id, p_guest_session_id) <> 1 THEN RAISE EXCEPTION 'exactly one identity required'; END IF;
  SELECT * INTO v_game FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND OR v_game.visibility <> 'PRIVATE' OR v_game.match_type <> 'CASUAL' THEN
    RAISE EXCEPTION 'private Casual game required';
  END IF;
  IF p_guest_session_id IS NOT NULL THEN
    SELECT nickname INTO v_name FROM public.guest_sessions WHERE id = p_guest_session_id AND expires_at > NOW();
    IF NOT FOUND THEN RAISE EXCEPTION 'guest session expired'; END IF;
    UPDATE public.guest_sessions SET last_active_at = NOW() WHERE id = p_guest_session_id;
  ELSE
    SELECT username INTO v_name FROM public.users WHERE id = p_user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'user missing'; END IF;
  END IF;
  SELECT id INTO v_id FROM public.game_players WHERE game_id = p_game_id
    AND (user_id = p_user_id OR guest_session_id = p_guest_session_id);
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  IF v_game.status <> 'waiting' THEN RAISE EXCEPTION 'not a participant of this game'; END IF;
  INSERT INTO public.game_players(game_id, user_id, guest_session_id, player_name)
  VALUES(p_game_id, p_user_id, p_guest_session_id, v_name) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_player_score_action_and_snapshot(
  p_game_id TEXT, p_game_player_id UUID, p_player_name TEXT, p_turn_number INTEGER,
  p_category TEXT, p_dice_values SMALLINT[], p_score INTEGER, p_total_after INTEGER,
  p_yams_face SMALLINT, p_state JSONB, p_expected_version INTEGER,
  p_turn_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS INTEGER LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_version INTEGER; v_player_id UUID;
BEGIN
  SELECT id INTO v_player_id FROM public.game_players WHERE id = p_game_player_id AND game_id = p_game_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'participant does not belong to game'; END IF;
  INSERT INTO public.game_score_actions(
    game_id, game_player_id, user_id, player_name, turn_number, category,
    dice_values, score, total_after, yams_face
  ) VALUES (
    p_game_id, v_player_id, NULL, p_player_name, p_turn_number, p_category,
    p_dice_values, p_score, p_total_after, p_yams_face
  ) ON CONFLICT (game_player_id, category) DO NOTHING;
  SELECT public.save_game_snapshot(p_game_id, p_state, p_expected_version, p_turn_expires_at) INTO v_version;
  RETURN v_version;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_player_game_result(
  p_game_id TEXT, p_game_player_id UUID, p_player_name TEXT, p_score INTEGER,
  p_won BOOLEAN, p_abandoned BOOLEAN, p_yams_count INTEGER,
  p_yams_faces SMALLINT[], p_xp_gained INTEGER, p_score_sheet JSONB, p_reason TEXT
)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_inserted UUID; v_player_id UUID; v_user_id UUID;
BEGIN
  -- Serialize an early abandon with a simultaneous whole-game finalization.
  PERFORM 1 FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'game % does not exist', p_game_id; END IF;
  SELECT id, user_id INTO v_player_id, v_user_id FROM public.game_players WHERE id = p_game_player_id AND game_id = p_game_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'participant does not belong to game'; END IF;
  IF p_abandoned THEN
    UPDATE public.game_players SET abandoned = TRUE, left_at = COALESCE(left_at, NOW())
    WHERE id = v_player_id AND NOT abandoned;
  END IF;
  INSERT INTO public.game_results(
    game_id, game_player_id, user_id, player_name, score, won, abandoned,
    yams_count, yams_faces, xp_gained, score_sheet, reason
  ) VALUES (
    p_game_id, v_player_id, v_user_id, p_player_name, p_score, p_won, p_abandoned,
    p_yams_count, COALESCE(p_yams_faces, '{}'), CASE WHEN v_user_id IS NULL THEN 0 ELSE p_xp_gained END,
    COALESCE(p_score_sheet, '{}'), p_reason
  ) ON CONFLICT (game_player_id) DO NOTHING RETURNING game_player_id INTO v_inserted;
  IF v_inserted IS NULL THEN RETURN FALSE; END IF;
  IF v_user_id IS NOT NULL THEN
  PERFORM public.update_user_stats(v_user_id, p_score, p_won, p_abandoned, p_yams_count, p_xp_gained);
  END IF;
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_game(p_game_id TEXT, p_results JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_result RECORD;
  v_player_id UUID;
  v_user_id UUID;
  v_inserted_player_id UUID;
  v_current_streak INTEGER;
  v_current_xp INTEGER;
  v_current_level INTEGER;
  v_new_xp INTEGER;
  v_new_level INTEGER;
  v_xp_gained INTEGER;
  v_winner TEXT;
  v_processed UUID[] := ARRAY[]::UUID[];
  v_first_completion BOOLEAN := FALSE;
BEGIN
  IF p_results IS NULL OR jsonb_typeof(p_results) <> 'array' THEN
    RAISE EXCEPTION 'p_results must be a JSON array';
  END IF;
  PERFORM 1 FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'game % does not exist', p_game_id; END IF;

  FOR v_result IN
    SELECT * FROM jsonb_to_recordset(p_results) AS result(
      game_player_id UUID, user_id UUID, player_name TEXT, score INTEGER, won BOOLEAN,
      abandoned BOOLEAN, yams_count INTEGER, yams_faces SMALLINT[],
      score_sheet JSONB, reason TEXT
    )
  LOOP
    IF (v_result.game_player_id IS NULL AND v_result.user_id IS NULL) OR v_result.player_name IS NULL OR v_result.score IS NULL
      OR v_result.won IS NULL OR v_result.abandoned IS NULL THEN
      RAISE EXCEPTION 'each result must include user_id, player_name, score, won and abandoned';
    END IF;
    IF v_result.score < 0 OR COALESCE(v_result.yams_count, 0) < 0 THEN
      RAISE EXCEPTION 'score and yams_count must be positive';
    END IF;
    IF v_result.won AND v_winner IS NULL THEN v_winner := v_result.player_name; END IF;

    v_player_id := v_result.game_player_id;
    IF v_player_id IS NULL THEN
      v_player_id := public.ensure_user_game_player(p_game_id, v_result.user_id, v_result.player_name);
    END IF;
    SELECT user_id INTO v_user_id FROM public.game_players WHERE id = v_player_id AND game_id = p_game_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'participant does not belong to game'; END IF;
    IF v_result.user_id IS NOT NULL AND v_result.user_id IS DISTINCT FROM v_user_id THEN
      RAISE EXCEPTION 'participant identity mismatch';
    END IF;
    UPDATE public.game_players SET
      abandoned = abandoned OR v_result.abandoned,
      left_at = CASE WHEN v_result.abandoned THEN COALESCE(left_at, NOW()) ELSE left_at END
    WHERE id = v_player_id AND (v_result.abandoned AND NOT abandoned);

    v_xp_gained := 0;
    IF v_user_id IS NOT NULL THEN
    SELECT serie_victoires_actuelle, COALESCE(xp, 0), COALESCE(level, 1)
      INTO v_current_streak, v_current_xp, v_current_level
      FROM public.users WHERE id = v_user_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'user % does not exist', v_user_id; END IF;

    v_xp_gained := CASE
      WHEN v_result.abandoned THEN -(v_current_level * 10)
      ELSE FLOOR(v_result.score / 10.0)::INTEGER + CASE WHEN v_result.won THEN 25 ELSE 0 END
    END;
    IF v_current_level >= 50 THEN
      v_new_xp := v_current_xp;
      v_new_level := 50;
    ELSE
      v_new_xp := GREATEST(0, v_current_xp + v_xp_gained);
      v_new_level := public.level_from_xp(v_new_xp);
      IF v_new_level >= 50 THEN
        v_new_level := 50;
        v_new_xp := LEAST(v_new_xp, public.xp_for_level(50));
      END IF;
    END IF;

    END IF;
    v_inserted_player_id := NULL;
    INSERT INTO public.game_results(
      game_id, game_player_id, user_id, player_name, score, won, abandoned,
      yams_count, yams_faces, xp_gained, score_sheet, reason
    ) VALUES (
      p_game_id, v_player_id, v_user_id, v_result.player_name, v_result.score,
      v_result.won, v_result.abandoned, COALESCE(v_result.yams_count, 0),
      COALESCE(v_result.yams_faces, '{}'), v_xp_gained,
      COALESCE(v_result.score_sheet, '{}'), COALESCE(v_result.reason, 'completed')
    ) ON CONFLICT (game_player_id) DO NOTHING
      RETURNING game_player_id INTO v_inserted_player_id;
    IF v_inserted_player_id IS NULL THEN CONTINUE; END IF;

    IF v_user_id IS NOT NULL THEN
    UPDATE public.users SET
      parties_jouees = parties_jouees + 1,
      parties_gagnees = parties_gagnees + CASE WHEN v_result.won THEN 1 ELSE 0 END,
      parties_abandonnees = parties_abandonnees + CASE WHEN v_result.abandoned THEN 1 ELSE 0 END,
      meilleur_score = GREATEST(meilleur_score, v_result.score),
      nombre_yams_realises = nombre_yams_realises + COALESCE(v_result.yams_count, 0),
      serie_victoires_actuelle = CASE
        WHEN v_result.won THEN v_current_streak + 1
        WHEN v_result.abandoned THEN v_current_streak ELSE 0 END,
      meilleure_serie_victoires = GREATEST(meilleure_serie_victoires,
        CASE WHEN v_result.won THEN v_current_streak + 1 ELSE v_current_streak END),
      xp = v_new_xp, level = v_new_level, updated_at = NOW()
    WHERE id = v_user_id;
    v_processed := array_append(v_processed, v_user_id);
    END IF;
  END LOOP;

  UPDATE public.games SET status = 'finished', winner = v_winner,
    players_scores = p_results, updated_at = NOW()
  WHERE id = p_game_id AND status IS DISTINCT FROM 'finished';
  v_first_completion := FOUND;
  RETURN jsonb_build_object('processed_user_ids', to_jsonb(v_processed),
    'first_completion', v_first_completion);
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_user_game_player(text,uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ensure_user_game_player(text,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION public.record_score_action_and_snapshot(text,uuid,text,integer,text,smallint[],integer,integer,smallint,jsonb,integer,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_score_action_and_snapshot(text,uuid,text,integer,text,smallint[],integer,integer,smallint,jsonb,integer,timestamptz) TO service_role;
REVOKE ALL ON FUNCTION public.record_canonical_game_result(text,uuid,text,integer,boolean,boolean,integer,smallint[],integer,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_canonical_game_result(text,uuid,text,integer,boolean,boolean,integer,smallint[],integer,jsonb,text) TO service_role;
REVOKE ALL ON FUNCTION public.join_casual_game(text,uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.join_casual_game(text,uuid,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION public.record_player_score_action_and_snapshot(text,uuid,text,integer,text,smallint[],integer,integer,smallint,jsonb,integer,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_player_score_action_and_snapshot(text,uuid,text,integer,text,smallint[],integer,integer,smallint,jsonb,integer,timestamptz) TO service_role;
REVOKE ALL ON FUNCTION public.record_player_game_result(text,uuid,text,integer,boolean,boolean,integer,smallint[],integer,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_player_game_result(text,uuid,text,integer,boolean,boolean,integer,smallint[],integer,jsonb,text) TO service_role;
REVOKE ALL ON FUNCTION public.finalize_game(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finalize_game(text,jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
