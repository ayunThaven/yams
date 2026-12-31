
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import { setTimeout as wait } from 'node:timers/promises'
import jwt from 'jsonwebtoken'
import { io } from 'socket.io-client'

const read = file => readFileSync(file, 'utf8')
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const secret = randomBytes(32).toString('hex')
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const transitions = []
let holdCreate, releaseCreate, storageDown
const keySecret = randomUUID()
const accountSecret = randomUUID()
const guestSecret = randomUUID()
const key = jwt.sign({ role: 'service_role' }, keySecret, { expiresIn: 3600 })
const dbPassword = randomUUID()
const categories = ['ones', 'twos', 'threes', 'fours', 'fives', 'sixes', 'threeOfKind', 'fourOfKind', 'fullHouse', 'smallStraight', 'largeStraight', 'yams', 'chance']
const results = {}
const latencies = []
const sockets = new Set()
const servers = new Set()
const baseline = process.env.CLUB_GUEST_BASELINE_BUILD
let container, postgrest, gateway, root, app, rule, blockedReceipt

async function until(predicate, label, timeout = 15000) {
  const end = performance.now() + timeout
  do {
    const value = await predicate()
    if (value) return value
    await wait(60)
  } while (performance.now() < end)
  throw new Error('Timed out: ' + label)
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

function sql(query) {
  return execFileSync('docker', ['exec', '-i', container, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-Atq'],
    { input: query, encoding: 'utf8' }).trim()
}

async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(root + path, {
    method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })
  const raw = await response.text()
  assert.ok(response.ok, path.split('?')[0] + ' returned ' + response.status + ' ' + raw.slice(0, 170))
  return raw ? JSON.parse(raw) : null
}

async function setup() {
  assert.ok(!existsSync('.env') && !existsSync('.env.local'), 'Use an environment-free checkout')
  assert.ok(existsSync('dist/server.js') && existsSync('.next/BUILD_ID'), 'Build Next and the server first')
  container = docker('run', '--rm', '-d', '-p', '127.0.0.1::3000', '-e', 'POSTGRES_PASSWORD=' + dbPassword, 'postgres:17')
  await until(() => {
    try { docker('exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'); return true }
    catch { return false }
  }, 'PostgreSQL')
  assert.match(sql('SHOW server_version;'), /^17\./)
  sql(read('tests/sql/bootstrap.sql'))
  for (const file of readdirSync('supabase/migrations').filter(name => name.endsWith('.sql')).sort()) {
    sql(read('supabase/migrations/' + file))
  }
  sql(read('tests/sql/club_guest_privileges.sql'))
  postgrest = docker('run', '--rm', '-d', '--network', 'container:' + container,
    '-e', 'PGRST_DB_URI=postgresql://postgres:' + dbPassword + '@127.0.0.1/postgres',
    '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', 'PGRST_JWT_SECRET=' + keySecret, 'postgrest/postgrest:v12.2.12')
  root = 'http://' + docker('port', container, '3000/tcp')
  await until(async () => { try { return (await fetch(root, { signal: AbortSignal.timeout(500) })).ok } catch { return false } }, 'PostgREST')
  gateway = createServer((request, response) => void proxy(request, response).catch(() => response.destroy()))
  await listen(gateway)
  app = await start()
}

async function proxy(incoming, outgoing) {
  assert.ok(incoming.url.startsWith('/rest/v1/'))
  const chunks = []
  for await (const chunk of incoming) chunks.push(chunk)
  const body = chunks.length ? Buffer.concat(chunks) : undefined
  const path = incoming.url.slice('/rest/v1'.length)
  if (path === '/rpc/reconcile_game_transition' && blockedReceipt?.id === JSON.parse(body).p_game_id) {
    blockedReceipt.requests++
    outgoing.writeHead(503).end()
    return
  }
  if (storageDown && path.startsWith('/game_operation?')) return outgoing.writeHead(503).end()
  if (holdCreate && path.startsWith('/games?') && incoming.method === 'POST') {
    holdCreate = false
    await new Promise(resolve => { releaseCreate = resolve })
  }
  const affected = rule && path === '/rpc/' + rule.rpc && rule.predicate(body && JSON.parse(body))
  if (affected && !rule.used) {
    const fault = rule
    fault.used = true
    if (fault.mode === 'before') {
      fault.hit()
      await fault.released
      outgoing.writeHead(503).end()
      return
    }
    const response = await fetch(root + path, { method: incoming.method, headers: forwardHeaders(incoming), body })
    fault.status = response.status
    await response.arrayBuffer()
    fault.hit()
    if (fault.mode === 'holdAfter') await fault.released
    outgoing.destroy()
    return
  }
  const response = await fetch(root + path, { method: incoming.method, headers: forwardHeaders(incoming), body })
  const headers = Object.fromEntries([...response.headers].filter(([name]) => !['content-length', 'content-encoding', 'transfer-encoding'].includes(name)))
  outgoing.writeHead(response.status, headers).end(Buffer.from(await response.arrayBuffer()))
}

function forwardHeaders(request) {
  const headers = { ...request.headers }
  delete headers.host
  delete headers.connection
  return headers
}

function inject(rpc, mode, predicate = () => true) {
  let hit, release
  const reached = new Promise(resolve => { hit = resolve })
  const released = new Promise(resolve => { release = resolve })
  rule = { rpc, mode, hit, reached, released, release, used: false, predicate }
  return rule
}

async function start(port, operatorSecret = secret) {
  if (!port) {
    const temporary = createServer()
    port = await listen(temporary)
    await new Promise(resolve => temporary.close(resolve))
  }
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'production',
    HOSTNAME: '127.0.0.1', PORT: String(port), NEXT_TELEMETRY_DISABLED: '1',
    SUPABASE_URL: 'http://127.0.0.1:' + gateway.address().port, SUPABASE_SERVICE_ROLE_KEY: key,
    YAMS_CONTROL_SECRET: operatorSecret, YAMS_COMMIT: sha, AUTH_JWT_SECRET: accountSecret, GUEST_JWT_SECRET: guestSecret,
  }
  if (baseline) assert.ok(!existsSync(baseline + '/.env') && !existsSync(baseline + '/.env.local'))
  const child = spawn(process.execPath, ['dist/server.js'], { cwd: baseline, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const server = { child, port, origin: 'http://127.0.0.1:' + port, exit: once(child, 'close'), output: '' }
  servers.add(server)
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', data => { server.output = (server.output + data).slice(-2000) })
  }
  await until(async () => {
    if (child.exitCode !== null) throw new Error('App exited: ' + server.output)
    try { return (await fetch(server.origin + '/api/health', { signal: AbortSignal.timeout(1000) })).ok }
    catch { return false }
  }, 'application readiness', 45000)
  return server
}

async function stop(server) {
  if (server.child.exitCode === null) server.child.kill()
  await server.exit
  servers.delete(server)
}

async function restart() {
  const { port } = app
  await stop(app)
  rule?.release()
  app = await start(port)
}

function next(socket, event, filter = () => true, timeout = 18000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener)
      reject(new Error('Timed out: socket ' + event))
    }, timeout)
    const listener = value => {
      if (!filter(value)) return
      clearTimeout(timer)
      socket.off(event, listener)
      resolve(value)
    }
    socket.on(event, listener)
  })
}

