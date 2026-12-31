BEGIN;

CREATE TABLE public.game_operation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL CHECK (mode IN ('OPEN','DRAINING','MAINTENANCE')),
  revision bigint NOT NULL DEFAULT 0,
  installed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO public.game_operation(mode) VALUES ('MAINTENANCE');
ALTER TABLE public.game_operation ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.game_operation FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, UPDATE(mode,revision,changed_at) ON public.game_operation TO service_role;

-- Compatible shared locks last until COMMIT. The operator takes the
-- conflicting lock before its final inventory, including late HTTP writes.
CREATE FUNCTION public.guard_game_operation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE current_mode text;
BEGIN
  SELECT mode INTO STRICT current_mode FROM public.game_operation WHERE singleton FOR SHARE;
  IF current_mode = 'MAINTENANCE' THEN
    RAISE EXCEPTION 'Maintenance en cours.' USING ERRCODE='PT503';
  END IF;
  IF current_mode = 'DRAINING' THEN
    IF TG_TABLE_NAME = 'games' THEN
      IF TG_OP = 'INSERT' OR OLD.status = 'waiting' THEN
        RAISE EXCEPTION 'Nouvelles parties temporairement indisponibles.' USING ERRCODE='PT503';
      END IF;
    ELSIF TG_TABLE_NAME = 'game_players' AND TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'Admissions suspendues.' USING ERRCODE='PT503';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_game_operation() FROM PUBLIC, anon, authenticated, service_role;
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['games','game_players','game_snapshots','game_score_actions',
    'game_results','users','user_achievements','auth_local_users','auth_rate_limits',
    'password_reset_tokens','email_verification_tokens','guest_sessions'] LOOP
    EXECUTE format('CREATE TRIGGER operation_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION public.guard_game_operation()', relation);
  END LOOP;
END $$;

CREATE FUNCTION public.control_game_operation(p_revision bigint, p_target text, p_memory jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  gate public.game_operation;
  active_count integer;
  pending_count integer;
  invalid_count integer;
  divergent_count integer;
  blocked boolean;
BEGIN
  IF p_target IS NULL THEN
    SELECT * INTO STRICT gate FROM public.game_operation WHERE singleton;
  ELSE
    SELECT * INTO STRICT gate FROM public.game_operation WHERE singleton FOR UPDATE;
    IF gate.revision IS DISTINCT FROM p_revision OR NOT (
      (gate.mode='OPEN' AND p_target='DRAINING') OR
      (gate.mode='DRAINING' AND p_target IN ('MAINTENANCE','OPEN')) OR
      (gate.mode='MAINTENANCE' AND p_target='OPEN')
    ) THEN RAISE EXCEPTION 'transition conflict' USING ERRCODE='PT409'; END IF;
  END IF;

  IF p_target IS NULL OR gate.mode='MAINTENANCE' OR p_target='MAINTENANCE' THEN
    SELECT count(*) INTO active_count FROM public.games WHERE status='in_progress';
    SELECT count(*) INTO pending_count FROM public.game_snapshots WHERE state->>'finalizationPending'='true';
    SELECT count(*) INTO divergent_count FROM jsonb_each(p_memory) m
      LEFT JOIN public.game_snapshots s ON s.game_id=m.key
      WHERE s.version IS DISTINCT FROM (m.value->>'version')::integer OR
        (s.state - 'mutationId' - 'rejectedMutationId' - 'achievementContext') IS DISTINCT FROM m.value->'state';
    -- Only V2 games carry a mutation UUID. Legacy result rows are immutable here.
    SELECT count(*) INTO invalid_count FROM public.game_snapshots s
    RIGHT JOIN public.games g ON g.id=s.game_id
    WHERE (s.state ? 'mutationId' OR EXISTS (SELECT FROM public.game_results recent
      WHERE recent.game_id=g.id AND recent.finalized_at >= gate.installed_at)) AND (
      s.game_id IS NULL OR s.state->>'roomId' IS DISTINCT FROM g.id OR
      (g.status='finished' AND (s.state->>'gameStatus' IS DISTINCT FROM 'finished'
        OR s.state->>'finalizationPending' IS DISTINCT FROM 'false'
        OR jsonb_array_length(s.state->'players') IS DISTINCT FROM
          (SELECT count(*) FROM public.game_results r WHERE r.game_id=g.id)))
      OR (g.status <> 'finished' AND g.status <> 'in_progress')
      OR EXISTS (
        SELECT FROM jsonb_array_elements(s.state->'players') p
        LEFT JOIN public.game_results r ON r.game_id=g.id AND r.game_player_id=(p->>'gamePlayerId')::uuid
        WHERE (g.status='finished' AND (r.score IS DISTINCT FROM (p->>'totalScore')::integer
          OR r.user_id IS DISTINCT FROM (p->>'userId')::uuid
          OR (NOT r.abandoned AND r.reason IS DISTINCT FROM s.state->>'finishReason')
          OR r.score_sheet IS DISTINCT FROM p->'scoreSheet' OR (r.user_id IS NULL AND r.xp_gained<>0)))
        OR EXISTS (
          SELECT FROM jsonb_each(p->'scoreSheet') c
          WHERE c.value <> 'null'::jsonb AND NOT EXISTS (
            SELECT FROM public.game_score_actions a WHERE a.game_id=g.id
              AND a.game_player_id=(p->>'gamePlayerId')::uuid AND a.category=c.key AND to_jsonb(a.score)=c.value))
      ) OR EXISTS (
        SELECT FROM public.game_score_actions a WHERE a.game_id=g.id AND NOT EXISTS (
          SELECT FROM jsonb_array_elements(s.state->'players') p
          WHERE p->>'gamePlayerId'=a.game_player_id::text AND p->'scoreSheet'->a.category=to_jsonb(a.score)))
    );
  END IF;
  blocked := coalesce(active_count+pending_count+invalid_count+divergent_count,0)>0;
  IF p_target IS NOT NULL AND NOT blocked THEN
    UPDATE public.game_operation SET mode=p_target, revision=revision+1, changed_at=clock_timestamp()
      WHERE singleton RETURNING * INTO gate;
  END IF;
  RETURN to_jsonb(gate) || jsonb_build_object('active',active_count,'pending',pending_count,
    'invalid',invalid_count,'divergent',divergent_count,'blocked',blocked);
END $$;
REVOKE ALL ON FUNCTION public.control_game_operation(bigint,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.control_game_operation(bigint,text,jsonb) TO service_role;
COMMIT;
