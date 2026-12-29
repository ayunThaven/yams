-- Synthetic history only, run on the disposable post-035 fixture.
INSERT INTO public.users (id, username, xp, level, parties_jouees, parties_gagnees)
SELECT ('10000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
       'Fixture account ' || i, 140, 2, 8, 3
FROM generate_series(1,26) i;
INSERT INTO public.auth_local_users (id,email,password_hash,email_verified)
SELECT id, 'fixture-' || row_number() OVER (ORDER BY id) || '@example.invalid', 'synthetic-only', true
FROM public.users;
INSERT INTO public.email_verification_tokens (user_id,used) SELECT id,true FROM public.users;
INSERT INTO public.password_reset_tokens (user_id) SELECT id FROM public.users;
INSERT INTO public.user_achievements (user_id,achievement_id)
SELECT id, 'create_private_game' FROM public.users ORDER BY id LIMIT 7;

INSERT INTO public.games (id,owner,status,variant,players_scores)
SELECT 'H' || lpad(i::text,7,'0'), '10000000-0000-4000-8000-000000000001',
       CASE WHEN i=1 THEN 'server_interrupted' WHEN i<=83 THEN 'finished' ELSE 'waiting' END,
       (ARRAY['classic','ascending','descending'])[1+i%3],
       '[{"user_id":"10000000-0000-4000-8000-000000000001","score":52}]'::jsonb
FROM generate_series(1,115) i;
INSERT INTO public.game_players (game_id,user_id,player_name)
SELECT id, owner, 'Fixture account 1' FROM public.games WHERE status='finished';
INSERT INTO public.game_results (game_id,user_id,player_name,score,won,xp_gained,yams_faces)
SELECT game_id,user_id,player_name,52,true,30,ARRAY[5]::smallint[] FROM public.game_players;
INSERT INTO public.game_score_actions (game_id,user_id,player_name,turn_number,category,dice_values,score,total_after)
SELECT game_id,user_id,player_name,1,'ones',ARRAY[1,2,3,4,5]::smallint[],1,1 FROM public.game_players;
INSERT INTO public.game_snapshots (game_id,state,version)
SELECT id,jsonb_build_object('roomId',id,'gameStatus','waiting','players',
  jsonb_build_array(jsonb_build_object('userId',owner,'name','Fixture account 1'))),1
FROM public.games WHERE status='waiting' ORDER BY id LIMIT 22;