async function connect(player, server = app, transport = 'websocket') {
  const socket = io(server.origin, { path: '/api/socket', transports: [transport], reconnection: false,
    extraHeaders: { cookie: player.cookie } })
  sockets.add(socket)
  await next(socket, 'connect')
  return socket
}

async function createPlayer(guest = false) {
  const id = randomUUID()
  const name = 'Fixture ' + id.slice(0, 7)
  if (guest) {
    const response = await fetch(app.origin + '/api/guest/session', {
      method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: name }),
    })
    assert.equal(response.status, 201)
    const { session } = await response.json()
    const cookie = response.headers.get('set-cookie').split(';')[0]
    return { id: session.guestSessionId, name, guest, cookie }
  }
  await api('/users', { id, username: name, xp: 100 })
  return { id, name, guest, cookie: 'yams_auth_token=' + jwt.sign({ id, email: 'account@example.invalid' }, accountSecret, { expiresIn: 3600 }) }
}

const snapshot = async id => (await api('/game_snapshots?game_id=eq.' + id + '&select=version,state,turn_expires_at'))[0]
const actions = id => api('/game_score_actions?game_id=eq.' + id + '&select=game_player_id,category,score&order=game_player_id,category')
const gameResults = id => api('/game_results?game_id=eq.' + id + '&select=game_player_id,user_id,score,xp_gained,reason&order=game_player_id')
const gameStatus = async id => (await api('/games?id=eq.' + id + '&select=status'))[0].status
const profile = async id => (await api('/users?id=eq.' + id + '&select=xp,parties_jouees,parties_gagnees,parties_abandonnees'))[0]
const awards = id => api('/user_achievements?user_id=eq.' + id + '&select=achievement_id&order=achievement_id')

function fixtureState(id, players, { last = false, expired = false, deadlineSeconds = 90 } = {}) {
  const turnTimeLeft = expired ? 0 : deadlineSeconds
  return {
    roomId: id, currentPlayerIndex: 0, rollsLeft: 2, turnNumber: last ? 13 : 1,
    gameStatus: 'playing', winner: null, variant: 'classic',
    dice: [1, 1, 2, 3, 5].map(value => ({ value, locked: false })),
    turnStartTime: Date.now(), turnTimeLeft,
    players: players.map((player, index) => ({
      id: 'fixture-socket-' + index, name: player.name, gamePlayerId: player.participant, userId: player.id,
      identityKind: 'USER', yamsFaces: [], abandoned: false, totalScore: 0,
      scoreSheet: Object.fromEntries(categories.map(category => [category, last && (index > 0 || category !== 'ones') ? 0 : null])),
    })),
  }
}

