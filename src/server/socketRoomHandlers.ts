/**
 * Gestionnaires d'événements Socket.IO pour les rooms (salle d'attente)
 * Gère join_room, leave_room, start_game
 */

import { getIdentityKey, getPlayerIdentity, isGameOwner, matchesIdentity } from '@/lib/playerIdentity'
import { getSocketPlayerIdentity, ensureGamePlayer } from './playerIdentity'
import { canPlayMatchType } from './ratingService'
import { admissionTicket, trackRoom, unavailable } from './admissions'
import { trackEvent } from '@/lib/analytics'
import { Server, Socket } from 'socket.io'
import { SupabaseClient } from '@supabase/supabase-js'
import { createGameState } from './gameManager'
import { armTurnTimer, setTurnDeadline } from './timerUtils'
import { GameRepository } from './gameRepository'
import { getGameState, restoreGameState } from './gameStateManager'
import { serializeGame } from './gameTransactions'
import { verifyGameExists, verifyNotAlreadyInWaitingRoom, verifyCanReconnectToGame, fetchUserAvatar } from './roomSecurityHelpers'
import { handlePlayerReconnection } from './roomReconnectionHelpers'
import { isValidRoomId } from './socketValidation'
import { unlockActionAchievement } from './gameFinalization'

type Player = { id: string; name: string; userId?: string; guestSessionId?: string; gamePlayerId?: string; isHost?: boolean; avatar?: string; ready?: boolean }
type RoomState = { started: boolean }

export function countdownCount() { return countdownTimers.size }
export function cancelCountdowns(io: Server) {
  for (const [id, timer] of countdownTimers) {
    clearInterval(timer)
    io.to(id).emit('countdown_cancelled')
  }
  countdownTimers.clear()
}

const joinQueues = new Map<string, Promise<void>>()

const countdownTimers = new Map<string, NodeJS.Timeout>()

/**
 * Récupère les joueurs dans une room
 */
function getPlayersInRoom(io: Server, roomId: string): Player[] {
  const room = io.sockets.adapter.rooms.get(roomId)
  const socketsInRoom = room ? Array.from(room) : []

  return socketsInRoom.map((socketId) => {
    const s = io.sockets.sockets.get(socketId)
    return {
      id: socketId,
      name: s?.data?.playerName || 'Unknown',
      userId: s?.data?.userId || undefined,
      guestSessionId: s?.data.guestSessionId,
      gamePlayerId: s?.data.memberships?.[roomId]?.gamePlayerId,
      isHost: s?.data.memberships?.[roomId]?.isHost,
      avatar: s?.data?.avatar || undefined,
      ready: s?.data.memberships?.[roomId]?.ready || false,
    }
  })
}

function isRoomMember(socket: Socket, roomId: string): boolean {
  return socket.rooms.has(roomId)
}

/**
 * Configure les gestionnaires d'événements pour les rooms
 */
