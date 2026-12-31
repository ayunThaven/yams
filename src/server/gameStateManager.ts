
import type { GameState } from '../types/game'

const games = new Map<string, GameState>()
const connections = new Map<string, Map<string, { id: string; avatar?: string }>>()

export function confirmedGames() { return [...games.values()] }

export function getGameState(roomId: string): GameState | null {
  const state = games.get(roomId)
  if (!state) return null
  const bindings = connections.get(roomId)
  if (!bindings) return state
  return { ...state, players: state.players.map(player => {
    const binding = player.gamePlayerId && bindings.get(player.gamePlayerId)
    return binding ? { ...player, ...binding, avatar: binding.avatar ?? player.avatar } : player
  }) }
}

export function bindGameConnection(roomId: string, participantId: string, socketId: string, avatar?: string): void {
  const bindings = connections.get(roomId) ?? new Map()
  bindings.set(participantId, { id: socketId, avatar })
  connections.set(roomId, bindings)
}

export function restoreGameState(state: GameState): void {
  games.set(state.roomId, state)
}

export function deleteGameState(roomId: string): void {
  games.delete(roomId)
  connections.delete(roomId)
}

export function clearAllGames(): void {
  games.clear()
  connections.clear()
}