async function createFixture(options = {}) {
  const players = [await createPlayer(), await createPlayer()]
  const id = randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase().replaceAll('0', 'A').replaceAll('1', 'B')
  await api('/games', { id, owner: players[0].id, status: 'waiting', variant: 'classic' })
  for (const player of players) {
    player.participant = await api('/rpc/join_casual_game', {
      p_game_id: id, p_user_id: player.id, p_guest_session_id: null, p_player_name: player.name,
    })
  }
  const state = fixtureState(id, players, options)
  await api('/rpc/commit_game_transition', {
    p_game_id: id, p_kind: 'start', p_state: state, p_expected_version: 0, p_action: null,
    p_turn_expires_at: new Date(state.turnStartTime + state.turnTimeLeft * 1000).toISOString(),
  })
  return { id, players, state }
}

async function rejoin(room, player = room.players[0], server = app) {
  const socket = await connect(player, server)
  const restored = next(socket, 'game_started')
  socket.emit('join_room', room.id)
  return { socket, state: await restored }
}

function visibleScore(state, player, category = 'ones') {
  return state.players.find(p => p.gamePlayerId === player.participant)?.scoreSheet[category]
}

async function lockRow(id, table = 'game_snapshots') {
  assert.match(id, /^[0-9A-Z]{8}$/)
  assert.ok(['games', 'game_snapshots'].includes(table))
  const child = spawn('docker', ['exec', '-i', container, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-Atq'])
  const exit = once(child, 'close')
  let marked = ''
  child.stdout.on('data', chunk => { marked += chunk })
  const column = table === 'games' ? 'id' : 'game_id'
  child.stdin.write(`begin; select ${column} from public.${table} where ${column}='${id}' for update; select 'fixture locked';\n`)
  try {
    await until(() => marked.includes('fixture locked'), 'real row lock')
    return async () => { child.stdin.end('rollback;\n'); assert.deepEqual(await exit, [0, null]) }
  } catch (error) {
    child.kill()
    await exit
    throw error
  }
}

async function score(row, socket, category = 'ones') {
  const published = next(socket, 'game_update', state => Number.isInteger(visibleScore(state, row.players[0], category)))
  socket.emit('choose_score', { roomId: row.id, category })
  return published
}

async function delayedScore() {
  const row = await createFixture()
  const { socket } = await rejoin(row)
  const release = await lockRow(row.id)
  const before = await snapshot(row.id)
  let reconnected, published
  try {
    socket.emit('choose_score', { roomId: row.id, category: 'ones' })
    await until(() => Number(sql("select count(*) from pg_stat_activity where wait_event_type='Lock' and query like '%commit_game_transition%';")) > 0, 'score blocked by PostgreSQL')
    reconnected = await rejoin(row)
    assert.equal(visibleScore(reconnected.state, row.players[0]), null)
    assert.equal((await snapshot(row.id)).version, before.version)
    assert.equal((await actions(row.id)).length, 0)
    published = next(reconnected.socket, 'game_update', state => Number.isInteger(visibleScore(state, row.players[0])))
  } finally { await release() }
  assert.equal(visibleScore(await published, row.players[0]), 2)
  assert.equal(visibleScore((await snapshot(row.id)).state, row.players[0]), 2)
  assert.equal((await actions(row.id))[0].score, 2)
  reconnected.socket.disconnect()
  results.T01 = { realLock: true, reconnectBeforeCommit: null, scoreAfterCommit: 2, actions: 1 }
}

async function stopBeforeCommit() {
  const row = await createFixture()
  const { socket } = await rejoin(row)
  const fault = inject('commit_game_transition', 'before', args => args.p_kind === 'score')
  let seen = false
  socket.on('game_update', state => { if (Number.isInteger(visibleScore(state, row.players[0]))) seen = true })
  socket.emit('choose_score', { roomId: row.id, category: 'ones' })
  await until(() => fault.used, 'before-write fault')
  await restart()
  const reconnected = await rejoin(row)
  assert.equal(seen, false)
  assert.equal(visibleScore(reconnected.state, row.players[0]), null)
  assert.equal((await actions(row.id)).length, 0)
  reconnected.socket.disconnect()
  results.T02 = { confirmedBeforeStop: false, restoredScore: null, actions: 0 }
}

async function rejectedScore() {
  const row = await createFixture()
  const { socket } = await rejoin(row)
  assert.match(row.id, /^[0-9A-F]{8}$/)
  sql("create function public.reject_fixture_score() returns trigger language plpgsql as $$ begin if new.game_id='" + row.id +
      "' then raise exception 'fixture snapshot update rejected' using errcode='23514'; end if; return new; end $$; " +
      'create trigger reject_fixture_score before update on public.game_snapshots for each row execute function public.reject_fixture_score();')
  const before = await snapshot(row.id)
  let restored
  try {
    const failed = next(socket, 'error')
    socket.emit('choose_score', { roomId: row.id, category: 'ones' })
    assert.match((await failed).message, /sauvegarder/)
    restored = await rejoin(row)
    assert.equal(visibleScore(restored.state, row.players[0]), null)
    assert.equal(restored.state.currentPlayerIndex, before.state.currentPlayerIndex)
    assert.deepEqual(await snapshot(row.id), before)
    assert.equal((await actions(row.id)).length, 0)
  } finally {
    sql('drop trigger reject_fixture_score on public.game_snapshots; drop function public.reject_fixture_score();')
  }
  const rolled = next(restored.socket, 'game_update', update => update.rollsLeft === 1)
  restored.socket.emit('roll_dice', row.id)
  await rolled
  assert.equal(visibleScore((await snapshot(row.id)).state, row.players[0]), null)
  assert.equal((await actions(row.id)).length, 0)
  restored.socket.disconnect()
  results.T03 = { rollback: true, sameSnapshotAndTurn: true, nextSnapshotClean: true, actions: 0 }
}

async function lostScoreReply() {
  const row = await createFixture()
  const { socket } = await rejoin(row)
  const fault = inject('commit_game_transition', 'dropAfter', args => args.p_kind === 'score')
  blockedReceipt = { id: row.id, requests: 0 }
  const scoreConfirmed = score(row, socket)
  try {
    await until(() => blockedReceipt.requests > 0, 'unavailable reconciliation')
    const refused = next(socket, 'error')
    socket.emit('toggle_die_lock', { roomId: row.id, dieIndex: 0 })
    assert.match((await refused).message, /sauvegarder/)
    assert.equal((await snapshot(row.id)).state.dice[0].locked, false)
  } finally { blockedReceipt = undefined }
  const confirmed = await scoreConfirmed
  assert.equal(fault.status, 200)
  assert.equal(visibleScore(confirmed, row.players[0]), 2)
  assert.equal((await actions(row.id)).length, 1)
  const published = await snapshot(row.id)
  assert.equal(visibleScore(published.state, row.players[0]), 2)
  socket.disconnect()
  results.T04 = { databaseCommitted: true, lostHttpReply: true, blockedWhileReconciliationUnavailable: true,
    socketScore: 2, actions: 1, version: published.version }
}

async function concurrency() {
  const row = await createFixture()
  const { socket } = await rejoin(row)
  const before = await snapshot(row.id)
  const fault = inject('commit_game_transition', 'before', args => args.p_kind === 'score')
  const error = next(socket, 'error')
  socket.emit('choose_score', { roomId: row.id, category: 'ones' })
  await fault.reached
  const locked = next(socket, 'game_update', state => state.dice[0].locked)
  socket.emit('toggle_die_lock', { roomId: row.id, dieIndex: 0 })
  fault.release()
  await error
  const state = await locked
  const heldVersion = (await snapshot(row.id)).version
  const after = await snapshot(row.id)
  assert.equal(visibleScore(state, row.players[0]), null)
  assert.equal((await actions(row.id)).length, 0)
  assert.equal(after.version, before.version + 2)
  const stale = await fetch(root + '/rpc/commit_game_transition', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ p_game_id: row.id, p_kind: 'snapshot', p_state: before.state, p_expected_version: before.version, p_turn_expires_at: null, p_action: null }),
  })
  const staleError = await stale.json()
  assert.equal(staleError.code, 'PT409')
  assert.equal(stale.status, 409)
  assert.deepEqual(await snapshot(row.id), after)
  socket.disconnect()

  const timed = await createFixture({ deadlineSeconds: 6 })
  await restart()
  const player = await rejoin(timed)
  const release = await lockRow(timed.id)
  let published
  try {
    published = score(timed, player.socket)
    await until(() => Number(sql("select count(*) from pg_stat_activity where wait_event_type='Lock' and query like '%commit_game_transition%';")) > 0, 'score racing with expiry')
    await wait(Math.max(100, timed.state.turnStartTime + 6200 - Date.now()))
    assert.equal((await actions(timed.id)).length, 0)
  } finally { await release() }
  await published
  await wait(300)
  assert.equal((await actions(timed.id)).length, 1)
  player.socket.disconnect()
  results.T05 = { queuedDiceChangePersisted: true, uncommittedScoreFenced: true,
    staleWrite: stale.status, newerSnapshotPreserved: true, heldVersion, oldTimerDidNotScore: true }
}

