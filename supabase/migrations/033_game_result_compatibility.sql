-- Restore the result contract used by the current v1 server after 032.
-- Backfill only the new fields with the historical defaults from main.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $check$
BEGIN
  IF current_user <> 'postgres'
     OR has_table_privilege('anon','public.game_results','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('authenticated','public.game_results','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.game_results'::regclass)
     OR has_function_privilege('service_role','public.update_user_stats(uuid,integer,boolean,boolean,integer)','EXECUTE')
  THEN RAISE EXCEPTION 'Apply 032 before restoring the v1 result contract'; END IF;
END
$check$;

ALTER TABLE public.game_results ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT 'completed';
ALTER TABLE public.game_results ADD COLUMN IF NOT EXISTS yams_faces smallint[] NOT NULL DEFAULT '{}';

DO $constraint$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.game_results'::regclass
                 AND conname='game_results_reason_check')
  THEN
    ALTER TABLE public.game_results ADD CONSTRAINT game_results_reason_check
      CHECK (reason IN ('completed','abandon','timeout','server_interrupted')) NOT VALID;
  END IF;
END
$constraint$;
ALTER TABLE public.game_results VALIDATE CONSTRAINT game_results_reason_check;

CREATE OR REPLACE FUNCTION public.record_canonical_game_result(
  p_game_id TEXT,
  p_user_id UUID,
  p_player_name TEXT,
  p_score INTEGER,
  p_won BOOLEAN,
  p_abandoned BOOLEAN,
  p_yams_count INTEGER,
  p_yams_faces SMALLINT[],
  p_xp_gained INTEGER,
  p_score_sheet JSONB,
  p_reason TEXT
)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_inserted UUID;
BEGIN
  INSERT INTO public.game_results(game_id,user_id,player_name,score,won,abandoned,yams_count,yams_faces,xp_gained,score_sheet,reason)
  VALUES (p_game_id,p_user_id,p_player_name,p_score,p_won,p_abandoned,p_yams_count,COALESCE(p_yams_faces,'{}'),p_xp_gained,COALESCE(p_score_sheet,'{}'),p_reason)
  ON CONFLICT (game_id,user_id) DO NOTHING RETURNING user_id INTO v_inserted;
  IF v_inserted IS NULL THEN RETURN FALSE; END IF;
  PERFORM public.update_user_stats(p_user_id,p_score,p_won,p_abandoned,p_yams_count,p_xp_gained);
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.record_canonical_game_result(TEXT,UUID,TEXT,INTEGER,BOOLEAN,BOOLEAN,INTEGER,SMALLINT[],INTEGER,JSONB,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_canonical_game_result(TEXT,UUID,TEXT,INTEGER,BOOLEAN,BOOLEAN,INTEGER,SMALLINT[],INTEGER,JSONB,TEXT) TO service_role;
COMMIT;
