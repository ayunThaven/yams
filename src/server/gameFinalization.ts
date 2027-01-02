import { SupabaseClient } from '@supabase/supabase-js'

import { Achievement } from '@/types/achievement'
import { GameEndReason, GameState, PlayerGameState } from '@/types/game'

import { countYamsInScoreSheet } from '@/lib/userStats'
import { trackEvent } from '@/lib/analytics'
import { getFinalizationAchievementIds, type FinalizationAchievementContext } from './achievementRules'
import { presentAward } from './achievementPresentation'
import { confirmFinalizationVersion } from './gameRepository'

type PersistedResult = {
  game_player_id?: string
  user_id: string | null
  player_name: string
  score: number
  won: boolean
  abandoned: boolean
  yams_count: number
  yams_faces: number[]
  score_sheet: PlayerGameState['scoreSheet']
  reason?: GameEndReason
}

type AchievementContext = Pick<FinalizationAchievementContext, 'profile' | 'leaderboardRank'>
type FinalizationResponse = {
  context: Record<string, AchievementContext>
  version: number
  first_completion: boolean
}

function toPersistedResults(gameState: GameState, reason: GameEndReason): PersistedResult[] {
  const activePlayers = gameState.players.filter((player) => !player.abandoned)
  const topScore = activePlayers.length > 0
    ? Math.max(...activePlayers.map((player) => player.totalScore))
    : null

  return gameState.players.flatMap((player) => {
    if (!player.gamePlayerId && !player.userId) throw new Error('Participant canonique manquant')

    return [{
      game_player_id: player.gamePlayerId,
      user_id: player.userId ?? null,
      player_name: player.name,
      score: player.totalScore,
      won: !player.abandoned && topScore !== null && player.totalScore === topScore,
      abandoned: player.abandoned,
      yams_count: countYamsInScoreSheet(player.scoreSheet),
      yams_faces: player.yamsFaces ?? [],
      score_sheet: player.scoreSheet,
      reason,
    }]
  })
}

async function unlockAchievement(
  supabase: SupabaseClient,
  userId: string,
  achievementId: string
): Promise<Achievement | null> {
  const { data, error } = await supabase.rpc('unlock_achievement', {
    p_user_id: userId,
    p_achievement_id: achievementId,
  })

  if (error?.code === '23505') return null
  if (error) throw new Error(`Achievement ${achievementId}: ${error.message}`)
  if (data !== true) return null

  const { data: achievement } = await supabase
    .from('achievements')
    .select('*')
    .eq('id', achievementId)
    .maybeSingle()

  return achievement ? presentAward(achievement as Achievement) : null
}

async function unlockFinalizationAchievements(
  supabase: SupabaseClient,
  gameState: GameState,
  results: PersistedResult[],
  context: FinalizationResponse['context']
): Promise<Record<string, Achievement[]>> {
  const unlockedByUser: Record<string, Achievement[]> = {}

  for (const result of results) {
    const userId = result.user_id
    if (!userId) continue

    const inputs = context[userId]
    if (!inputs) throw new Error(`Missing frozen achievement inputs for ${userId}`)
    const candidateIds = getFinalizationAchievementIds({
      result,
      variant: gameState.variant,
      ...inputs,
    })

    const unlocked = await Promise.all(
      candidateIds.map((achievementId) => unlockAchievement(supabase, userId, achievementId))
    )
    unlockedByUser[userId] = unlocked.filter((achievement): achievement is Achievement => achievement !== null)
  }

  return unlockedByUser
}

export async function finalizeGame(
  supabase: SupabaseClient,
  gameState: GameState,
  reason: GameEndReason
): Promise<{ success: boolean; achievements: Record<string, Achievement[]>; error?: string }> {
  const results = toPersistedResults(gameState, reason)
  const { data, error } = await supabase.rpc('finalize_game_transition', {
    p_game_id: gameState.roomId,
    p_results: results,
    p_reason: reason,
  }).abortSignal(AbortSignal.timeout(10000))

  if (error) {
    return { success: false, achievements: {}, error: error.message }
  }

  const receipt = data as FinalizationResponse
  confirmFinalizationVersion(gameState.roomId, receipt.version)
  try {
    // Replay achievements from canonical rows even when this RPC inserted no
    // new result. An earlier attempt may have failed after the SQL commit.
    const { data: storedResults, error: readError } = await supabase
      .from('game_results')
      .select('user_id, player_name, score, won, abandoned, yams_count, yams_faces, score_sheet')
      .eq('game_id', gameState.roomId)
    if (readError) throw new Error(readError.message)
    const achievements = await unlockFinalizationAchievements(
      supabase, gameState, (storedResults ?? []) as PersistedResult[], receipt.context
    )
    if (receipt.first_completion) {
      trackEvent('game_completed', { gameId: gameState.roomId, reason })
    }
    return { success: true, achievements }
  } catch (failure) {
    return { success: false, achievements: {}, error: String(failure) }
  }
}

export async function unlockActionAchievement(
  supabase: SupabaseClient,
  userId: string,
  achievementId: string
): Promise<Achievement | null> {
  return unlockAchievement(supabase, userId, achievementId)
}