async function finalized(id) {
  return until(async () => {
    const current = await snapshot(id)
    return current?.state.finalizationPending === false && (await gameStatus(id)) === 'finished' ? current : false
  }, 'automatic finalization')
}

async function finishCases() {
  const first = await createFixture({ last: true })
  const { socket } = await rejoin(first)
  const before = await Promise.all(first.players.map(p => profile(p.id)))
  const fault = inject('finalize_game_transition', 'before')
  assert.equal((await score(first, socket)).gameStatus, 'finished')
  await fault.reached
  assert.equal((await snapshot(first.id)).state.finishReason, 'completed')
  assert.equal((await gameResults(first.id)).length, 0)
  assert.equal((await actions(first.id)).length, 1)
  await restart()
  const secondary = await start()
  try {
    const restored = await finalized(first.id)
    assert.equal(restored.state.finishReason, 'completed')
    const rows = await gameResults(first.id)
    assert.equal(rows.length, 2)
    assert.ok(rows.every(row => row.reason === 'completed'))
    assert.equal((await actions(first.id)).length, 1)
    for (let i = 0; i < first.players.length; i++) {
      const after = await profile(first.players[i].id)
      const row = rows.find(result => result.user_id === first.players[i].id)
      assert.equal(after.xp, before[i].xp + row.xp_gained)
      assert.equal(after.parties_jouees, before[i].parties_jouees + 1)
      assert.equal((await awards(first.players[i].id)).filter(a => a.achievement_id === 'play_game').length, 1)
    }
    results.T06 = { durableLastScore: 1, resultsBeforeRestart: 0, automaticResults: 2, finishReason: 'completed' }
  } finally { await stop(secondary) }

  const race = await createFixture({ last: true })
  const racePlayer = await rejoin(race)
  const raceBefore = await Promise.all(race.players.map(p => profile(p.id)))
  const raceFault = inject('finalize_game_transition', 'before')
  await score(race, racePlayer.socket)
  await raceFault.reached
  await stop(app)
  raceFault.release()
  const releaseRace = await lockRow(race.id, 'games')
  let peers
  try {
    peers = await Promise.all([start(), start()])
    await until(() => Number(sql("select count(*) from pg_stat_activity where wait_event_type='Lock' and query like '%finalize_game_transition%';")) >= 2, 'two finalizers waiting on the same game lock')
  } finally { await releaseRace() }
  await finalized(race.id)
  const raceRows = await gameResults(race.id)
  assert.equal(raceRows.length, 2)
  for (let i = 0; i < race.players.length; i++) {
    const { id } = race.players[i]
    const after = await profile(id)
    assert.equal(after.parties_jouees, raceBefore[i].parties_jouees + 1)
    assert.equal(after.xp, raceBefore[i].xp + raceRows.find(row => row.user_id === id).xp_gained)
    const rewarded = await awards(id)
    assert.equal(rewarded.filter(a => a.achievement_id === 'play_game').length, 1)
    assert.equal(new Set(rewarded.map(a => a.achievement_id)).size, rewarded.length)
  }
  [app] = peers
  await stop(peers[1])
  results.T07 = { concurrentProcesses: 2, sharedPostgreSQLLock: true, distinctResults: 2, statsExactlyOnce: true, achievementsUnique: true }

  const second = await createFixture({ last: true })
  const other = await rejoin(second)
  await api('/users?id=eq.' + second.players[0].id, { serie_victoires_actuelle: 2 }, 'PATCH')
  const afterFault = inject('finalize_game_transition', 'holdAfter')
  await score(second, other.socket)
  await afterFault.reached
  assert.equal(afterFault.status, 200)
  const afterCommit = await gameResults(second.id)
  assert.equal(afterCommit.length, 2)
  const progress = await Promise.all(second.players.map(p => profile(p.id)))
  const frozen = (await snapshot(second.id)).state
  assert.equal(frozen.finalizationPending, true)
  assert.equal(frozen.achievementContext[second.players[0].id].profile.serie_victoires_actuelle, 3)
  await api('/users?id=eq.' + second.players[0].id, { serie_victoires_actuelle: 0 }, 'PATCH')
  await restart()
  await finalized(second.id)
  assert.deepEqual(await gameResults(second.id), afterCommit)
  assert.deepEqual(await Promise.all(second.players.map(p => profile(p.id))), progress)
  assert.ok((await awards(second.players[0].id)).some(row => row.achievement_id === 'streak_3'))
  results.T08 = { committedBeforeHttpReply: true, persistedResultsUnchanged: true, frozenStreakAwarded: true }

  results.T09 = { completed: 'completed' }
  const abandon = await createFixture()
  const departing = await rejoin(abandon)
  const partner = await rejoin(abandon, abandon.players[1])
  const abandonFault = inject('finalize_game_transition', 'before')
  const abandonPublished = next(partner.socket, 'game_update', update => update.gameStatus === 'finished')
  departing.socket.emit('abandon_game', abandon.id)
  await abandonPublished
  await abandonFault.reached
  assert.equal((await snapshot(abandon.id)).state.finishReason, 'abandon')
  assert.equal((await gameResults(abandon.id)).length, 0)
  await restart()
  assert.equal((await finalized(abandon.id)).state.finishReason, 'abandon')
  assert.ok((await gameResults(abandon.id)).every(result => result.reason === 'abandon'))
  results.T09.abandon = 'abandon'

  const timeout = await createFixture({ last: true, expired: true })
  const timeoutPort = app.port
  await stop(app)
  const timeoutFault = inject('finalize_game_transition', 'before')
  app = await start(timeoutPort)
  await timeoutFault.reached
  assert.equal((await snapshot(timeout.id)).state.finishReason, 'timeout')
  await restart()
  assert.equal((await finalized(timeout.id)).state.finishReason, 'timeout')
  assert.ok((await gameResults(timeout.id)).every(result => result.reason === 'timeout'))
  assert.equal((await actions(timeout.id)).length, 1)
  results.T09.timeout = 'timeout'
}

