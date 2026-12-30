
import type { Server } from 'socket.io'
import type { SupabaseClient } from '@supabase/supabase-js'
import { finalizeGame } from './gameFinalization'
import { GameRepository } from './gameRepository'
import { getGameState, restoreGameState } from './gameStateManager'
import { serializeGame } from './gameTransactions'
import { clearTurnTimer } from './timerManager'

const pending = new Map<string, number>()

export function pendingGameFinalizations(): string[] {
  return [...pending.keys()]
}

export async function finishConfirmedGame(io: Server, supabase: SupabaseClient, roomId: string): Promise<void> {
  const state = getGameState(roomId)
  if (!state?.finalizationPending || !state.finishReason) return
  clearTurnTimer(roomId)
  const reason = state.finishReason
  try {
    const result = await finalizeGame(supabase, state, reason)
    if (!result.success) throw new Error(result.error)
    const completed = { ...state, finalizationPending: false }
    await new GameRepository(supabase).save(completed, { kind: 'finalization_complete' })
    restoreGameState(completed)
    for (const player of getGameState(roomId)?.players ?? []) {
      const awards = player.userId && result.achievements[player.userId]
      if (awards && awards.length) io.to(player.id).emit('achievements_unlocked', awards)
    }
    const active = state.players.filter(player => !player.abandoned)
    const bestScore = Math.max(...active.map(player => player.totalScore))
    const winners = active.filter(player => player.totalScore === bestScore)
    const message = reason === 'abandon' ? `${state.winner ?? 'Un joueur'} remporte la partie par abandon !`
      : winners.length > 1 ? `Égalité entre ${state.winner} !` : `${state.winner} remporte la partie !`
    io.to(roomId).emit('game_ended', { winner: state.winner, reason, message })
    pending.delete(roomId)
  } catch (error) {
    console.warn('[GAME] Finalisation à reprendre', roomId, reason, error instanceof Error ? error.message : 'Erreur inconnue')
    const delay = Math.min((pending.get(roomId) ?? 2500) * 2, 60000)
    pending.set(roomId, delay)
    setTimeout(() => resumeGameFinalization(io, supabase, roomId), delay).unref()
  }
}

export function resumeGameFinalization(io: Server, supabase: SupabaseClient, roomId: string): void {
  if (!getGameState(roomId)?.finalizationPending) return
  if (!pending.has(roomId)) pending.set(roomId, 2500)
  void serializeGame(roomId, () => finishConfirmedGame(io, supabase, roomId)).catch(error => {
    console.warn('[GAME] Finalisation en attente de réconciliation', roomId, error.message)
    const delay = Math.min((pending.get(roomId) ?? 2500) * 2, 60000)
    pending.set(roomId, delay)
    setTimeout(() => resumeGameFinalization(io, supabase, roomId), delay).unref()
  })
}
