-- Canonical application schema captured from the post-035 public catalog.
-- PostgreSQL 17 with Supabase roles, transaction run as postgres.
-- Managed auth/storage and extension installation belong to the platform.
BEGIN;
SET LOCAL search_path TO public, pg_catalog;
SET LOCAL check_function_bodies TO off;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;
-- Match the existing owner-only per-schema ACLs even on a plain fixture.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres;

CREATE TABLE public.achievements (
  id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  image_path text NOT NULL,
  rarity text NOT NULL,
  category text NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  is_active boolean DEFAULT true NOT NULL
);

CREATE TABLE public.auth_local_users (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  email text NOT NULL,
  password_hash text NOT NULL,
  email_verified boolean DEFAULT false NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.auth_rate_limits (
  bucket text NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  window_started_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.email_verification_tokens (
  token uuid DEFAULT gen_random_uuid() NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone DEFAULT (now() + '2 days'::interval),
  used boolean DEFAULT false NOT NULL
);

CREATE TABLE public.game_players (
  game_id text NOT NULL,
  user_id uuid NOT NULL,
  player_name text NOT NULL,
  joined_at timestamp with time zone DEFAULT now() NOT NULL,
  left_at timestamp with time zone,
  abandoned boolean DEFAULT false NOT NULL
);

CREATE TABLE public.game_results (
  game_id text NOT NULL,
  user_id uuid NOT NULL,
  player_name text NOT NULL,
  score integer NOT NULL,
  won boolean NOT NULL,
  abandoned boolean DEFAULT false NOT NULL,
  yams_count integer DEFAULT 0 NOT NULL,
  xp_gained integer DEFAULT 0 NOT NULL,
  score_sheet jsonb DEFAULT '{}'::jsonb NOT NULL,
  finalized_at timestamp with time zone DEFAULT now() NOT NULL,
  reason text DEFAULT 'completed'::text NOT NULL,
  yams_faces smallint[] DEFAULT '{}'::smallint[] NOT NULL
);

CREATE TABLE public.game_score_actions (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  game_id text NOT NULL,
  user_id uuid NOT NULL,
  player_name text NOT NULL,
  turn_number integer NOT NULL,
  category text NOT NULL,
  dice_values smallint[] NOT NULL,
  score integer NOT NULL,
  total_after integer NOT NULL,
  yams_face smallint,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.game_snapshots (
  game_id text NOT NULL,
  state jsonb NOT NULL,
  version integer DEFAULT 1 NOT NULL,
  turn_expires_at timestamp with time zone,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.games (
  id text DEFAULT gen_random_uuid() NOT NULL,
  status character varying DEFAULT '''waiting'''::character varying NOT NULL,
  winner text,
  created_at timestamp without time zone DEFAULT now() NOT NULL,
  owner uuid DEFAULT auth.uid() NOT NULL,
  players_scores jsonb DEFAULT '[]'::jsonb,
  variant text DEFAULT 'classic'::text,
  max_players integer DEFAULT 4,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.password_reset_tokens (
  token uuid DEFAULT gen_random_uuid() NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone DEFAULT (now() + '1 day'::interval),
  used boolean DEFAULT false NOT NULL
);

CREATE TABLE public.user_achievements (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  user_id uuid NOT NULL,
  achievement_id text NOT NULL,
  unlocked_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.users (
  id uuid NOT NULL,
  username text NOT NULL,
  avatar_url text DEFAULT 'https://api.dicebear.com/7.x/avataaars/svg?seed=default'::text,
  parties_jouees integer DEFAULT 0,
  parties_gagnees integer DEFAULT 0,
  parties_abandonnees integer DEFAULT 0,
  meilleur_score integer DEFAULT 0,
  nombre_yams_realises integer DEFAULT 0,
  meilleure_serie_victoires integer DEFAULT 0,
  serie_victoires_actuelle integer DEFAULT 0,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  xp integer DEFAULT 0,
  level integer DEFAULT 1
);

ALTER TABLE public.achievements ADD CONSTRAINT achievements_pkey PRIMARY KEY (id);

ALTER TABLE public.achievements ADD CONSTRAINT achievements_rarity_check CHECK ((rarity = ANY (ARRAY['Bronze'::text, 'Silver'::text, 'Gold'::text, 'Crystal'::text])));

ALTER TABLE public.auth_local_users ADD CONSTRAINT auth_local_users_email_key UNIQUE (email);

ALTER TABLE public.auth_local_users ADD CONSTRAINT auth_local_users_pkey PRIMARY KEY (id);

ALTER TABLE public.auth_rate_limits ADD CONSTRAINT auth_rate_limits_attempts_check CHECK ((attempts >= 0));

ALTER TABLE public.auth_rate_limits ADD CONSTRAINT auth_rate_limits_pkey PRIMARY KEY (bucket);

ALTER TABLE public.email_verification_tokens ADD CONSTRAINT email_verification_tokens_pkey PRIMARY KEY (token);

ALTER TABLE public.game_players ADD CONSTRAINT game_players_pkey PRIMARY KEY (game_id, user_id);

ALTER TABLE public.game_results ADD CONSTRAINT game_results_pkey PRIMARY KEY (game_id, user_id);

ALTER TABLE public.game_results ADD CONSTRAINT game_results_reason_check CHECK ((reason = ANY (ARRAY['completed'::text, 'abandon'::text, 'timeout'::text, 'server_interrupted'::text])));

ALTER TABLE public.game_results ADD CONSTRAINT game_results_score_check CHECK ((score >= 0));

ALTER TABLE public.game_results ADD CONSTRAINT game_results_yams_count_check CHECK ((yams_count >= 0));

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_dice_values_check CHECK (((array_length(dice_values, 1) = 5) AND (dice_values <@ ARRAY[(1)::smallint, (2)::smallint, (3)::smallint, (4)::smallint, (5)::smallint, (6)::smallint])));

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_game_id_user_id_category_key UNIQUE (game_id, user_id, category);

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_pkey PRIMARY KEY (id);

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_score_check CHECK ((score >= 0));

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_total_after_check CHECK ((total_after >= 0));

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_turn_number_check CHECK (((turn_number >= 1) AND (turn_number <= 13)));

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_yams_face_check CHECK (((yams_face >= 1) AND (yams_face <= 6)));

ALTER TABLE public.game_snapshots ADD CONSTRAINT game_snapshots_pkey PRIMARY KEY (game_id);

ALTER TABLE public.game_snapshots ADD CONSTRAINT game_snapshots_version_check CHECK ((version > 0));

ALTER TABLE public.games ADD CONSTRAINT games_max_players_check CHECK (((max_players >= 2) AND (max_players <= 8)));

ALTER TABLE public.games ADD CONSTRAINT games_pkey PRIMARY KEY (id);

ALTER TABLE public.games ADD CONSTRAINT games_variant_check CHECK ((variant = ANY (ARRAY['classic'::text, 'descending'::text, 'ascending'::text])));

ALTER TABLE public.password_reset_tokens ADD CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (token);

ALTER TABLE public.user_achievements ADD CONSTRAINT user_achievements_pkey PRIMARY KEY (id);

ALTER TABLE public.user_achievements ADD CONSTRAINT user_achievements_user_id_achievement_id_key UNIQUE (user_id, achievement_id);

ALTER TABLE public.users ADD CONSTRAINT users_level_check CHECK (((level >= 1) AND (level <= 50)));

ALTER TABLE public.users ADD CONSTRAINT users_meilleur_score_check CHECK ((meilleur_score >= 0));

ALTER TABLE public.users ADD CONSTRAINT users_meilleure_serie_victoires_check CHECK ((meilleure_serie_victoires >= 0));

ALTER TABLE public.users ADD CONSTRAINT users_nombre_yams_realises_check CHECK ((nombre_yams_realises >= 0));

ALTER TABLE public.users ADD CONSTRAINT users_parties_abandonnees_check CHECK ((parties_abandonnees >= 0));

ALTER TABLE public.users ADD CONSTRAINT users_parties_gagnees_check CHECK ((parties_gagnees >= 0));

ALTER TABLE public.users ADD CONSTRAINT users_parties_jouees_check CHECK ((parties_jouees >= 0));

ALTER TABLE public.users ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE public.users ADD CONSTRAINT users_serie_victoires_actuelle_check CHECK ((serie_victoires_actuelle >= 0));

ALTER TABLE public.users ADD CONSTRAINT users_username_key UNIQUE (username);

ALTER TABLE public.users ADD CONSTRAINT users_xp_check CHECK ((xp >= 0));

ALTER TABLE public.auth_local_users ADD CONSTRAINT auth_local_users_users_fk FOREIGN KEY (id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE public.email_verification_tokens ADD CONSTRAINT email_verification_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth_local_users(id) ON DELETE CASCADE;

ALTER TABLE public.game_players ADD CONSTRAINT game_players_game_id_fkey FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE;

ALTER TABLE public.game_players ADD CONSTRAINT game_players_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE public.game_results ADD CONSTRAINT game_results_game_id_fkey FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE;

ALTER TABLE public.game_results ADD CONSTRAINT game_results_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_game_id_fkey FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE;

ALTER TABLE public.game_score_actions ADD CONSTRAINT game_score_actions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE public.game_snapshots ADD CONSTRAINT game_snapshots_game_id_fkey FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE;

ALTER TABLE public.password_reset_tokens ADD CONSTRAINT password_reset_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth_local_users(id) ON DELETE CASCADE;

ALTER TABLE public.user_achievements ADD CONSTRAINT user_achievements_achievement_id_fkey FOREIGN KEY (achievement_id) REFERENCES achievements(id) ON DELETE CASCADE;

ALTER TABLE public.user_achievements ADD CONSTRAINT user_achievements_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX idx_game_players_user_id ON public.game_players USING btree (user_id, joined_at DESC);

CREATE INDEX idx_game_results_user_id ON public.game_results USING btree (user_id, finalized_at DESC);

CREATE INDEX idx_game_score_actions_game ON public.game_score_actions USING btree (game_id, created_at);

CREATE INDEX idx_game_score_actions_user ON public.game_score_actions USING btree (user_id, created_at DESC);

CREATE INDEX idx_game_snapshots_updated_at ON public.game_snapshots USING btree (updated_at DESC);

CREATE INDEX idx_games_players_scores ON public.games USING gin (players_scores);

CREATE INDEX idx_games_variant ON public.games USING btree (variant);

CREATE INDEX idx_user_achievements_achievement_id ON public.user_achievements USING btree (achievement_id);

CREATE INDEX idx_user_achievements_unlocked_at ON public.user_achievements USING btree (unlocked_at DESC);

CREATE INDEX idx_user_achievements_user_id ON public.user_achievements USING btree (user_id);

CREATE INDEX idx_users_created_at ON public.users USING btree (created_at DESC);

CREATE INDEX idx_users_meilleur_score ON public.users USING btree (meilleur_score DESC);

CREATE INDEX idx_users_parties_gagnees ON public.users USING btree (parties_gagnees DESC);

CREATE INDEX idx_users_username ON public.users USING btree (username);

CREATE OR REPLACE FUNCTION public.consume_auth_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_attempts INTEGER;
BEGIN
  IF length(p_bucket) = 0 OR length(p_bucket) > 256 OR p_limit < 1 OR p_window_seconds < 1 THEN
    RAISE EXCEPTION 'invalid rate-limit parameters';
  END IF;

  INSERT INTO public.auth_rate_limits (bucket, attempts, window_started_at)
  VALUES (p_bucket, 1, NOW())
  ON CONFLICT (bucket) DO UPDATE
    SET attempts = CASE
          WHEN public.auth_rate_limits.window_started_at + make_interval(secs => p_window_seconds) <= NOW() THEN 1
          ELSE public.auth_rate_limits.attempts + 1
        END,
        window_started_at = CASE
          WHEN public.auth_rate_limits.window_started_at + make_interval(secs => p_window_seconds) <= NOW() THEN NOW()
          ELSE public.auth_rate_limits.window_started_at
        END
  RETURNING attempts INTO v_attempts;

  RETURN v_attempts <= p_limit;
END;
$function$;

CREATE OR REPLACE FUNCTION public.consume_password_reset(p_token uuid, p_password_hash text)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.finalize_game(p_game_id text, p_results jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_result RECORD;
  v_inserted_user_id UUID;
  v_current_streak INTEGER;
  v_current_xp INTEGER;
  v_current_level INTEGER;
  v_new_xp INTEGER;
  v_new_level INTEGER;
  v_xp_gained INTEGER;
  v_winner TEXT;
  v_processed UUID[] := ARRAY[]::UUID[];
BEGIN
  IF p_results IS NULL OR jsonb_typeof(p_results) <> 'array' THEN
    RAISE EXCEPTION 'p_results must be a JSON array';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.games WHERE id = p_game_id) THEN
    RAISE EXCEPTION 'game % does not exist', p_game_id;
  END IF;

  FOR v_result IN
    SELECT *
    FROM jsonb_to_recordset(p_results) AS result(
      user_id UUID,
      player_name TEXT,
      score INTEGER,
      won BOOLEAN,
      abandoned BOOLEAN,
      yams_count INTEGER,
      score_sheet JSONB
    )
  LOOP
    IF v_result.user_id IS NULL OR v_result.player_name IS NULL OR v_result.score IS NULL
      OR v_result.won IS NULL OR v_result.abandoned IS NULL THEN
      RAISE EXCEPTION 'each result must include user_id, player_name, score, won and abandoned';
    END IF;

    IF v_result.score < 0 OR COALESCE(v_result.yams_count, 0) < 0 THEN
      RAISE EXCEPTION 'score and yams_count must be positive';
    END IF;

    INSERT INTO public.game_players (game_id, user_id, player_name, abandoned, left_at)
    VALUES (p_game_id, v_result.user_id, v_result.player_name, v_result.abandoned,
      CASE WHEN v_result.abandoned THEN NOW() ELSE NULL END)
    ON CONFLICT (game_id, user_id) DO UPDATE
      SET player_name = EXCLUDED.player_name,
          abandoned = EXCLUDED.abandoned,
          left_at = COALESCE(public.game_players.left_at, EXCLUDED.left_at);

    SELECT serie_victoires_actuelle, COALESCE(xp, 0), COALESCE(level, 1)
      INTO v_current_streak, v_current_xp, v_current_level
      FROM public.users
      WHERE id = v_result.user_id
      FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'user % does not exist', v_result.user_id;
    END IF;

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

    INSERT INTO public.game_results (
      game_id, user_id, player_name, score, won, abandoned, yams_count,
      xp_gained, score_sheet
    ) VALUES (
      p_game_id, v_result.user_id, v_result.player_name, v_result.score,
      v_result.won, v_result.abandoned, COALESCE(v_result.yams_count, 0),
      v_xp_gained, COALESCE(v_result.score_sheet, '{}'::jsonb)
    ) ON CONFLICT (game_id, user_id) DO NOTHING
      RETURNING user_id INTO v_inserted_user_id;

    IF v_inserted_user_id IS NULL THEN
      CONTINUE;
    END IF;

    UPDATE public.users
      SET parties_jouees = parties_jouees + 1,
          parties_gagnees = parties_gagnees + CASE WHEN v_result.won THEN 1 ELSE 0 END,
          parties_abandonnees = parties_abandonnees + CASE WHEN v_result.abandoned THEN 1 ELSE 0 END,
          meilleur_score = GREATEST(meilleur_score, v_result.score),
          nombre_yams_realises = nombre_yams_realises + COALESCE(v_result.yams_count, 0),
          serie_victoires_actuelle = CASE
            WHEN v_result.won THEN v_current_streak + 1
            WHEN v_result.abandoned THEN v_current_streak
            ELSE 0
          END,
          meilleure_serie_victoires = GREATEST(
            meilleure_serie_victoires,
            CASE WHEN v_result.won THEN v_current_streak + 1 ELSE v_current_streak END
          ),
          xp = v_new_xp,
          level = v_new_level,
          updated_at = NOW()
      WHERE id = v_result.user_id;

    v_processed := array_append(v_processed, v_result.user_id);
    IF v_result.won AND v_winner IS NULL THEN
      v_winner := v_result.player_name;
    END IF;
  END LOOP;

  UPDATE public.games
    SET status = 'finished',
        winner = v_winner,
        players_scores = p_results,
        updated_at = NOW()
    WHERE id = p_game_id;

  RETURN jsonb_build_object('processed_user_ids', to_jsonb(v_processed));
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.level_from_xp(p_xp integer)
 RETURNS integer
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_level INTEGER := 1;
  v_xp_for_current_level INTEGER;
BEGIN
  -- Si XP est 0 ou négatif, level 1
  IF p_xp <= 0 THEN
    RETURN 1;
  END IF;
  
  -- Chercher le level maximum
  LOOP
    v_xp_for_current_level := public.xp_for_level(v_level + 1);
    
    -- Si l'XP nécessaire pour le level suivant dépasse l'XP total, on a trouvé le level
    IF v_xp_for_current_level > p_xp THEN
      -- Bloquer le niveau à 50 maximum
      RETURN LEAST(v_level, 50);
    END IF;
    
    v_level := v_level + 1;
    
    -- Sécurité: éviter les boucles infinies (level max 50)
    IF v_level > 50 THEN
      RETURN 50;
    END IF;
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.password_reset_is_usable(p_token uuid)
 RETURNS boolean
 LANGUAGE sql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT FROM public.password_reset_tokens
    WHERE token = p_token AND NOT used AND expires_at > clock_timestamp()
  );
$function$;

CREATE OR REPLACE FUNCTION public.record_canonical_game_result(p_game_id text, p_user_id uuid, p_player_name text, p_score integer, p_won boolean, p_abandoned boolean, p_yams_count integer, p_yams_faces smallint[], p_xp_gained integer, p_score_sheet jsonb, p_reason text)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE v_inserted UUID;
BEGIN
  INSERT INTO public.game_results(game_id,user_id,player_name,score,won,abandoned,yams_count,yams_faces,xp_gained,score_sheet,reason)
  VALUES (p_game_id,p_user_id,p_player_name,p_score,p_won,p_abandoned,p_yams_count,COALESCE(p_yams_faces,'{}'),p_xp_gained,COALESCE(p_score_sheet,'{}'),p_reason)
  ON CONFLICT (game_id,user_id) DO NOTHING RETURNING user_id INTO v_inserted;
  IF v_inserted IS NULL THEN RETURN FALSE; END IF;
  PERFORM public.update_user_stats(p_user_id,p_score,p_won,p_abandoned,p_yams_count,p_xp_gained);
  RETURN TRUE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_score_action_and_snapshot(p_game_id text, p_user_id uuid, p_player_name text, p_turn_number integer, p_category text, p_dice_values smallint[], p_score integer, p_total_after integer, p_yams_face smallint, p_state jsonb, p_expected_version integer, p_turn_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_version INTEGER;
BEGIN
  INSERT INTO public.game_score_actions (
    game_id, user_id, player_name, turn_number, category,
    dice_values, score, total_after, yams_face
  )
  VALUES (
    p_game_id, p_user_id, p_player_name, p_turn_number, p_category,
    p_dice_values, p_score, p_total_after, p_yams_face
  )
  ON CONFLICT (game_id, user_id, category) DO NOTHING;

  SELECT public.save_game_snapshot(
    p_game_id, p_state, p_expected_version, p_turn_expires_at
  ) INTO v_version;

  RETURN v_version;
END;
$function$;

CREATE OR REPLACE FUNCTION public.save_game_snapshot(p_game_id text, p_state jsonb, p_expected_version integer, p_turn_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_version INTEGER;
BEGIN
  UPDATE public.game_snapshots
    SET state = p_state,
        version = version + 1,
        turn_expires_at = p_turn_expires_at,
        updated_at = NOW()
    WHERE game_id = p_game_id AND version = p_expected_version
    RETURNING version INTO v_version;

  IF v_version IS NOT NULL THEN RETURN v_version; END IF;

  IF p_expected_version = 0 THEN
    INSERT INTO public.game_snapshots (game_id, state, turn_expires_at)
    VALUES (p_game_id, p_state, p_turn_expires_at)
    RETURNING version INTO v_version;
    RETURN v_version;
  END IF;

  RAISE EXCEPTION 'snapshot version conflict for game %', p_game_id USING ERRCODE = '40001';
END;
$function$;

CREATE OR REPLACE FUNCTION public.unlock_achievement(p_user_id uuid, p_achievement_id text)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- Vérifier si l'achievement existe
  IF NOT EXISTS (SELECT 1 FROM public.achievements WHERE id = p_achievement_id) THEN
    RETURN FALSE;
  END IF;
  
  -- Vérifier si l'achievement n'est pas déjà débloqué
  IF EXISTS (SELECT 1 FROM public.user_achievements 
             WHERE user_id = p_user_id AND achievement_id = p_achievement_id) THEN
    RETURN FALSE;
  END IF;
  
  -- Débloquer l'achievement
  INSERT INTO public.user_achievements (user_id, achievement_id)
  VALUES (p_user_id, p_achievement_id);
  
  RETURN TRUE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_user_stats(p_user_id uuid, p_score integer, p_won boolean, p_abandoned boolean DEFAULT false, p_yams_count integer DEFAULT 0)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_current_serie INTEGER;
BEGIN
  -- Récupérer la série actuelle
  SELECT serie_victoires_actuelle INTO v_current_serie
  FROM public.users
  WHERE id = p_user_id;

  -- Mettre à jour les stats
  UPDATE public.users
  SET 
    parties_jouees = parties_jouees + 1,
    parties_gagnees = CASE WHEN p_won THEN parties_gagnees + 1 ELSE parties_gagnees END,
    parties_abandonnees = CASE WHEN p_abandoned THEN parties_abandonnees + 1 ELSE parties_abandonnees END,
    meilleur_score = GREATEST(meilleur_score, p_score),
    nombre_yams_realises = nombre_yams_realises + p_yams_count,
    serie_victoires_actuelle = CASE 
      WHEN p_won THEN v_current_serie + 1 
      WHEN p_abandoned THEN v_current_serie
      ELSE 0 
    END,
    meilleure_serie_victoires = GREATEST(
      meilleure_serie_victoires,
      CASE WHEN p_won THEN v_current_serie + 1 ELSE v_current_serie END
    ),
    updated_at = NOW()
  WHERE id = p_user_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_user_stats(p_user_id uuid, p_score integer, p_won boolean, p_abandoned boolean DEFAULT false, p_yams_count integer DEFAULT 0, p_xp_gained integer DEFAULT 0)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_current_serie INTEGER;
  v_current_xp INTEGER;
  v_current_level INTEGER;
  v_new_xp INTEGER;
  v_new_level INTEGER;
  v_xp_for_level_50 INTEGER;
BEGIN
  -- Récupérer les valeurs actuelles
  SELECT 
    serie_victoires_actuelle,
    COALESCE(xp, 0),
    COALESCE(level, 1)
  INTO 
    v_current_serie,
    v_current_xp,
    v_current_level
  FROM public.users
  WHERE id = p_user_id;

  -- Si le joueur est déjà au niveau 50, ne pas ajouter d'XP
  IF v_current_level >= 50 THEN
    v_new_xp := v_current_xp;
    v_new_level := 50;
  ELSE
    -- Calculer le nouvel XP et le nouveau level
    -- S'assurer que l'XP ne devient jamais négatif (pour gérer les pertes d'XP)
    v_new_xp := GREATEST(0, v_current_xp + p_xp_gained);
    v_new_level := public.level_from_xp(v_new_xp);
    
    -- Bloquer le niveau à 50 maximum
    IF v_new_level > 50 THEN
      v_new_level := 50;
      -- Calculer l'XP maximum pour le niveau 50
      v_xp_for_level_50 := public.xp_for_level(50);
      -- Limiter l'XP à la valeur nécessaire pour le niveau 50
      v_new_xp := LEAST(v_new_xp, v_xp_for_level_50);
    END IF;
  END IF;

  -- Mettre à jour les stats
  UPDATE public.users
  SET 
    parties_jouees = parties_jouees + 1,
    parties_gagnees = CASE WHEN p_won THEN parties_gagnees + 1 ELSE parties_gagnees END,
    parties_abandonnees = CASE WHEN p_abandoned THEN parties_abandonnees + 1 ELSE parties_abandonnees END,
    meilleur_score = GREATEST(meilleur_score, p_score),
    nombre_yams_realises = nombre_yams_realises + p_yams_count,
    serie_victoires_actuelle = CASE 
      WHEN p_won THEN v_current_serie + 1 
      WHEN p_abandoned THEN v_current_serie
      ELSE 0 
    END,
    meilleure_serie_victoires = GREATEST(
      meilleure_serie_victoires,
      CASE WHEN p_won THEN v_current_serie + 1 ELSE v_current_serie END
    ),
    xp = v_new_xp,
    level = v_new_level,
    updated_at = NOW()
  WHERE id = p_user_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.xp_for_level(p_level integer)
 RETURNS integer
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_base INTEGER := 10;
  v_growth DECIMAL := 1.05;
BEGIN
  IF p_level <= 0 THEN
    RETURN 0;
  END IF;
  
  RETURN FLOOR(v_base * ((POWER(v_growth, p_level + 1) - 1) / (v_growth - 1)))::INTEGER;
END;
$function$;

CREATE TRIGGER set_games_updated_at BEFORE UPDATE ON public.games FOR EACH ROW EXECUTE FUNCTION handle_updated_at();

CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION handle_updated_at();

CREATE VIEW public.achievements_with_rarity_rank WITH (security_invoker = true) AS
SELECT id,
    name,
    description,
    image_path,
    rarity,
    category,
    created_at,
        CASE lower(rarity)
            WHEN 'bronze'::text THEN 0
            WHEN 'silver'::text THEN 1
            WHEN 'gold'::text THEN 2
            WHEN 'crystal'::text THEN 3
            ELSE 99
        END AS rarity_rank,
    is_active
   FROM achievements a
  WHERE (is_active IS TRUE);

CREATE VIEW public.leaderboard WITH (security_invoker = true) AS
SELECT id,
    username,
    avatar_url,
    parties_jouees,
    parties_gagnees,
    parties_abandonnees,
    meilleur_score,
    nombre_yams_realises,
    meilleure_serie_victoires,
    serie_victoires_actuelle,
    xp,
    level,
    created_at,
    updated_at,
        CASE
            WHEN (parties_jouees > 0) THEN round((((parties_gagnees)::numeric / (parties_jouees)::numeric) * (100)::numeric), 2)
            ELSE (0)::numeric
        END AS taux_victoire
   FROM users
  WHERE (parties_jouees > 0);

ALTER TABLE public.achievements ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.achievements FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.achievements TO service_role;

REVOKE ALL ON public.achievements_with_rarity_rank FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.achievements_with_rarity_rank TO service_role;

ALTER TABLE public.auth_local_users ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.auth_local_users FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.auth_local_users TO service_role;

ALTER TABLE public.auth_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.auth_rate_limits FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.auth_rate_limits TO service_role;

ALTER TABLE public.email_verification_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.email_verification_tokens FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.email_verification_tokens TO service_role;

ALTER TABLE public.game_players ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.game_players FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.game_players TO service_role;

ALTER TABLE public.game_results ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.game_results FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.game_results TO service_role;

ALTER TABLE public.game_score_actions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.game_score_actions FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT ON public.game_score_actions TO service_role;

ALTER TABLE public.game_snapshots ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.game_snapshots FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.game_snapshots TO service_role;

ALTER TABLE public.games ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.games FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.games TO service_role;

REVOKE ALL ON public.leaderboard FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.leaderboard TO service_role;

ALTER TABLE public.password_reset_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.password_reset_tokens FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON public.password_reset_tokens TO service_role;

ALTER TABLE public.user_achievements ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_achievements FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE, DELETE ON public.user_achievements TO service_role;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.users FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE, DELETE ON public.users TO service_role;

REVOKE ALL ON FUNCTION public.consume_auth_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.consume_auth_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer) TO service_role;

REVOKE ALL ON FUNCTION public.consume_password_reset(p_token uuid, p_password_hash text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.consume_password_reset(p_token uuid, p_password_hash text) TO service_role;

REVOKE ALL ON FUNCTION public.finalize_game(p_game_id text, p_results jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finalize_game(p_game_id text, p_results jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.handle_updated_at() FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.level_from_xp(p_xp integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.level_from_xp(p_xp integer) TO service_role;

REVOKE ALL ON FUNCTION public.password_reset_is_usable(p_token uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.password_reset_is_usable(p_token uuid) TO service_role;

REVOKE ALL ON FUNCTION public.record_canonical_game_result(p_game_id text, p_user_id uuid, p_player_name text, p_score integer, p_won boolean, p_abandoned boolean, p_yams_count integer, p_yams_faces smallint[], p_xp_gained integer, p_score_sheet jsonb, p_reason text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_canonical_game_result(p_game_id text, p_user_id uuid, p_player_name text, p_score integer, p_won boolean, p_abandoned boolean, p_yams_count integer, p_yams_faces smallint[], p_xp_gained integer, p_score_sheet jsonb, p_reason text) TO service_role;

REVOKE ALL ON FUNCTION public.record_score_action_and_snapshot(p_game_id text, p_user_id uuid, p_player_name text, p_turn_number integer, p_category text, p_dice_values smallint[], p_score integer, p_total_after integer, p_yams_face smallint, p_state jsonb, p_expected_version integer, p_turn_expires_at timestamp with time zone) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_score_action_and_snapshot(p_game_id text, p_user_id uuid, p_player_name text, p_turn_number integer, p_category text, p_dice_values smallint[], p_score integer, p_total_after integer, p_yams_face smallint, p_state jsonb, p_expected_version integer, p_turn_expires_at timestamp with time zone) TO service_role;

REVOKE ALL ON FUNCTION public.save_game_snapshot(p_game_id text, p_state jsonb, p_expected_version integer, p_turn_expires_at timestamp with time zone) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_game_snapshot(p_game_id text, p_state jsonb, p_expected_version integer, p_turn_expires_at timestamp with time zone) TO service_role;

REVOKE ALL ON FUNCTION public.unlock_achievement(p_user_id uuid, p_achievement_id text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.unlock_achievement(p_user_id uuid, p_achievement_id text) TO service_role;

REVOKE ALL ON FUNCTION public.update_user_stats(p_user_id uuid, p_score integer, p_won boolean, p_abandoned boolean, p_yams_count integer) FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.update_user_stats(p_user_id uuid, p_score integer, p_won boolean, p_abandoned boolean, p_yams_count integer, p_xp_gained integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_user_stats(p_user_id uuid, p_score integer, p_won boolean, p_abandoned boolean, p_yams_count integer, p_xp_gained integer) TO service_role;

REVOKE ALL ON FUNCTION public.xp_for_level(p_level integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.xp_for_level(p_level integer) TO service_role;

-- Reference catalogue only. Business and authentication tables start empty.
INSERT INTO public.achievements (id, name, description, image_path, rarity, category, is_active) VALUES
  ('all_in_one', 'All-in-One', 'Faire une partie "All-in-One"', '/images/achievements/Bronze/Medals_AllInOne.webp', 'Bronze', 'variant', false),
  ('bonus', 'Prime obtenu', 'Obtenez le bonus de prime de 35 points', '/images/achievements/Silver/Medals_Bonus.webp', 'Silver', 'gameplay', true),
  ('bug_finder', 'Bug finder', 'Trouvez un bug', '/images/achievements/Crystal/SMedals_BugFinder_Text.webp', 'Crystal', 'special', true),
  ('champion', 'Champion', 'Obtenez un taux de victoire de 75% avec au moins 10 parties jouées', '/images/achievements/Crystal/Medals_Champion_Text.webp', 'Crystal', 'special', true),
  ('create_game', 'Créer une partie', 'Créez votre première partie', '/images/achievements/Bronze/Medals_CreateGame.webp', 'Bronze', 'action', true),
  ('create_private_game', 'Partie privée', 'Créer une partie privée (amis seulement)', '/images/achievements/Bronze/Medals_CreatePrivateGame.webp', 'Bronze', 'action', false),
  ('friend_1', 'Premier ami', 'Ajoutez votre premier ami', '/images/achievements/Silver/Medals_AddFriend.webp', 'Silver', 'action', false),
  ('give_up', 'Abandonner', 'Abandonner une partie', '/images/achievements/Bronze/Medals_GiveUp.webp', 'Bronze', 'action', true),
  ('join_game', 'Rejoindre une partie', 'Rejoignez une partie', '/images/achievements/Bronze/Medals_JoinGame.webp', 'Bronze', 'action', true),
  ('level_10', 'Niveau 10', 'Atteignez le niveau 10', '/images/achievements/Bronze/Medals_Lv10.webp', 'Bronze', 'level', true),
  ('level_20', 'Niveau 20', 'Atteignez le niveau 20', '/images/achievements/Silver/Medals_Lv20.webp', 'Silver', 'level', true),
  ('level_30', 'Niveau 30', 'Atteignez le niveau 30', '/images/achievements/Silver/Medals_Lv30.webp', 'Silver', 'level', true),
  ('level_33', 'Lumière', 'Atteignez le niveau 33', '/images/achievements/Crystal/SMedals_Lv33_Text.webp', 'Crystal', 'level', true),
  ('level_40', 'Niveau 40', 'Atteignez le niveau 40', '/images/achievements/Gold/Medals_Lv40.webp', 'Gold', 'level', true),
  ('level_5', 'Niveau 5', 'Atteignez le niveau 5', '/images/achievements/Bronze/Medals_Lv5.webp', 'Bronze', 'level', true),
  ('level_50', 'Niveau 50', 'Atteignez le niveau 50', '/images/achievements/Crystal/Medals_Lv50_Text.webp', 'Crystal', 'level', true),
  ('loose_game', 'Première défaite', 'Perdez votre première partie', '/images/achievements/Bronze/Medals_LoseGame.webp', 'Bronze', 'victory', true),
  ('perfect_game', 'Partie parfaite', 'Gagnez une partie en réalisant le score maximum de 375 points', '/images/achievements/Crystal/SMedals_PerfectGame_Text.webp', 'Crystal', 'special', true),
  ('play_game', 'Première partie', 'Jouez votre première partie', '/images/achievements/Bronze/Medals_PlayGame.webp', 'Bronze', 'action', true),
  ('score_200', 'Score 200', 'Atteignez un score de 200 points', '/images/achievements/Silver/Medals_200Score.webp', 'Silver', 'score', true),
  ('score_250', 'Score 250', 'Atteignez un score de 250 points', '/images/achievements/Gold/Medals_250Score.webp', 'Gold', 'score', true),
  ('score_300', 'Score 300', 'Atteignez un score de 300 points', '/images/achievements/Crystal/Medals_300Score_Text.webp', 'Crystal', 'score', true),
  ('streak_10', 'Série de 10', 'Gagnez 10 parties consécutives', '/images/achievements/Gold/Medals_10Streak.webp', 'Gold', 'streak', true),
  ('streak_3', 'Série de 3', 'Gagnez 3 parties consécutives', '/images/achievements/Silver/Medals_3Streak.webp', 'Silver', 'streak', true),
  ('streak_5', 'Série de 5', 'Gagnez 5 parties consécutives', '/images/achievements/Silver/Medals_5Streak.webp', 'Silver', 'streak', true),
  ('top_1', 'Top 1', 'Atteignez le top 1 du leaderboard', '/images/achievements/Crystal/Medals_TOP1_Text.webp', 'Crystal', 'classement', true),
  ('top_2', 'Top 2', 'Atteignez le top 2 du leaderboard', '/images/achievements/Gold/Medals_TOP2.webp', 'Gold', 'classement', true),
  ('top_3', 'Top 3', 'Atteignez le top 3 du leaderboard', '/images/achievements/Silver/Medals_TOP3.webp', 'Silver', 'classement', true),
  ('top_5', 'Top 5', 'Atteignez le top 5 du leaderboard', '/images/achievements/Bronze/Medals_Top5.webp', 'Bronze', 'classement', true),
  ('variant_ascending', 'Variante montante', 'Jouez une partie en mode montante', '/images/achievements/Bronze/Medals_Montante.webp', 'Bronze', 'variant', true),
  ('variant_descending', 'Variante descendante', 'Jouez une partie en mode descendante', '/images/achievements/Bronze/Medals_Descendante.webp', 'Bronze', 'variant', true),
  ('win_all_in_one', 'Victoire All-in-One', 'Gagnez une partie "All-in-One"', '/images/achievements/Silver/Medals_WinAllInOne.webp', 'Silver', 'victory', false),
  ('win_ayun', 'Légat', 'Gagnez une partie contre Ayun', '/images/achievements/Crystal/SMedals_Ayun_Text.webp', 'Crystal', 'victory', true),
  ('win_game', 'Première victoire', 'Gagnez votre première partie', '/images/achievements/Silver/Medals_WinGame.webp', 'Silver', 'victory', true),
  ('yams', 'Premier Yams', 'Réalisez votre premier Yams', '/images/achievements/Gold/Medals_Yams.webp', 'Gold', 'gameplay', true),
  ('yams_1', 'Yams de 1', 'Réalisez un Yams de 1 dans la partie supérieure', '/images/achievements/Gold/Medals_Yams1.webp', 'Gold', 'gameplay', true),
  ('yams_2', 'Yams de 2', 'Réalisez un Yams de 2 dans la partie supérieure', '/images/achievements/Gold/Medals_Yams2.webp', 'Gold', 'gameplay', true),
  ('yams_3', 'Yams de 3', 'Réalisez un Yams de 3 dans la partie supérieure', '/images/achievements/Gold/Medals_Yams3.webp', 'Gold', 'gameplay', true),
  ('yams_4', 'Yams de 4', 'Réalisez un Yams de 4 dans la partie supérieure', '/images/achievements/Gold/Medals_Yams4.webp', 'Gold', 'gameplay', true),
  ('yams_5', 'Yams de 5', 'Réalisez un Yams de 5 dans la partie supérieure', '/images/achievements/Gold/Medals_Yams5.webp', 'Gold', 'gameplay', true),
  ('yams_6', 'Yams de 6', 'Réalisez un Yams de 6 dans la partie supérieure', '/images/achievements/Gold/Medals_Yams6.webp', 'Gold', 'gameplay', true),
  ('yatzhee', 'Yatzhee', 'Gagnez une partie en réalisant un Yatzhee', '/images/achievements/Crystal/Medals_Yahtzee_Text.webp', 'Crystal', 'special', false);

COMMIT;
