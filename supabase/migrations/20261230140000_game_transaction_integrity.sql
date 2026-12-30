
BEGIN;

-- Serialize the game row before touching its snapshot or result rows. The
-- original RPCs remain available for the qualified historical contracts.
CREATE FUNCTION public.commit_game_transition(
  p_game_id text, p_state jsonb, p_expected_version integer, p_turn_expires_at timestamptz,
  p_kind text, p_action jsonb
) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text;
  v_version integer;
  v_player record;
  v_level integer;
BEGIN
  SELECT status INTO v_status FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'game missing'; END IF;
  SELECT version INTO v_version FROM public.game_snapshots WHERE game_id = p_game_id;
  IF p_kind = 'finalization_complete' AND v_status = 'finished' AND EXISTS (
    SELECT FROM public.game_snapshots WHERE game_id = p_game_id
      AND state->>'finalizationPending' = 'false' AND state->>'finishReason' = p_state->>'finishReason'
  ) THEN RETURN v_version; END IF;
  IF COALESCE(v_version, 0) <> p_expected_version THEN
    RAISE EXCEPTION 'snapshot version conflict' USING ERRCODE = 'PT409';
  END IF;
  IF p_kind = 'start' THEN
    IF v_status <> 'waiting' THEN RAISE EXCEPTION 'game already started'; END IF;
    UPDATE public.games SET status = 'in_progress' WHERE id = p_game_id;
  ELSIF p_kind = 'score' THEN
    IF v_status <> 'in_progress' THEN RAISE EXCEPTION 'game is not in progress'; END IF;
    IF EXISTS (SELECT FROM public.game_score_actions
      WHERE game_player_id = (p_action->>'gamePlayerId')::uuid AND category = p_action->>'category') THEN
      RAISE EXCEPTION 'score already recorded' USING ERRCODE = '23505';
    END IF;
    RETURN public.record_player_score_action_and_snapshot(
      p_game_id, (p_action->>'gamePlayerId')::uuid, p_action->>'playerName',
      (p_action->>'turnNumber')::integer, p_action->>'category',
      ARRAY(SELECT value::smallint FROM jsonb_array_elements_text(p_action->'diceValues')),
      (p_action->>'score')::integer, (p_action->>'totalAfter')::integer,
      (p_action->>'yamsFace')::smallint, p_state, p_expected_version, p_turn_expires_at);
  ELSIF p_kind = 'abandon' THEN
    IF v_status <> 'in_progress' THEN RAISE EXCEPTION 'game is not in progress'; END IF;
    SELECT id, user_id INTO v_player FROM public.game_players
      WHERE game_id = p_game_id AND id = (p_action->>'gamePlayerId')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'participant missing'; END IF;
    IF v_player.user_id IS NOT NULL THEN
      SELECT COALESCE(level, 1) INTO v_level FROM public.users WHERE id = v_player.user_id FOR UPDATE;
    END IF;
    PERFORM public.record_player_game_result(p_game_id, v_player.id, p_action->>'playerName',
      (p_action->>'score')::integer, false, true, (p_action->>'yamsCount')::integer,
      ARRAY(SELECT value::smallint FROM jsonb_array_elements_text(p_action->'yamsFaces')),
      -10 * COALESCE(v_level, 0), p_action->'scoreSheet', 'abandon');
  ELSIF p_kind = 'finalization_complete' THEN
    IF v_status <> 'finished' THEN RAISE EXCEPTION 'results not finalized'; END IF;
    SELECT p_state || jsonb_build_object('achievementContext', state->'achievementContext')
      INTO p_state FROM public.game_snapshots WHERE game_id = p_game_id;
  ELSIF p_kind IS DISTINCT FROM 'snapshot' OR v_status <> 'in_progress' THEN
    RAISE EXCEPTION 'invalid snapshot transition';
  END IF;
  RETURN public.save_game_snapshot(p_game_id, p_state, p_expected_version, p_turn_expires_at);
END;
$$;