async function control(action = 'STATUS', expected = 200, server = app, state) {
  const prior = state ?? (action === 'STATUS' ? {} : await control('STATUS', 200, server))
  const command = [action, prior.instance ?? '-', prior.revision ?? '-', Date.now()].join('.')
  const response = await fetch(server.origin + '/_ops/game', { method: 'POST', headers: {
    'x-yams-command': command, 'x-yams-signature': createHmac('sha256', secret).update(command).digest('hex'),
  } })
  const data = await response.json()
  assert.equal(response.status, expected, JSON.stringify(data))
  if (expected === 200 && action !== 'STATUS') {
    assert.equal(data.mode, action)
    transitions.push(data)
  }
  return data
}

async function drainLobby(players, id, host, player) {
  const create = (server = app) => fetch(server.origin + '/api/games', {
    method: 'POST', headers: { Origin: server.origin, cookie: players[0].cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ variant: 'classic' }),
  })
  for (const headers of [{}, { 'x-yams-signature': 'bad' }, ...players.map(p => ({ cookie: p.cookie }))]) {
    const response = await fetch(app.origin + '/_ops/game', { method: 'POST', headers })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'Accès refusé.' })
  }
  results.D13 = { denied: 4, status: 403 }
  const initial = await control()
  storageDown = true
  try { assert.equal((await create()).status, 503) } finally { storageDown = false }
  await control()
  await control('MAINTENANCE', 409)
  const countdown = next(host, 'countdown_started')
  host.emit('start_countdown', id)
  await countdown
  const cancelled = next(host, 'countdown_cancelled')
  holdCreate = true
  const pending = create()
  await until(() => releaseCreate, 'creation pending')
  const drain = await control('DRAINING')
  await cancelled
  assert.equal(drain.instance, initial.instance)
  assert.ok(!app.output.includes(secret))
  assert.equal(drain.local.admissions, 1)
  const refused = await control('MAINTENANCE', 409)
  assert.ok(refused.reasons.includes('admissions'))
  releaseCreate()
  assert.equal((await pending).status, 503)
  results.D02 = { admissions: drain.local.admissions, heldHttp: 503, refused: refused.reasons }
  assert.equal((await create()).status, 503)
  const denied = next(host, 'error')
  host.emit('start_countdown', id)
  assert.match((await denied).message, /indisponibles/)
  const outsider = await connect(players[1])
  const excluded = next(outsider, 'error')
  outsider.emit('join_room', id)
  assert.match((await excluded).message, /indisponibles/)
  outsider.disconnect()
  results.D01 = { sameProcess: true, http: 503, countdownDenied: true, waitingJoinDenied: true }
  const peer = await start()
  assert.equal((await control('STATUS', 200, peer)).mode, 'DRAINING')
  assert.equal((await create(peer)).status, 503)
  await stop(peer)
  await control('OPEN', 409, app, initial)
  await wait(10100)
  assert.equal(await gameStatus(id), 'waiting')
  assert.equal(await snapshot(id), undefined)
  results.D03 = { cancelled: true, afterDeadline: 'waiting', snapshots: 0 }
  await control('OPEN')
  assert.ok(host.connected && player.connected)
}

