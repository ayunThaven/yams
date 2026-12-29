import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import bcrypt from 'bcryptjs'
import { NextRequest } from 'next/server'
import { POST as reset } from '../app/api/auth/reset-password/route'

test('reset admission is bounded and returns generic errors before hashing', async t => {
  const prior = { RENDER: process.env.RENDER, SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY }
  process.env.RENDER = 'true'
  process.env.SUPABASE_URL = 'http://127.0.0.1:9'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-fixture'
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const token = randomUUID()
  const password = 'fixture-password'
  const counts = new Map<string, number>()
  let precheck = false
  let offline: 'limiter' | 'precheck' | 'transaction' | null = null
  let consumed = false
  let calls = 0
  let hashes = 0
  let active = 0
  let peak = 0
  let release!: () => void
  let bothStarted!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const hashing = new Promise<void>(resolve => { bothStarted = resolve })

  t.mock.method(bcrypt, 'hash', async () => {
    hashes++
    peak = Math.max(peak, ++active)
    if (active === 2) bothStarted()
    try {
      await barrier
      return 'fixture-hash'
    } finally {
      active--
    }
  })
  t.mock.method(globalThis, 'fetch', (input: unknown, init?: RequestInit) => {
    calls++
    const url = new URL(String(input))
    assert.equal(url.origin, 'http://127.0.0.1:9')
    assert.equal(url.search, '')
    const body = JSON.parse(String(init?.body))
    if (url.pathname.endsWith('/consume_auth_rate_limit')) {
      if (offline === 'limiter') return Promise.resolve(Response.json({ message: password }, { status: 503 }))
      const count = (counts.get(body.p_bucket) ?? 0) + 1
      counts.set(body.p_bucket, count)
      return Promise.resolve(Response.json(count <= body.p_limit))
    }
    assert.equal(body.p_token, token)
    if (url.pathname.endsWith('/password_reset_is_usable')) {
      if (offline === 'precheck') return Promise.resolve(Response.json({ message: token }, { status: 503 }))
      assert.deepEqual(Object.keys(body), ['p_token'])
      return Promise.resolve(Response.json(precheck))
    }
    assert.ok(url.pathname.endsWith('/consume_password_reset'))
    assert.equal(body.p_password_hash, 'fixture-hash')
    if (offline === 'transaction') return Promise.resolve(Response.json({ message: token }, { status: 503 }))
    const applied = !consumed
    consumed = true
    return Promise.resolve(Response.json(applied))
  })

  const request = (ip = '192.0.2.1', body: unknown = { token, password }, forwarded = ip) =>
    reset(new NextRequest('http://localhost/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, 'x-forwarded-for': forwarded },
      body: JSON.stringify(body),
    }))

  for (const invalid of [null, { token: 'bad', password }, { token, password: 'é'.repeat(37) },
    { token, password, extra: true }, { token, password: 'x'.repeat(1500) }]) {
    assert.equal((await request(undefined, invalid)).status, 400)
  }
  assert.equal(calls, 0)
  assert.equal(hashes, 0)
  for (let i = 0; i < 5; i++) assert.equal((await request()).status, 400)
  assert.equal((await request(undefined, undefined, '192.0.2.201')).status, 429)
  assert.equal(hashes, 0)

  process.env.RENDER = 'false'
  for (let i = 1; i <= 5; i++) assert.equal((await request('198.51.100.' + i)).status, 400)
  assert.equal((await request('198.51.100.6')).status, 429)
  process.env.RENDER = 'true'

  for (const [index, stage] of (['limiter', 'precheck'] as const).entries()) {
    offline = stage
    const response = await request('198.51.100.' + (10 + index))
    assert.equal(response.status, 503)
    const result = await response.text()
    assert.ok(!result.includes(token) && !result.includes(password))
    assert.equal(hashes, 0)
  }
  offline = null

  counts.clear()
  const start = performance.now()
  const statuses: number[] = []
  for (let i = 1; i <= 40; i += 4) {
    const batch = await Promise.all([0, 1, 2, 3].map(offset => request('203.0.113.' + (i + offset))))
    statuses.push(...batch.map(response => response.status))
  }
  assert.equal(statuses.filter(status => status === 400).length, 30)
  assert.equal(statuses.filter(status => status === 429).length, 10)
  assert.equal(hashes, 0)
  t.diagnostic('40 requêtes locales simulées, concurrence 4, ' + Math.round(performance.now() - start) + ' ms')

  counts.clear()
  precheck = true
  const first = request()
  const second = request()
  try {
    await hashing
    assert.equal((await request()).status, 429)
    assert.equal(peak, 2)
  } finally {
    release()
  }
  assert.deepEqual((await Promise.all([first, second])).map(response => response.status).sort(), [200, 400])
  offline = 'transaction'
  const failed = await request('192.0.2.2')
  assert.equal(failed.status, 503)
  assert.ok(!(await failed.text()).includes(token))
})