-- After a lost reply, advancing an unchanged version fences a late request.
-- A pending or concurrent transaction using the same game lock resolves first.
CREATE FUNCTION public.reconcile_game_transition(p_game_id text, p_expected_version integer, p_mutation_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_snapshot public.game_snapshots;
BEGIN
  PERFORM 1 FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'game missing'; END IF;
  SELECT * INTO v_snapshot FROM public.game_snapshots WHERE game_id = p_game_id FOR UPDATE;
  IF NOT FOUND AND p_expected_version = 0 THEN
    INSERT INTO public.game_snapshots (game_id, state)
    VALUES (p_game_id, jsonb_build_object('roomId', p_game_id, 'gameStatus', 'waiting', 'players', '[]'::jsonb, 'rejectedMutationId', p_mutation_id))
    RETURNING * INTO v_snapshot;
    RETURN jsonb_build_object('fenced', true, 'version', v_snapshot.version);
  END IF;
  IF v_snapshot.state->>'rejectedMutationId' = p_mutation_id::text THEN
    RETURN jsonb_build_object('fenced', true, 'version', v_snapshot.version);
  END IF;
  IF v_snapshot.version = p_expected_version THEN
    UPDATE public.game_snapshots SET version = version + 1,
      state = state || jsonb_build_object('rejectedMutationId', p_mutation_id) WHERE game_id = p_game_id
      RETURNING * INTO v_snapshot;
    RETURN jsonb_build_object('fenced', true, 'version', v_snapshot.version);
  END IF;
  RETURN jsonb_build_object('fenced', false, 'version', v_snapshot.version, 'state', v_snapshot.state);
END;
$$;

-- Freeze the achievement inputs with the result transaction. A later game
-- can change streaks or ranks before a lost reply is retried.
CREATE FUNCTION public.finalize_game_transition(p_game_id text, p_results jsonb, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_snapshot public.game_snapshots;
  v_result jsonb;
  v_context jsonb;
BEGIN
  PERFORM 1 FROM public.games WHERE id = p_game_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'game missing'; END IF;
  SELECT * INTO v_snapshot FROM public.game_snapshots WHERE game_id = p_game_id FOR UPDATE;
  IF NOT FOUND OR p_reason IS NULL OR v_snapshot.state->>'gameStatus' IS DISTINCT FROM 'finished'
     OR (v_snapshot.state->>'finishReason') IS DISTINCT FROM p_reason THEN
    RAISE EXCEPTION 'missing confirmed finalization intent';
  END IF;
  IF v_snapshot.state->'achievementContext' IS NOT NULL THEN
    RETURN jsonb_build_object('context', v_snapshot.state->'achievementContext',
      'version', v_snapshot.version, 'first_completion', false);
  END IF;
  v_result := public.finalize_game(p_game_id, p_results);
  SELECT COALESCE(jsonb_object_agg(u.id::text, jsonb_build_object(
    'profile', jsonb_build_object('level', u.level, 'parties_jouees', u.parties_jouees,
      'parties_gagnees', u.parties_gagnees, 'serie_victoires_actuelle', u.serie_victoires_actuelle),
    'leaderboardRank', (SELECT position FROM (
      SELECT id, row_number() OVER (ORDER BY taux_victoire DESC, serie_victoires_actuelle DESC,
        parties_gagnees DESC, nombre_yams_realises DESC, id) AS position
      FROM public.leaderboard WHERE parties_jouees >= 5
    ) ranked WHERE ranked.id = u.id AND position <= 5)
  )), '{}'::jsonb) INTO v_context
  FROM public.users u WHERE EXISTS (
    SELECT FROM public.game_results r WHERE r.game_id = p_game_id AND r.user_id = u.id
  );
  UPDATE public.game_snapshots SET state = state || jsonb_build_object('achievementContext', v_context),
    version = version + 1, updated_at = NOW()
    WHERE game_id = p_game_id RETURNING * INTO v_snapshot;
  RETURN v_result || jsonb_build_object('context', v_context, 'version', v_snapshot.version);
END;
$$;

REVOKE ALL ON FUNCTION public.commit_game_transition(text,jsonb,integer,timestamptz,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.reconcile_game_transition(text,integer,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.finalize_game_transition(text,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.commit_game_transition(text,jsonb,integer,timestamptz,text,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_game_transition(text,integer,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_game_transition(text,jsonb,text) TO service_role;

COMMIT;
