/**
 * Serveur Next.js avec Socket.IO intégré
 * Point d'entrée principal de l'application
 */

// Charger les variables d'environnement en premier
import dotenv from 'dotenv'
import { resolve } from 'path'

// Charger .env.local en priorité (comme Next.js), puis .env
dotenv.config({ path: resolve(process.cwd(), '.env.local') })
dotenv.config({ path: resolve(process.cwd(), '.env') })

import { createServer } from 'http'
import { parse } from 'url'
import next from 'next'
import { Server as IOServer } from 'socket.io'
import { createAdminClient } from './src/lib/supabase/admin'
import { clearAllGames } from './src/server/gameManager'
import { restoreGameState } from './src/server/gameManager'
import { GameControl } from './src/server/gameControl'
import { GameRepository } from './src/server/gameRepository'
import { armTurnTimer } from './src/server/timerUtils'
import { resumeGameFinalization } from './src/server/gameCompletion'
import { createAuthMiddleware } from './src/server/socketAuthMiddleware'
import { setupRoomHandlers } from './src/server/socketRoomHandlers'
import { setupGameHandlers } from './src/server/socketGameHandlers'
import { setupDisconnectHandlers } from './src/server/socketDisconnectHandlers'

// ID unique du serveur généré au démarrage pour détecter les redémarrages
const SERVER_RESTART_ID = Date.now().toString()

// Configuration Next.js
const dev = process.env.NODE_ENV !== 'production'
// En production (Docker), utiliser 0.0.0.0 pour accepter les connexions externes
const hostname = process.env.HOSTNAME || (dev ? 'localhost' : '0.0.0.0')
const port = parseInt(process.env.PORT || '3000', 10)

/**
 * Reset in-memory resources only. Active games are restored from snapshots.
 */
async function cleanupOnStartup() {
  // Nettoyer les gestionnaires de jeu en mémoire
  clearAllGames()

}

/**
 * Initialisation et démarrage du serveur
 */
async function startServer() {
  // A paused instance accepts the platform TCP check without starting Next,
  // Socket.IO, or background work that can touch the database.
  if (process.env.YAMS_MAINTENANCE_MODE === 'true') {
    const paused = createServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end('Maintenance en cours.')
    })
    paused.listen(port, hostname, () => {
      const address = paused.address()
      if (address && typeof address !== 'string') console.info('Maintenance HTTP active on port', address.port)
    })
    return
  }

  const supabase = createAdminClient()
  if (!supabase) throw new Error('Supabase indisponible.')
  const control = new GameControl(supabase)
  await control.refresh()
  const snapshots = control.closed ? [] : await new GameRepository(supabase).loadActive()
  const app = next({ dev, hostname, port })
  const handle = app.getRequestHandler()
  await app.prepare()

  // Nettoyage au démarrage
  await cleanupOnStartup()

  // Créer le serveur HTTP
  const server = createServer(async (req, res) => {
    try {
      await control.handle(req, res, async () => {
        const parsedUrl = parse(req.url!, true)
        await handle(req, res, parsedUrl)
      })
    } catch {
      console.error('Erreur lors du traitement de la requête HTTP.')
      res.statusCode = 500
      res.end('internal server error')
    }
  })

  // Initialiser Socket.IO
  const io = new IOServer(server, {
    path: '/api/socket',
    allowRequest: (_req, accept) => accept(control.closed ? 'Maintenance en cours.' : null, !control.closed),
    // Configuration pour Docker/production
    pingTimeout: 60000, // 60s avant de considérer la connexion morte
    pingInterval: 25000, // Ping toutes les 25s pour maintenir la connexion
    connectTimeout: 45000, // 45s pour établir la connexion initiale
    transports: ['websocket', 'polling'],
  })

  // Middleware d'authentification Socket.IO
  control.attach(io)
  io.use(createAuthMiddleware(SERVER_RESTART_ID))

  // Stocker l'état des rooms (si la partie est démarrée ou non)
  const roomStates = new Map<string, { started: boolean }>()

  for (const snapshot of snapshots) {
    const { state, gameId, turnExpiresAt } = snapshot
    if (state.gameStatus === 'waiting') continue
    restoreGameState(state)
    roomStates.set(gameId, { started: true })
    if (state.gameStatus === 'playing') armTurnTimer(io, supabase, state, turnExpiresAt ?? undefined)
    else if (state.finishReason && state.finalizationPending) resumeGameFinalization(io, supabase, gameId)
    else if (!state.finishReason) {
      console.warn('[SERVER] Snapshot terminal sans motif vérifiable', gameId)
    }
  }

  // Gestionnaires de connexion Socket.IO
  io.on('connection', (socket) => {
    if (control.closed || !socket.connected) { socket.disconnect(true); return }
    // Envoyer l'ID de session serveur au client
    socket.emit('server_restart_id', SERVER_RESTART_ID)

    // Si un redémarrage serveur a été détecté, informer le client
    if (socket.data.serverRestarted) {
      socket.emit('server_restart_detected', {
        message: 'Le serveur a redémarré. Reconnexion en cours...',
        newServerRestartId: SERVER_RESTART_ID,
      })
    }

    // Configurer les gestionnaires d'événements
    setupRoomHandlers(io, socket, roomStates, supabase)
    setupGameHandlers(io, socket, supabase)
    setupDisconnectHandlers(io, socket, roomStates, supabase)
  })

  // Démarrer le serveur
  server.listen(port, hostname, () => {
    // Serveur démarré
  })
}

void startServer().catch(error => {
  console.error('[SERVER] Démarrage interrompu:', error)
  process.exitCode = 1
})