async function drainEnd(players, id) {
  const before = await control()
  assert.equal(before.durable.invalid, 0, JSON.stringify(before))
  assert.equal(before.durable.divergent, 0)
  assert.match(id, /^[A-Z0-9]{8}$/)
  sql("update public.game_results set score=score+1 where game_id='" + id + "'")
  const inconsistent = await control('MAINTENANCE', 409)
  assert.equal(inconsistent.durable.invalid, 1)
  sql("update public.game_results set score=score-1 where game_id='" + id + "'")
  sql("update public.game_snapshots set version=version+1 where game_id='" + id + "'")
  const stale = await control('MAINTENANCE', 409)
  assert.equal(stale.durable.divergent, 1)
  sql("update public.game_snapshots set version=version-1 where game_id='" + id + "'")
  const old = await connect(players[0])
  const disconnected = next(old, 'disconnect')
  const peer = await start()
  const other = await connect(players[1], peer)
  const closed = await control('MAINTENANCE')
  await disconnected
  await until(() => !other.connected, 'peer socket closure')
  assert.equal((await control('STATUS', 200, peer)).mode, 'MAINTENANCE')
  await stop(peer)
  const proof = await control()
  assert.equal(proof.sockets, 0)
  assert.equal(proof.transports, 0)
  assert.deepEqual(proof.reasons, [])
  assert.equal(closed.mode, 'MAINTENANCE')
  const denied = await fetch(app.origin + '/api/guest/session', { method: 'POST' })
  assert.equal(denied.status, 503)
  for (const transport of ['polling','websocket']) {
    const socket = io(app.origin, { path: '/api/socket', transports: [transport], reconnection: false,
      extraHeaders: { cookie: players[0].cookie } })
    sockets.add(socket)
    await next(socket, 'connect_error')
    socket.disconnect()
  }
  const write = await fetch(root + '/users?id=eq.' + players[1].id, {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ xp: 100 }),
  })
  assert.equal(write.status, 503)
  results.D10 = { proof, mismatchDenied: inconsistent.reasons, staleDenied: stale.reasons, http: 503, pollingDenied: true, websocketDenied: true, sqlWrite: write.status }
  await restart()
  assert.equal((await control()).mode, 'MAINTENANCE')
  storageDown = true
  try {
    await control('STATUS', 503)
    assert.equal((await fetch(app.origin + '/api/games', { method: 'POST' })).status, 503)
  } finally { storageDown = false }
  await assert.rejects(start(undefined, 'bad'), /Configuration opérateur/)
  results.D11 = { restart: ['DRAINING','MAINTENANCE'], peerClosed: true, unavailable: 503, wrongConfigRejected: true }
  await control('OPEN')
  const reopened = await connect(players[0])
  reopened.disconnect()
  const reopenedPolling = await connect(players[1], app, 'polling')
  reopenedPolling.disconnect()
  assert.equal((await actions(id)).length, 26)
  results.D12 = { cancelThenStart: true, reopened: true, staleCommandDenied: true }
}

