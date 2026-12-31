import { setupDisconnectHandlers } from '../src/server/socketDisconnectHandlers'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from 'socket.io'
import { io as connect, type Socket } from 'socket.io-client'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { GameState } from '../src/types/game'
import { createAuthMiddleware } from '../src/server/socketAuthMiddleware'
import { setAdmissions } from '@/server/admissions'
import { setupRoomHandlers } from '../src/server/socketRoomHandlers'
import { setupGameHandlers } from '../src/server/socketGameHandlers'
import { clearAllTimers } from '../src/server/timerManager'
import { CATEGORY_ORDER, getNextCategory } from '../src/lib/variantLogic'

function receive<T>(socket: Socket, event: string, matches: (value: T) => boolean = () => true) {
  return new Promise<T>((resolve, reject) => {
    const listener = (value: T) => {
      if (!matches(value)) return
      clearTimeout(timeout)
      socket.off(event, listener)
      resolve(value)
    }
    const timeout = setTimeout(() => {
      socket.off(event, listener)
      reject(new Error('Timeout waiting for ' + event))
    }, 20000)
    socket.on(event, listener)
  })
}

export async function play(db: SupabaseClient, roomId: string, ownerToken: string, playerToken: string) {
  const http = createServer()
  const io = new Server(http)
  const rooms = new Map()
  io.use(createAuthMiddleware('fixture'))
  io.on('connection', socket => {
    setAdmissions(true)
    setupRoomHandlers(io, socket, rooms, db)
    setupGameHandlers(io, socket, db)
    setupDisconnectHandlers(io, socket, rooms, db)
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + (http.address() as AddressInfo).port
  const client = (token: string) => connect(url, {
    transports: ['websocket'], reconnection: false,
    extraHeaders: { cookie: 'yams_auth_token=' + token }
  })
  const host = client(ownerToken)
  const player = client(playerToken)
  try {
    const joined = receive(host, 'room_update')
    host.emit('join_room', roomId)
    await joined
    const denied = receive<{ message: string }>(player, 'error')
    player.emit('update_max_players', { roomId, maxPlayers: 8 })
    assert.match((await denied).message, /refusé/)
    const lobby = receive<{ players: unknown[] }>(player, 'room_update')
    player.emit('join_room', roomId)
    assert.equal((await lobby).players.length, 2)
    const forbidden = receive<{ message: string }>(player, 'error')
    player.emit('start_countdown', roomId)
    assert.match((await forbidden).message, /hôte/)
    const ready = receive(host, 'room_update')
    player.emit('player_ready', roomId)
    await ready
    const started = receive<GameState>(host, 'game_started')
    host.emit('start_countdown', roomId)
    const state = await started
    const current = state.players[state.currentPlayerIndex]
    const active = current.id === host.id ? host : player
    const rolled = receive<GameState>(active, 'game_update')
    active.emit('roll_dice', roomId)
    assert.equal((await rolled).rollsLeft, 2)
    const locked = receive<GameState>(active, 'game_update')
    active.emit('toggle_die_lock', { roomId, dieIndex: 0 })
    assert.ok((await locked).dice[0].locked)
    const category = getNextCategory(state.variant, current.scoreSheet) ?? 'ones'
    const scored = receive<GameState>(active, 'game_update')
    active.emit('choose_score', { roomId, category })
    assert.notEqual((await scored).players[state.currentPlayerIndex].scoreSheet[category], null)
    const left = new Promise<void>(resolve => io.sockets.sockets.get(player.id!)!.once('disconnect', () => resolve()))
    player.disconnect()
    await left
    const restored = receive<GameState>(player, 'game_started')
    player.connect().emit('join_room', roomId)
    let currentState = await restored
    assert.ok(currentState.players.some(p => p.id === player.id))
    if (state.variant === 'classic') {
      const completed = receive<{ reason: string }>(host, 'game_ended')
      while (currentState.gameStatus !== 'finished') {
        const turn = currentState.players[currentState.currentPlayerIndex]
        const socket = turn.id === host.id ? host : player
        const scoreCategory = CATEGORY_ORDER.descending.find(key => turn.scoreSheet[key] === null)
        assert.ok(scoreCategory)
        const roll = receive<GameState>(socket, 'game_update', update => update.rollsLeft === 2)
        socket.emit('roll_dice', roomId)
        await roll
        const score = receive<GameState>(socket, 'game_update', update =>
          Number.isInteger(update.players.find(p => p.gamePlayerId === turn.gamePlayerId)?.scoreSheet[scoreCategory]))
        socket.emit('choose_score', { roomId, category: scoreCategory })
        currentState = await score
      }
      assert.equal((await completed).reason, 'completed')
      const results = await db.from('game_results').select('reason').eq('game_id', roomId).throwOnError()
      assert.deepEqual(results.data?.map(row => row.reason), ['completed','completed'])
      return
    }
    const ended = receive<{ reason: string }>(host, 'game_ended')
    player.emit('abandon_game', roomId)
    assert.equal((await ended).reason, 'abandon')
    const results = await db.from('game_results').select('abandoned').eq('game_id', roomId).throwOnError()
    assert.equal(results.data?.length, 2)
    assert.equal(results.data?.filter(p => p.abandoned).length, 1)
    const actions = await db.from('game_score_actions').select('category').eq('game_id', roomId).throwOnError()
    assert.equal(actions.data?.[0]?.category, category)
  } finally {
    host.disconnect()
    player.disconnect()
    clearAllTimers()
    await io.close()
  }
}
