
import type { Server } from 'socket.io'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { GameEndReason, GameState, PlayerIdentity, ScoreCategory } from '@/types/game'
import { matchesIdentity } from '@/lib/playerIdentity'
import { getCategoryLabel } from '@/lib/categoryLabels'
import { countYamsInScoreSheet } from '@/lib/userStats'
import { chooseScore, handleTimerExpired, removePlayer } from './gameManager'
import { GameRepository, type ScoreActionWrite } from './gameRepository'
import { getGameState, restoreGameState } from './gameStateManager'
import { serializeGame } from './gameTransactions'
import { clearTurnTimer, startTurnTimer, TURN_DURATION } from './timerManager'
import { finishConfirmedGame } from './gameCompletion'

export function setTurnDeadline(state: GameState): void {
  state.turnStartTime = Date.now()
  state.turnTimeLeft = TURN_DURATION
}

function prepareNextTurn(state: GameState, reason: GameEndReason): void {
  if (state.gameStatus === 'finished') {
    state.finishReason = reason
    state.finalizationPending = true
    delete state.turnStartTime
    delete state.turnTimeLeft
  } else {
    setTurnDeadline(state)
  }
}

function sameTurn(current: GameState | null, previous: GameState): boolean {
  return current?.gameStatus === 'playing' && current.turnNumber === previous.turnNumber
    && current.currentPlayerIndex === previous.currentPlayerIndex && current.turnStartTime === previous.turnStartTime
}

export function armTurnTimer(io: Server, supabase: SupabaseClient, state: GameState, deadline?: number): void {
  if (state.gameStatus !== 'playing') {
    clearTurnTimer(state.roomId)
    return
  }
  const { roomId, turnStartTime, turnTimeLeft } = state
  const expiresAt = deadline ?? (turnStartTime !== undefined && turnTimeLeft !== undefined
    ? turnStartTime + turnTimeLeft * 1000 : Date.now() + TURN_DURATION * 1000)
  startTurnTimer(roomId, () => {
    void handleTimerExpiredAndRestart(io, supabase, roomId, state).catch(error => {
      console.warn('[GAME] Score automatique en attente', roomId, error.message)
      if (sameTurn(getGameState(roomId), state)) armTurnTimer(io, supabase, state, Date.now() + 5000)
    })
  }, timeLeft => io.to(roomId).emit('turn_timer_update', timeLeft), expiresAt)
}

async function commitScore(io: Server, supabase: SupabaseClient, candidate: GameState, action: ScoreActionWrite, reason: 'completed' | 'timeout'): Promise<void> {
  const { roomId } = candidate
  prepareNextTurn(candidate, reason)
  await new GameRepository(supabase).save(candidate, { kind: 'score', action })
  restoreGameState(candidate)
  const suffix = reason === 'timeout' ? ' (afk)' : ''
  io.to(roomId).emit('system_message', `${action.playerName} a marqué ${action.score} point${action.score > 1 ? 's' : ''} en ${getCategoryLabel(action.category as ScoreCategory)}${suffix}`)
  io.to(roomId).emit('game_update', getGameState(roomId))
  armTurnTimer(io, supabase, candidate)
  if (candidate.finalizationPending) await finishConfirmedGame(io, supabase, roomId)
  else {
    if (candidate.turnNumber > action.turnNumber && reason === 'completed') {
      io.to(roomId).emit('system_message', `🎯 Début du tour ${candidate.turnNumber}`)
    }
    io.to(roomId).emit('system_message', `C'est au tour de ${candidate.players[candidate.currentPlayerIndex].name}`)
  }
}

export async function applyPlayerScore(io: Server, supabase: SupabaseClient, before: GameState, playerId: string, category: ScoreCategory): Promise<void> {
  const player = before.players[before.currentPlayerIndex]
  const candidate = structuredClone(before)
  if (!player.gamePlayerId || !chooseScore(candidate, playerId, category)) return
  const after = candidate.players[before.currentPlayerIndex]
  const diceValues = before.dice.map(die => die.value)
  await commitScore(io, supabase, candidate, {
    gamePlayerId: player.gamePlayerId, playerName: player.name, category, diceValues,
    turnNumber: before.turnNumber, score: after.scoreSheet[category]!, totalAfter: after.totalScore,
    yamsFace: diceValues.every(value => value === diceValues[0]) ? diceValues[0] : null,
  }, 'completed')
}

export async function handleTimerExpiredAndRestart(io: Server, supabase: SupabaseClient, roomId: string, scheduledTurn?: GameState): Promise<void> {
  await serializeGame(roomId, async () => {
    const before = getGameState(roomId)
    if (!before || (scheduledTurn && !sameTurn(before, scheduledTurn))) return
    const action = handleTimerExpired(structuredClone(before))
    if (!action?.gamePlayerId) return
    const { gameState, gamePlayerId, category, score, playerName, diceValues, turnNumber, totalAfter, yamsFace } = action
    await commitScore(io, supabase, gameState, { gamePlayerId, category, score, playerName, diceValues, turnNumber, totalAfter, yamsFace }, 'timeout')
  })
}

export async function applyPlayerAbandon(io: Server, supabase: SupabaseClient, before: GameState, identity: PlayerIdentity, socketId: string, recordEarlyResult = false): Promise<boolean> {
  const player = before.players.find(entry => matchesIdentity(entry, identity) && entry.id === socketId)
  const candidate = structuredClone(before)
  if (!player?.gamePlayerId || !removePlayer(candidate, player.id)) return false
  const changeTurn = candidate.gameStatus === 'finished' || before.currentPlayerIndex !== candidate.currentPlayerIndex
  if (changeTurn) prepareNextTurn(candidate, 'abandon')
  const repository = new GameRepository(supabase)
  if (candidate.finalizationPending || !recordEarlyResult) await repository.save(candidate)
  else await repository.save(candidate, { kind: 'abandon', action: {
    gamePlayerId: player.gamePlayerId, playerName: player.name, score: player.totalScore, scoreSheet: player.scoreSheet,
    yamsCount: countYamsInScoreSheet(player.scoreSheet), yamsFaces: player.yamsFaces ?? [],
  } })
  restoreGameState(candidate)
  if (changeTurn) armTurnTimer(io, supabase, candidate)
  return true
}