async function fullGame(variant, guests, drain = false) {
  const players = await Promise.all(guests.map(createPlayer))
  const response = await fetch(app.origin + '/api/games', {
    method: 'POST', headers: { Origin: app.origin, cookie: players[0].cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ variant }),
  })
  assert.equal(response.status, 201)
  const id = (await response.json()).game.id
  let host = await connect(players[0]), player = await connect(players[1], app, 'polling')
  const hostJoined = next(host, 'room_update')
  host.emit('join_room', id)
  await hostJoined
  const joined = next(player, 'room_update', payload => payload.players.length === 2)
  player.emit('join_room', id)
  await joined
  const ready = next(host, 'room_update', payload => payload.players.some(p => p.id === player.id && p.ready))
  player.emit('player_ready', id)
  await ready
  if (drain) await drainLobby(players, id, host, player)
  const started = next(host, 'game_started')
  host.emit('start_countdown', id)
  let state = await started
  assert.equal(state.variant, variant)
  if (drain) {
    await control('DRAINING')
    host.disconnect()
    player.disconnect()
    await until(async () => (await control()).sockets === 0, 'disconnected')
    const empty = await control('MAINTENANCE', 409)
    assert.equal(empty.durable.active, 1)
    results.D09 = { sockets: empty.sockets, active: empty.durable.active }
    const a = await rejoin({ id }, players[0])
    const b = await rejoin({ id }, players[1])
    host = a.socket
    player = b.socket
    state = b.state
    assert.ok(state.players.some(p => p.id === host.id))
    assert.ok(state.players.some(p => p.id === player.id))
    results.D05 = { account: true, guest: true }
  }
  const ended = drain ? null : next(host, 'game_ended', () => true, 60000)
  const order = variant === 'ascending' ? [...categories].reverse() : categories
  for (let turn = 0; turn < 26; turn++) {
    const active = state.players[state.currentPlayerIndex]
    const client = active.id === host.id ? host : player
    const rolled = next(client, 'game_update', update => update.rollsLeft === 2)
    client.emit('roll_dice', id)
    await rolled
    const category = order.find(column => active.scoreSheet[column] === null)
    const confirmed = next(client, 'game_update', update => Number.isInteger(update.players.find(p => p.gamePlayerId === active.gamePlayerId).scoreSheet[category]))
    const release = drain && turn === 0 ? await lockRow(id) : null
    if (drain && turn === 1) {
      inject('commit_game_transition', 'dropAfter', args => args.p_kind === 'score')
      blockedReceipt = { id, requests: 0 }
    }
    if (drain && turn === 25) inject('finalize_game_transition', 'before')
    const startTime = performance.now()
    client.emit('choose_score', { roomId: id, category })
    if (release) {
      try {
        await until(() => +sql("select count(*) from pg_stat_activity where wait_event_type='Lock' and query like '%commit_game_transition%';") > 0, 'real score lock')
        const refusal = await control('MAINTENANCE', 409)
        assert.equal(refusal.local.mutations, 1)
        results.D06 = { locked: true, refused: refusal.reasons }
      } finally { await release() }
    }
    if (drain && turn === 1) {
      await until(() => blockedReceipt.requests > 0, 'reconciliation')
      const refusal = await control('MAINTENANCE', 409)
      assert.equal(refusal.local.uncertain, 1)
      results.D07 = { committed: rule.status, refused: refusal.reasons }
      blockedReceipt = undefined
    }
    state = await confirmed
    if (!drain) latencies.push(performance.now() - startTime)
  }
  if (drain) {
    await rule.reached
    const refusal = await control('MAINTENANCE', 409)
    assert.equal(refusal.durable.pending, 1)
    assert.equal((await gameResults(id)).length, 0)
    await restart()
    assert.equal((await control()).mode, 'DRAINING')
    results.D08 = { refused: refusal.reasons, restarted: true }
  } else assert.equal((await ended).reason, 'completed')
  const saved = baseline ? await snapshot(id) : await finalized(id)
  const logs = await actions(id)
  const rows = await gameResults(id)
  assert.equal(logs.length, 26)
  assert.equal(rows.length, 2)
  for (const result of rows) {
    const final = state.players.find(p => p.gamePlayerId === result.game_player_id)
    assert.equal(result.score, final.totalScore)
    assert.deepEqual(saved.state.players.find(p => p.gamePlayerId === result.game_player_id).scoreSheet, final.scoreSheet)
    for (const entry of logs.filter(action => action.game_player_id === result.game_player_id)) {
      assert.equal(entry.score, final.scoreSheet[entry.category])
    }
    if (!result.user_id) assert.equal(result.xp_gained, 0)
    else {
      const after = await profile(result.user_id)
      assert.equal(after.xp, 100 + result.xp_gained)
      assert.equal(after.parties_jouees, 1)
      assert.ok((await awards(result.user_id)).some(award => award.achievement_id === 'play_game'))
    }
  }
  for (const guest of players.filter(identity => identity.guest)) {
    assert.deepEqual(await api('/users?id=eq.' + guest.id + '&select=id'), [])
    assert.deepEqual(await awards(guest.id), [])
  }
  if (drain) await drainEnd(players, id)
  host.disconnect()
  player.disconnect()
  return { variant, guests: guests.filter(Boolean).length, actions: logs.length, finalScores: rows.map(row => row.score), awardedXp: rows.map(row => row.xp_gained) }
}

