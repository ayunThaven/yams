import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Server } from 'socket.io'
import { roomActivity, setAdmissions, unavailable } from './admissions'
import { confirmedGames } from './gameStateManager'
import { confirmedVersion } from './gameRepository'
import { gameTransactionStatus } from './gameTransactions'
import { pendingGameFinalizations } from './gameCompletion'
import { cancelCountdowns, countdownCount } from './socketRoomHandlers'
import { turnTimersCount } from './timerManager'
import { disconnectTimersCount } from './socketDisconnectHandlers'

type Mode = 'OPEN' | 'DRAINING' | 'MAINTENANCE'
type Gate = { mode: Mode; revision: number; changed_at: string }
const maintenance = 'Maintenance en cours.'

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export class GameControl {
  private instance = randomUUID()
  private gate?: Gate
  private unavailable = true
  private changing = false
  private closing = false
  private http = 0
  private creating = 0
  private io?: Server
  private transports = new Set<{ close(discard?: boolean): void }>()
  private secret = process.env.YAMS_CONTROL_SECRET ?? ''
  private sha = process.env.RENDER_GIT_COMMIT ?? process.env.YAMS_COMMIT ?? ''

  constructor(private db: SupabaseClient) {
    if (!/^[a-f0-9]{64}$/.test(this.secret) || !/^[a-f0-9]{40}$/.test(this.sha)
      || [process.env.AUTH_JWT_SECRET, process.env.GUEST_JWT_SECRET, process.env.SUPABASE_SERVICE_ROLE_KEY].includes(this.secret)) {
      throw Error('Configuration opérateur absente ou invalide.')
    }
  }

  get closed() { return this.unavailable || this.closing || this.gate?.mode === 'MAINTENANCE' }

  private apply(row: Gate) {
    if (!row || !['OPEN','DRAINING','MAINTENANCE'].includes(row.mode) || !Number.isSafeInteger(row.revision)
      || row.revision < 0 || !row.changed_at) throw Error('État opérationnel invalide.')
    if (this.gate && row.revision < this.gate.revision) return
    if (this.gate?.revision === row.revision && this.gate.mode !== row.mode) throw Error('Révision incohérente.')
    const changed = this.gate?.revision !== row.revision
    this.gate = { mode: row.mode, revision: row.revision, changed_at: row.changed_at }
    this.unavailable = false
    setAdmissions(row.mode === 'OPEN' && !this.changing)
    if (!this.io || !changed) return
    cancelCountdowns(this.io)
    this.io.emit('system_message', row.mode === 'OPEN' ? 'Parties disponibles.' : row.mode === 'DRAINING' ? unavailable : maintenance)
    if (row.mode === 'MAINTENANCE') {
      this.io.disconnectSockets(true)
      // Close transports without shutting down the WebSocket listener used on reopen.
      for (const transport of this.transports) transport.close(true)
    }
    console.info('[CONTROL]', this.instance, this.sha, this.gate)
  }

  async refresh() {
    try {
      const { data, error } = await this.db.from('game_operation').select('mode,revision,changed_at')
        .eq('singleton', true).abortSignal(AbortSignal.timeout(4000)).single()
      if (error) throw Error()
      this.apply(data)
    } catch {
      this.unavailable = true
      setAdmissions(false)
      if (this.io) cancelCountdowns(this.io)
      throw Error('État opérationnel indisponible.')
    }
  }

  attach(io: Server) {
    this.io = io
    io.engine.on("connection", transport => {
      this.transports.add(transport)
      transport.once("close", () => this.transports.delete(transport))
      if (this.closed) transport.close(true)
    })
    const poll = async () => {
      try { await this.refresh() } catch { console.warn('[CONTROL] Stockage indisponible') }
      setTimeout(poll, 3000).unref()
    }
    setTimeout(poll, 3000).unref()
    io.use(async (_socket, next) => {
      try { await this.refresh() } catch { return next(Error(maintenance)) }
      next(this.closed ? Error(maintenance) : undefined)
    })
    io.on('connection', socket => {
      if (this.closed) { socket.disconnect(true); return }
      if (this.gate?.mode === 'DRAINING') socket.emit('system_message', unavailable)
      socket.use(async ([event], next) => {
        if (['start_countdown','join_room'].includes(event)) {
          try { await this.refresh() } catch { socket.emit('error', { message: maintenance }); return }
        }
        if (this.closed || (this.gate?.mode !== 'OPEN' &&
          ['start_countdown','start_game','rematch_created','update_max_players','player_ready'].includes(event))) {
          socket.emit('error', { message: this.closed ? maintenance : unavailable, temporary: true })
          return
        }
        next()
      })
    })
  }

  async handle(req: IncomingMessage, res: ServerResponse, run: () => Promise<void>) {
    if (req.url === '/_ops/game') return this.command(req, res)
    if (req.url === '/api/health' && req.method === 'GET') return send(res, 200, { status: 'ok' })
    const create = req.method === 'POST' && req.url?.split('?')[0] === '/api/games'
    if (this.closing) return send(res, 503, { error: maintenance })
    this.http++
    if (create) this.creating++
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try { await this.refresh() } catch { return send(res, 503, { error: maintenance }) }
      }
      if (this.closed) return send(res, 503, { error: maintenance })
      if (create && (this.changing || this.gate?.mode !== 'OPEN')) return send(res, 503, { error: unavailable })
      await run()
    } finally {
      this.http--
      if (create) this.creating--
    }
  }

  private counts() {
    const tx = gameTransactionStatus()
    const rooms = roomActivity()
    return {
      http: this.http, admissions: this.creating + rooms.admissions, roomHandlers: rooms.handlers,
      countdowns: countdownCount(), active: confirmedGames().filter(g => g.gameStatus === 'playing').length,
      mutations: tx.active.length, uncertain: tx.uncertain.length, finalizations: pendingGameFinalizations().length,
      turnTimers: turnTimersCount(), disconnectTimers: disconnectTimersCount(),
    }
  }

  private async command(req: IncomingMessage, res: ServerResponse) {
    const command = String(req.headers['x-yams-command'] ?? '')
    const [action, instance, version, time] = command.split('.')
    const signature = Buffer.from(String(req.headers['x-yams-signature'] ?? ''), 'hex')
    const expected = createHmac('sha256', this.secret).update(command).digest()
    if (req.method !== 'POST' || req.headers.origin || signature.length !== expected.length ||
        !timingSafeEqual(signature, expected) || !Number.isSafeInteger(Number(time)) ||
        Math.abs(Date.now() - Number(time)) > 30000 || !['STATUS','OPEN','DRAINING','MAINTENANCE'].includes(action)) {
      console.warn('[CONTROL] Refus authentification')
      return send(res, 403, { error: 'Accès refusé.' })
    }
    if (this.changing) return send(res, 409, { error: 'Transition en cours.' })
    const target = action === 'STATUS' ? null : action
    if (target) this.changing = true
    try {
      await this.refresh()
      const gate = this.gate!
      if (target && (instance !== this.instance || String(gate.revision) !== version ||
          !(target === 'OPEN' ? gate.mode !== 'OPEN' : target === 'DRAINING' ? gate.mode === 'OPEN' : gate.mode === 'DRAINING'))) {
        return send(res, 409, { error: 'Instance, révision ou transition incorrecte.' })
      }
      const local = this.counts()
      const reasons = Object.entries(local).filter(([, n]) => n > 0).map(([name]) => name)
      const verify = target === 'MAINTENANCE' || (target === 'OPEN' && gate.mode === 'MAINTENANCE')
      // Freeze local ingress only after a clean synchronous inventory. A refused
      // request must not interrupt players still finishing a turn.
      if (verify && !reasons.length) this.closing = true
      const memory = Object.fromEntries(confirmedGames().map(state => [state.roomId, { state, version: confirmedVersion(state.roomId) }]))
      const { data, error } = await this.db.rpc('control_game_operation', {
        p_revision: gate.revision, p_target: verify && reasons.length ? null : target, p_memory: memory,
      }).abortSignal(AbortSignal.timeout(10000))
      if (error?.code === 'PT409') return send(res, 409, { error: 'Révision obsolète.' })
      if (error || !data) throw Error()
      this.apply(data)
      for (const key of ['active','pending','invalid','divergent']) if (data[key]) reasons.push('database.' + key)
      const proof = { instance: this.instance, sha: this.sha, at: new Date().toISOString(), ...this.gate,
        local, durable: { active: data.active, pending: data.pending, invalid: data.invalid, divergent: data.divergent },
        sockets: this.io?.sockets.sockets.size, transports: this.io?.engine.clientsCount, reasons }
      console.info('[CONTROL]', action, this.instance, data.mode, data.revision, reasons)
      send(res, target && (data.mode !== target || (verify && reasons.length)) ? 409 : 200, proof)
    } catch {
      this.unavailable = true
      setAdmissions(false)
      send(res, 503, { error: 'État incertain. Relire le statut.' })
    } finally {
      if (target) {
        this.changing = this.closing = false
        setAdmissions(!this.unavailable && this.gate?.mode === 'OPEN')
      }
    }
  }
}
