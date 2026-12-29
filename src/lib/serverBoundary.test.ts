import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { NextRequest } from 'next/server'
import { POST as createGame } from '../app/api/games/route'
import { GET as players } from '../app/api/backoffice/players/route'
import { verifyPassword, generateJwt, verifyJwtToken } from './authServer'

test('game creation rejects missing, invalid and expired cookies before database access', async () => {
  process.env.AUTH_JWT_SECRET = randomUUID()
  const player = { id: randomUUID(), email: 'player@example.invalid' }
  const expired = jwt.sign(player, process.env.AUTH_JWT_SECRET, { expiresIn: -60 })
  for (const cookie of ['', 'yams_auth_token=invalid', 'yams_auth_token=' + expired, 'yams_guest_token=invalid']) {
    const req = new NextRequest('http://localhost/api/games', {
      method: 'POST', headers: { cookie }
    })
    assert.equal((await createGame(req)).status, 401)
  }

  const req = new NextRequest('http://localhost/api/backoffice/players', {
    headers: { cookie: 'yams_auth_token=' + generateJwt(player).token }
  })
  assert.equal((await players(req)).status, 404)
})

test('legacy placeholder is refused even on bcrypt match, fresh passwords work', async t => {
  const sql = readFileSync('supabase/archive/pre_club_guest/013_link_auth_local_with_users.sql', 'utf8')
  const placeholder = sql.match(/\$2a\$[^']+/)?.[0]
  assert.ok(placeholder)
  const fresh = await bcrypt.hash('test-only', 4)
  assert.ok(await verifyPassword('test-only', fresh))
  t.mock.method(bcrypt, 'compare', async () => true)
  assert.equal(await verifyPassword('test-only', placeholder), false)
})


test('account JWTs preserve the V1 signing format and configuration priority', t => {
  const priorAuth = process.env.AUTH_JWT_SECRET
  const priorFallback = process.env.JWT_SECRET
  t.after(() => {
    if (priorAuth === undefined) delete process.env.AUTH_JWT_SECRET
    else process.env.AUTH_JWT_SECRET = priorAuth
    if (priorFallback === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = priorFallback
  })

  const user = { id: randomUUID(), email: 'player@example.invalid' }
  const mainSecret = randomUUID()
  const fallbackSecret = randomUUID()
  const accountToken = jwt.sign(user, mainSecret, { expiresIn: 60 })
  const fallbackToken = jwt.sign(user, fallbackSecret, { expiresIn: 60 })

  process.env.AUTH_JWT_SECRET = mainSecret
  process.env.JWT_SECRET = fallbackSecret
  assert.deepEqual(verifyJwtToken(accountToken), user)
  assert.equal(verifyJwtToken(fallbackToken), null)
  delete process.env.AUTH_JWT_SECRET
  assert.deepEqual(verifyJwtToken(fallbackToken), user)
})

test('a replaced JWT signing key rejects the previous cookie', () => {
  const prior = process.env.AUTH_JWT_SECRET
  try {
    process.env.AUTH_JWT_SECRET = randomUUID()
    const user = { id: randomUUID(), email: 'player@example.invalid' }
    const previous = generateJwt(user).token
    assert.equal(verifyJwtToken(previous)?.id, user.id)
    process.env.AUTH_JWT_SECRET = randomUUID()
    assert.equal(verifyJwtToken(previous), null)
    assert.equal(verifyJwtToken(generateJwt(user).token)?.id, user.id)
  } finally {
    if (prior === undefined) delete process.env.AUTH_JWT_SECRET
    else process.env.AUTH_JWT_SECRET = prior
  }
})

test('paused custom server rejects HTTP and both Socket.IO transports', { timeout: 15_000 }, async t => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      NODE_ENV: 'test', HOSTNAME: '127.0.0.1', PORT: '0', YAMS_MAINTENANCE_MODE: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
  })
  const port = await new Promise<number>((resolve, reject) => {
    let output = ''
    child.once('error', reject)
    child.once('exit', () => reject(new Error('Maintenance process exited before listening')))
    child.stdout.on('data', chunk => {
      output += String(chunk)
      const match = /Maintenance HTTP active on port (\d+)\r?\n/.exec(output)
      if (match) resolve(Number(match[1]))
    })
  })
  const origin = 'http://127.0.0.1:' + port
  assert.equal((await fetch(origin + '/api/auth/login', { method: 'POST' })).status, 503)
  assert.equal((await fetch(origin + '/api/socket/?EIO=4&transport=polling')).status, 503)
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/api/socket/?EIO=4&transport=websocket')
    socket.addEventListener('open', () => {
      socket.close()
      reject(new Error('WebSocket connection accepted during maintenance'))
    }, { once: true })
    socket.addEventListener('error', () => resolve(), { once: true })
  })
})