try {
  await setup()
  if (!baseline) {
    await control('OPEN')
    results.D04 = await fullGame('classic', [true,false], true)
    console.log('D01-D13 PASS')
  } else sql("update public.game_operation set mode='OPEN'")
  for (const test of baseline ? [] : [delayedScore, stopBeforeCommit, rejectedScore, lostScoreReply, concurrency, finishCases]) {
    console.log('Running', test.name)
    await Promise.race([test(), wait(60000, undefined, { ref: false }).then(() => { throw new Error('Timed out: ' + test.name) })])
    console.log(Object.keys(results).at(-1), 'PASS')
  }
  results.T10 = []
  for (const [variant, guests] of [['classic', [false, false]], ['ascending', [true, false]], ['descending', [true, true]]]) {
    results.T10.push(await fullGame(variant, guests))
    console.log('T10', variant, 'PASS')
  }
  latencies.sort((a, b) => a - b)
  const duration = fraction => Math.round(latencies[Math.ceil(fraction * latencies.length) - 1] * 100) / 100
  if (!baseline) results.D14 = Object.keys(results).filter(key => key.startsWith('T'))
  const evidence = { sha, transitions, postgres: sql('SHOW server_version;'), postgrest: '12.2.12', results,
    latencyMs: { count: latencies.length, p50: duration(0.5), p95: duration(0.95), max: duration(1) } }
  console.log(JSON.stringify(evidence))
  if (process.env.CLUB_GUEST_EVIDENCE) writeFileSync(process.env.CLUB_GUEST_EVIDENCE, JSON.stringify(evidence, null, 2) + '\n')
} catch (error) {
  console.error(error)
  if (app) console.error(app.output)
  process.exitCode = 1
} finally {
  releaseCreate?.()
  rule?.release()
  for (const socket of sockets) socket.disconnect()
  await Promise.all([...servers].map(stop))
  if (gateway) {
    gateway.closeAllConnections()
    await new Promise(resolve => gateway.close(resolve))
  }
  if (postgrest) docker('stop', '-t', '1', postgrest)
  if (container) docker('stop', '-t', '1', container)
}