export function setupRoomHandlers(
  io: Server,
  socket: Socket,
  roomStates: Map<string, RoomState>,
  supabase: SupabaseClient
) {
  /**
   * Lance réellement la partie après le compte à rebours
   */
  async function startGame(roomId: string, admitted: () => boolean) {
    await serializeGame(roomId, async () => {
      if (roomStates.get(roomId)?.started) return
      const { data, error } = await supabase.from('games').select('variant,status').eq('id', roomId).single()
      if (error || data?.status !== 'waiting') throw new Error('Partie indisponible.')
      const players = getPlayersInRoom(io, roomId)
      if (players.length < 2 || !players.some(p => p.isHost) || players.some(p => !p.gamePlayerId || (!p.isHost && !p.ready))) return
      if (!admitted()) { io.to(roomId).emit('countdown_cancelled'); return }
      const candidate = createGameState(roomId, players, data.variant || 'classic')
      setTurnDeadline(candidate)
      await new GameRepository(supabase).save(candidate, { kind: 'start' })
      restoreGameState(candidate)
      roomStates.set(roomId, { started: true })
      trackEvent('game_started', { gameId: roomId, playerCount: players.length })
      io.to(roomId).emit('game_started', getGameState(roomId))
      io.to(roomId).emit('system_message', '🎯 Début du tour 1')
      io.to(roomId).emit('system_message', `C'est au tour de ${candidate.players[0].name}`)
      armTurnTimer(io, supabase, candidate)
    })
  }

  /**
   * Rejoindre une room
   */
  async function joinRoom(roomId: string, admitted: () => boolean) {
    if (!isValidRoomId(roomId)) {
      socket.emit('error', { message: 'Identifiant de partie invalide.' })
      return
    }
    // Vérifier que l'utilisateur est authentifié
    if (!getSocketPlayerIdentity(socket)) {
      socket.emit('error', { message: 'Non authentifié' })
      return
    }

    // SÉCURITÉ : Vérifier que la partie existe dans la base de données
    const gameExists = await verifyGameExists(supabase, roomId, socket)
    if (!gameExists) return

    // Utiliser le username authentifié
    const playerName = socket.data.playerName || 'Joueur'
    socket.data.playerName = playerName

    // Récupérer l'avatar de l'utilisateur depuis la base de données
    const userId = socket.data.userId
    const identity = getSocketPlayerIdentity(socket)!
    if (userId) {
      socket.data.avatar = await fetchUserAvatar(supabase, userId)
    }

    // Vérifier si la partie est déjà en cours
    // Vérifier d'abord dans roomStates, puis dans la base de données si nécessaire
    const roomState = roomStates.get(roomId)
    let isGameStarted = roomState?.started || false
    
    // Si roomState n'existe pas, vérifier le statut dans la base de données
    if (!roomState) {
      try {
        const { data: gameData, error: statusError } = await supabase
          .from('games')
          .select('status')
          .eq('id', roomId)
          .single()
        
        if (statusError || !gameData) { socket.emit('error', { message: 'Partie indisponible.' }); return }
        if (gameData) {
          // La partie est en cours ou terminée si le statut n'est pas 'waiting'
          isGameStarted = gameData.status !== 'waiting'
        }
      } catch (err) {
        console.error('[ROOM] Erreur vérification statut partie:', err)
        socket.emit('error', { message: 'Partie indisponible.' }); return
      }
    }

    // SÉCURITÉ : Vérifier avant de rejoindre la room
    if (!isGameStarted) {
      if (!admitted()) { socket.emit('error', { message: unavailable }); return }
      // Partie pas encore démarrée : vérifier que l'utilisateur n'est pas déjà dans la waiting room
      const canJoin = verifyNotAlreadyInWaitingRoom(io, roomId, identity, socket.id, socket, getPlayersInRoom)
      if (!canJoin) return
      
      // Vérifier la capacité AVANT de rejoindre pour éviter de compter le socket actuel
      try {
        const { data: gameData, error: capacityError } = await supabase
          .from('games')
          .select('max_players, owner, guest_owner_session_id')
          .eq('id', roomId)
          .single()

        if (capacityError || !gameData) { socket.emit('error', { message: 'Partie indisponible.' }); return }
        if (gameData && gameData.max_players) {
          const maxPlayers = gameData.max_players
          
          // Récupérer les joueurs dans la room AVANT de rejoindre
          const playersBeforeJoin = getPlayersInRoom(io, roomId)
          
          // Count persistent participants across both kinds of identity.
          const uniqueUserIds = new Set(playersBeforeJoin.flatMap(player => {
            const id = getPlayerIdentity(player)
            return id ? [getIdentityKey(id)] : []
          }))
          const isCurrentUserAlreadyInRoom = uniqueUserIds.has(getIdentityKey(identity))
          if (!isCurrentUserAlreadyInRoom && uniqueUserIds.size >= maxPlayers) {
            socket.emit('error', { message: `La partie est complète (${maxPlayers} joueurs maximum).` })
            return
          }
        }
      } catch (err) {
        console.error('[ROOM] Erreur vérification max_players:', err)
        socket.emit('error', { message: 'Partie indisponible.' }); return
      }
    } else {
      if (!getGameState(roomId)) {
        const stored = await new GameRepository(supabase).load(roomId)
        if (stored) {
          restoreGameState(stored)
          roomStates.set(roomId, { started: true })
        }
      }
      // Partie en cours : vérifier que l'utilisateur fait partie de cette partie (reconnexion légitime)
      const canReconnect = verifyCanReconnectToGame(roomId, identity, socket)
      if (!canReconnect) return
    }

    try {
      const { data: game, error } = await supabase.from('games').select('owner, guest_owner_session_id, match_type, visibility').eq('id', roomId).single()
      if (error || !game || !canPlayMatchType(identity, game.match_type) || game.match_type !== 'CASUAL' || game.visibility !== 'PRIVATE') {
        socket.emit('error', { message: 'Cette partie privée Casual est inaccessible.' })
        return
      }
      const others = getPlayersInRoom(io, roomId)
      if (!isGameStarted && identity.kind === 'GUEST' && others.some(p => p.guestSessionId && p.guestSessionId !== identity.guestSessionId && p.name.normalize('NFC') === playerName.normalize('NFC'))) {
        socket.emit('error', { message: 'Ce pseudo invité est déjà utilisé dans ce lobby. Changez de pseudo depuis Jouer.' })
        return
      }
      if (!isGameStarted && !admitted()) { socket.emit('error', { message: unavailable }); return }
      const gamePlayerId = isGameStarted
        ? getGameState(roomId)?.players.find(player => matchesIdentity(player, identity))?.gamePlayerId
        : await ensureGamePlayer(supabase, roomId, { ...identity, playerName })
      if (!gamePlayerId) throw new Error('Participant indisponible.')
      socket.data.memberships ??= {}
      socket.data.memberships[roomId] = { gamePlayerId, isHost: isGameOwner(game, identity), ready: false }
    } catch (error) {
      socket.emit('error', { message: error instanceof Error ? error.message : 'Impossible de rejoindre la partie.' })
      return
    }

    // Rejoindre la room (seulement après toutes les vérifications)
    if (!socket.connected) return
    if (!isGameStarted && !admitted()) { socket.emit('error', { message: unavailable }); return }
    if (isGameStarted) {
      for (const previous of getPlayersInRoom(io, roomId)) {
        const otherIdentity = getPlayerIdentity(previous)
        if (previous.id !== socket.id && otherIdentity && getIdentityKey(otherIdentity) === getIdentityKey(identity)) {
          const oldSocket = io.sockets.sockets.get(previous.id)
          await oldSocket?.leave(roomId)
          oldSocket?.disconnect()
        }
      }
    }
    await socket.join(roomId)
    trackEvent('game_joined', { gameId: roomId, playerKind: identity.kind })

    // The owner created the game; only another participant is joining it.
    if (userId && !isGameStarted) {
      const { data: game } = await supabase
        .from('games')
        .select('owner')
        .eq('id', roomId)
        .maybeSingle()
      if (game && game.owner !== userId) {
        await unlockActionAchievement(supabase, userId, 'join_game')
      }
    }

    // Initialiser le statut "prêt" à false pour les nouveaux joueurs
    socket.data.ready = false

    // Récupérer les joueurs dans la room
    const players = getPlayersInRoom(io, roomId)

    if (isGameStarted) {
      // La partie est en cours : gérer la reconnexion
      handlePlayerReconnection(io, socket, roomId, identity, playerName, socket.data.avatar)
    } else {
      // La partie n'a pas démarré : envoyer la room_update
      io.to(roomId).emit('room_update', {
        players,
        started: false,
      })
      io.to(roomId).emit('system_message', `${playerName} a rejoint la partie`)
    }
  }
  socket.on('join_room', (roomId: string) => {
    if (!isValidRoomId(roomId)) { socket.emit('error', { message: 'Code invalide.' }); return }
    const admitted = admissionTicket()
    const previous = joinQueues.get(roomId) ?? Promise.resolve()
    const next = trackRoom(!roomStates.get(roomId)?.started, async () => {
      await previous.catch(() => undefined)
      if (roomStates.get(roomId)?.started) return joinRoom(roomId, admitted)
      return serializeGame(roomId, () => joinRoom(roomId, admitted))
    }).catch(() => { socket.emit('error', { message: 'Impossible de rejoindre la partie.' }) })
    joinQueues.set(roomId, next)
    void next.finally(() => { if (joinQueues.get(roomId) === next) joinQueues.delete(roomId) })
  })


  /**
   * Mettre à jour le nombre maximum de joueurs (owner seulement)
   */
  socket.on('update_max_players', async (payload: { roomId: string; maxPlayers: number }) => trackRoom(false, async () => {
    const { roomId, maxPlayers } = payload ?? {}
    if (!isValidRoomId(roomId) || !Number.isInteger(maxPlayers)) {
      socket.emit('error', { message: 'Paramètres de partie invalides.' })
      return
    }

    if (!isRoomMember(socket, roomId)) {
      socket.emit('error', { message: 'Accès à la partie refusé.' })
      return
    }

    if (!getSocketPlayerIdentity(socket)) {
      socket.emit('error', { message: 'Non authentifié' })
      return
    }

    // Vérifier que maxPlayers est valide
    if (maxPlayers < 2 || maxPlayers > 8) {
      socket.emit('error', { message: 'Le nombre de joueurs doit être entre 2 et 8.' })
      return
    }

    try {
      // Vérifier que l'utilisateur est l'owner de la partie
      const { data: gameData, error: gameError } = await supabase
        .from('games')
        .select('owner, guest_owner_session_id, status')
        .eq('id', roomId)
        .single()

      if (gameError || !gameData) {
        socket.emit('error', { message: 'Partie introuvable.' })
        return
      }

      if (!isGameOwner(gameData, getSocketPlayerIdentity(socket)!)) {
        socket.emit('error', { message: 'Seul l\'hôte peut modifier le nombre maximum de joueurs.' })
        return
      }

      // Vérifier que la partie n'a pas démarré
      if (gameData.status !== 'waiting') {
        socket.emit('error', { message: 'Impossible de modifier le nombre de joueurs une fois la partie démarrée.' })
        return
      }

      // Vérifier que le nouveau max n'est pas inférieur au nombre actuel de joueurs
      const players = getPlayersInRoom(io, roomId)
      if (maxPlayers < players.length) {
        socket.emit('error', { message: `Impossible de réduire à ${maxPlayers} joueurs car il y a déjà ${players.length} joueur(s) dans la partie.` })
        return
      }

      // Mettre à jour dans la base de données
      const { error: updateError } = await supabase
        .from('games')
        .update({ max_players: maxPlayers })
        .eq('id', roomId)

      if (updateError) {
        console.error('[ROOM] Erreur mise à jour max_players:', updateError)
        socket.emit('error', { message: 'Erreur lors de la mise à jour.' })
        return
      }

      // Notifier tous les joueurs de la room
      io.to(roomId).emit('max_players_updated', { maxPlayers })
      io.to(roomId).emit('system_message', `Le nombre maximum de joueurs a été modifié à ${maxPlayers}.`)
    } catch (err) {
      console.error('[ROOM] Exception update_max_players:', err)
      socket.emit('error', { message: 'Erreur inattendue lors de la mise à jour.' })
    }
  }))

  /**
   * Marquer un joueur comme prêt ou non prêt (toggle)
   */
  socket.on('player_ready', (roomId: string) => {
    if (!isValidRoomId(roomId)) {
      socket.emit('error', { message: 'Identifiant de partie invalide.' })
      return
    }
    if (!getSocketPlayerIdentity(socket) || !isRoomMember(socket, roomId)) {
      socket.emit('error', { message: 'Non authentifié' })
      return
    }

    const roomState = roomStates.get(roomId)
    if (roomState?.started) {
      return
    }

    // Basculer le statut prêt
    const membership = socket.data.memberships?.[roomId]
    if (!membership) return
    membership.ready = !membership.ready
    const playerName = socket.data.playerName || 'Un joueur'
    const isReady = membership.ready

    // Récupérer les joueurs mis à jour
    const players = getPlayersInRoom(io, roomId)

    // Notifier tous les joueurs de la mise à jour
    io.to(roomId).emit('room_update', {
      players,
      started: false,
    })
    io.to(roomId).emit('system_message', `${playerName} ${isReady ? 'est prêt' : 'n\'est plus prêt'}`)
  })

  /**
   * Lancer un compte à rebours avant le début de la partie
   */
  socket.on('start_countdown', (roomId: string) => trackRoom(true, async () => {
    const admitted = admissionTicket()
    if (!admitted()) { socket.emit('error', { message: unavailable }); return }
    if (!isValidRoomId(roomId)) {
      socket.emit('error', { message: 'Identifiant de partie invalide.' })
      return
    }
    if (!getSocketPlayerIdentity(socket) || !isRoomMember(socket, roomId)) {
      socket.emit('error', { message: 'Accès à la partie refusé.' })
      return
    }

    const { data: gameData, error: gameError } = await supabase
      .from('games')
      .select('owner, guest_owner_session_id, status')
      .eq('id', roomId)
      .single()

    if (gameError || !gameData || gameData.status !== 'waiting') {
      socket.emit('error', { message: 'Cette partie ne peut pas être démarrée.' })
      return
    }

    if (!isGameOwner(gameData, getSocketPlayerIdentity(socket)!)) {
      socket.emit('error', { message: 'Seul l\'hôte peut démarrer la partie.' })
      return
    }

    const roomState = roomStates.get(roomId)

    // Si la partie a déjà démarré ou qu'un compte à rebours est en cours, ne rien faire
    if (roomState?.started || countdownTimers.has(roomId)) {
      return
    }

    const players = getPlayersInRoom(io, roomId)

    // Ne démarrer le compte à rebours que s'il y a au moins 2 joueurs
    if (players.length < 2) {
      socket.emit('system_message', 'Au moins 2 joueurs sont nécessaires pour démarrer la partie.')
      return
    }

    // Vérifier que tous les joueurs (sauf l'hôte) sont prêts
    // Resolve the host by persistent identity, regardless of join order.
    const nonHostPlayers = players.filter((player) => !isGameOwner(gameData, getPlayerIdentity(player)!))
    const allNonHostReady = nonHostPlayers.length > 0 && nonHostPlayers.every(p => p.ready === true)

    if (!allNonHostReady) {
      const notReadyPlayers = nonHostPlayers.filter(p => !p.ready).map(p => p.name)
      socket.emit('system_message', `Tous les joueurs doivent être prêts. En attente de: ${notReadyPlayers.join(', ')}`)
      return
    }

    if (!admitted()) { socket.emit('error', { message: unavailable }); return }
    const TOTAL_SECONDS = 10
    let remaining = TOTAL_SECONDS

    // Notifier tout le monde du début du compte à rebours
    io.to(roomId).emit('countdown_started', remaining)

    const interval = setInterval(async () => {
      remaining -= 1

      // Si plus assez de joueurs pendant le compte à rebours, l'annuler
      const currentPlayers = getPlayersInRoom(io, roomId)
      if (currentPlayers.length < 2 || !currentPlayers.some(p => p.isHost) || currentPlayers.some(p => !p.isHost && !p.ready)) {
        clearInterval(interval)
        countdownTimers.delete(roomId)
        io.to(roomId).emit('countdown_cancelled')
        io.to(roomId).emit('system_message', 'Compte à rebours annulé (pas assez de joueurs).')
        return
      }

      if (remaining > 0) {
        io.to(roomId).emit('countdown_tick', remaining)
        return
      }

      // Fin du compte à rebours
      clearInterval(interval)
      countdownTimers.delete(roomId)

      // Lance la partie
      try { await trackRoom(true, () => startGame(roomId, admitted)) } catch (error) {
        console.error('[ROOM] Start failed:', error)
        roomStates.delete(roomId)
        io.to(roomId).emit('error', { message: 'Impossible de démarrer la partie.' })
      }
    }, 1000)

    countdownTimers.set(roomId, interval)
  }))

  /**
   * Quitter une room (avant que la partie démarre)
   */
  socket.on('leave_room', (roomId: string) => {
    if (!isValidRoomId(roomId)) {
      socket.emit('error', { message: 'Identifiant de partie invalide.' })
      return
    }
    if (!getSocketPlayerIdentity(socket) || !isRoomMember(socket, roomId)) {
      socket.emit('error', { message: 'Accès à la partie refusé.' })
      return
    }
    if (getGameState(roomId)?.gameStatus === 'playing') {
      socket.emit('error', { message: 'Utilisez Abandonner pour quitter une partie en cours.' })
      return
    }
    const playerName = socket.data.playerName || 'Un joueur'

    // Réinitialiser le statut prêt
    if (socket.data.memberships) delete socket.data.memberships[roomId]

    // Quitter la room
    socket.leave(roomId)

    // Récupérer les joueurs restants
    const players = getPlayersInRoom(io, roomId)

    // Notifier les joueurs restants
    io.to(roomId).emit('room_update', {
      players,
      started: false,
    })

    io.to(roomId).emit('system_message', `${playerName} a quitté la partie`)

    // Annuler un éventuel compte à rebours si plus assez de joueurs
    if (players.length < 2) {
      const countdown = countdownTimers.get(roomId)
      if (countdown) {
        clearInterval(countdown)
        countdownTimers.delete(roomId)
        io.to(roomId).emit('countdown_cancelled')
        io.to(roomId).emit('system_message', 'Compte à rebours annulé (pas assez de joueurs).')
      }
    }

  })
}

