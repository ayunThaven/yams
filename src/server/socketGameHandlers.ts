import { getSocketPlayerIdentity } from './playerIdentity'
import { isGameOwner } from '@/lib/playerIdentity'
import type { Server, Socket } from 'socket.io'
import type { SupabaseClient } from '@supabase/supabase-js'
import { rollDice, toggleDieLock } from './gameManager'
import { getGameState, restoreGameState } from './gameStateManager'
import { GameRepository } from './gameRepository'
import { serializeGame } from './gameTransactions'
import { applyPlayerAbandon, applyPlayerScore } from './timerUtils'
import { finishConfirmedGame } from './gameCompletion'
import { isScoreCategory, isValidDieIndex, isValidRoomId } from './socketValidation'

export function setupGameHandlers(
  io: Server,
  socket: Socket,
  supabase: SupabaseClient
) {
  function mutate(roomId: string, operation: () => Promise<void>) {
    return serializeGame(roomId, async () => {
      if (!socket.connected || !getSocketPlayerIdentity(socket) || !socket.rooms.has(roomId)) {
        socket.emit('error', { message: 'Accès à la partie refusé.' })
        return
      }
      await operation()
    }).catch(error => {
      console.warn('[GAME] Action non confirmée', roomId, error.message)
      socket.emit('error', { message: 'Impossible de sauvegarder la partie.' })
    })
  }

  socket.on('roll_dice', (roomId: string) => {
    if (!isValidRoomId(roomId)) {
      socket.emit('error', { message: 'Identifiant de partie invalide.' })
      return
    }
    return mutate(roomId, async () => {
      const confirmed = getGameState(roomId)
      const candidate = confirmed && rollDice(structuredClone(confirmed), socket.id)
      if (!candidate) return
      await new GameRepository(supabase).save(candidate)
      restoreGameState(candidate)
      io.to(roomId).emit('dice_rolled')
      io.to(roomId).emit('game_update', getGameState(roomId))
    })
  })

  socket.on('toggle_die_lock', (payload: { roomId: string; dieIndex: number }) => {
    const { roomId, dieIndex } = payload ?? {}
    if (!isValidRoomId(roomId) || !isValidDieIndex(dieIndex)) {
      socket.emit('error', { message: 'Action de jeu invalide.' })
      return
    }
    return mutate(roomId, async () => {
      const confirmed = getGameState(roomId)
      const candidate = confirmed && toggleDieLock(structuredClone(confirmed), socket.id, dieIndex)
      if (!candidate) return
      await new GameRepository(supabase).save(candidate)
      restoreGameState(candidate)
      io.to(roomId).emit('game_update', getGameState(roomId))
    })
  })

  socket.on('choose_score', (payload: { roomId: string; category: unknown }) => {
    const { roomId, category } = payload ?? {}
    if (!isValidRoomId(roomId) || !isScoreCategory(category)) {
      socket.emit('error', { message: 'Action de jeu invalide.' })
      return
    }
    return mutate(roomId, async () => {
      const confirmed = getGameState(roomId)
      if (confirmed) await applyPlayerScore(io, supabase, confirmed, socket.id, category)
    })
  })

  socket.on('abandon_game', (roomId: string) => {
    if (!isValidRoomId(roomId)) {
      socket.emit('error', { message: 'Identifiant de partie invalide.' })
      return
    }
    return mutate(roomId, async () => {
      const confirmed = getGameState(roomId)
      const identity = getSocketPlayerIdentity(socket)
      if (!confirmed || !identity || !await applyPlayerAbandon(io, supabase, confirmed, identity, socket.id)) return
      socket.data.voluntaryAbandon = true
      await socket.leave(roomId)
      io.to(roomId).emit('system_message', `${socket.data.playerName || 'Un joueur'} a abandonné la partie`)
      io.to(roomId).emit('game_update', getGameState(roomId))
      await finishConfirmedGame(io, supabase, roomId)
    })
  })

  /**
   * Gestion de la création d'une nouvelle partie (rematch)
   */
  socket.on(
    'rematch_created',
    async (payload: { oldRoomId: string; newRoomId: string; hostName?: string }) => {
      const { oldRoomId, newRoomId } = payload ?? {}
      if (!isValidRoomId(oldRoomId) || !isValidRoomId(newRoomId)) {
        socket.emit('error', { message: 'Identifiant de partie invalide.' })
        return
      }
      if (!getSocketPlayerIdentity(socket) || !socket.rooms.has(oldRoomId)) {
        socket.emit('error', { message: 'Accès à la partie refusé.' })
        return
      }

      const { data: games, error } = await supabase.from('games').select('id, owner, guest_owner_session_id, status, visibility, match_type').in('id', [oldRoomId, newRoomId])
      const identity = getSocketPlayerIdentity(socket)!
      const oldGame = games?.find(g => g.id === oldRoomId)
      const newGame = games?.find(g => g.id === newRoomId)
      if (error || !oldGame || !newGame || oldGame.status !== 'finished' || newGame.status !== 'waiting' || newGame.visibility !== 'PRIVATE' || newGame.match_type !== 'CASUAL' || !isGameOwner(oldGame, identity) || !isGameOwner(newGame, identity)) return
      const hostName = socket.data.playerName || 'Hôte'

      // Notifier tous les joueurs de l'ancienne room qu'une nouvelle partie est disponible
      socket.to(oldRoomId).emit('rematch_available', {
        newRoomId,
        hostName,
      })
    }
  )

  /**
   * Gestion du départ de l'hôte d'une partie terminée
   * Redirige automatiquement tous les autres joueurs vers le dashboard
   */
  socket.on('host_leaving_finished_game', async (roomId: string) => {
    if (!isValidRoomId(roomId)) {
      socket.emit('error', { message: 'Identifiant de partie invalide.' })
      return
    }
    if (!getSocketPlayerIdentity(socket) || !socket.rooms.has(roomId)) {
      socket.emit('error', { message: 'Accès à la partie refusé.' })
      return
    }

    const { data: game } = await supabase
      .from('games')
      .select('owner, guest_owner_session_id, status')
      .eq('id', roomId)
      .maybeSingle()

    if (!game || !isGameOwner(game, getSocketPlayerIdentity(socket)!) || game.status !== 'finished') {
      socket.emit('error', { message: 'Action réservée à l\'hôte de la partie terminée.' })
      return
    }

    // Notifier tous les autres joueurs de retourner au dashboard
    socket.to(roomId).emit('host_left_finished_game', {
      message: 'L\'hôte a quitté la partie. Redirection vers le dashboard...'
    })
  })
}

