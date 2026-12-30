
import type { Socket, Server } from 'socket.io'
import { bindGameConnection, getGameState } from './gameStateManager'
import { cancelDisconnectTimer } from './socketDisconnectHandlers'
import { matchesIdentity } from '@/lib/playerIdentity'
import type { PlayerIdentity } from '@/types/game'

export function handlePlayerReconnection(
  io: Server, socket: Socket, roomId: string, identity: PlayerIdentity, playerName: string, avatar?: string
): void {
  const player = getGameState(roomId)?.players.find(entry => matchesIdentity(entry, identity))
  if (!player?.gamePlayerId) return
  bindGameConnection(roomId, player.gamePlayerId, socket.id, avatar)
  cancelDisconnectTimer(roomId, identity)

  const confirmed = getGameState(roomId)!
  socket.emit('game_started', confirmed)
  io.to(roomId).emit('game_update', confirmed)
  if (confirmed.gameStatus === 'finished') {
    if (!confirmed.finalizationPending && confirmed.finishReason) {
      socket.emit('game_ended', { winner: confirmed.winner, reason: confirmed.finishReason })
    }
    return
  }
  socket.to(roomId).emit('system_message', `${playerName} s'est reconnecté${player.abandoned ? ' (spectateur)' : ''}`)
  if (!player.abandoned && matchesIdentity(confirmed.players[confirmed.currentPlayerIndex], identity)) {
    io.to(roomId).emit('system_message', `C'est au tour de ${playerName}`)
  }
}
