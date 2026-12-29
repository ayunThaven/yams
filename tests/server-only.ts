import { generate } from 'otplib'
import bcrypt from 'bcryptjs'
import { mock } from 'node:test'
import { POST as staffLogin } from '../src/app/api/backoffice/auth/login/route'
import { POST as staffVerify } from '../src/app/api/backoffice/auth/verify/route'
import { GET as history } from '../src/app/api/history/route'
import { POST as register } from '../src/app/api/auth/register/route'
import { POST as requestReset } from '../src/app/api/auth/request-reset/route'
import { requireBackoffice } from '../src/lib/backofficeAuth'
import { createTotpEnrollment, encryptTotpSecret, hashOpaqueToken } from '../src/lib/backofficeCrypto'
import { hashPassword } from '../src/lib/authServer'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { play } from './socket-boundary'
import { registerUser, confirmEmailToken, authenticateUser, getUserProfileById, generateJwt } from '../src/lib/authServer'
import { createAdminClient } from '../src/lib/supabase/admin'
import { POST as logout } from '../src/app/api/auth/logout/route'
import { POST as reset } from '../src/app/api/auth/reset-password/route'
import { POST as createGame } from '../src/app/api/games/route'
import { POST as createTicket } from '../src/app/api/tickets/route'
import { GET as readTicket } from '../src/app/api/tickets/[id]/route'
import { PATCH as patchStats } from '../src/app/api/backoffice/players/[id]/stats/route'

async function verify() {
  const base = process.env.SUPABASE_URL
  if (!base || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('Local test server required')
  // Supabase's gateway strips this prefix before forwarding to PostgREST.
  process.env.NEXT_PUBLIC_BASE_URL = 'https://recovery.example.invalid'
  const delivered: URL[] = []
  let limiterUnavailable = false
  let expireBeforeConsume: (() => Promise<void>) | undefined
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input))
    if (url.href === 'https://api.brevo.com/v3/smtp/email') {
      const body = JSON.parse(String(init?.body)) as { textContent: string; to: { email: string }[] }
      assert.equal(body.to[0].email, 'player@example.invalid')
      const resetLink = body.textContent.match(/https:\/\/[^\s]+/)?.[0]
      assert.ok(resetLink)
      delivered.push(new URL(resetLink))
      return Promise.resolve(new Response('{}', { status: 201 }))
    }
    assert.ok(url.origin === base && url.pathname.startsWith('/rest/v1/'))
    if (limiterUnavailable && url.pathname === '/rest/v1/rpc/consume_auth_rate_limit') {
      return Promise.resolve(Response.json({ code: 'fixture_unavailable' }, { status: 503 }))
    }
    url.pathname = url.pathname.slice('/rest/v1'.length)
    if (url.pathname === '/rpc/consume_password_reset' && expireBeforeConsume) {
      const expire = expireBeforeConsume
      expireBeforeConsume = undefined
      return expire().then(() => realFetch(url, { ...init, redirect: 'error' }))
    }
    return realFetch(url, { ...init, redirect: 'error' })
  }
  process.env.AUTH_JWT_SECRET = randomUUID()
  const db = createAdminClient()!
  const email = 'player@example.invalid'
  const password = randomUUID()
  const registration = await registerUser({ email, password, username: 'Fixture' })
  await assert.rejects(authenticateUser(email, password), /non vérifié/)
  const { id } = await confirmEmailToken(registration.emailVerificationToken)
  await assert.rejects(confirmEmailToken(registration.emailVerificationToken))
  assert.equal((await authenticateUser(email, password)).user.id, id)
  assert.equal((await getUserProfileById(id)).username, 'Fixture')
  const fresh = randomUUID()
  const request = (body: object, token = '') => new NextRequest('http://localhost/api', {
    method: 'POST', headers: { cookie: 'yams_auth_token=' + token }, body: JSON.stringify(body)
  })
  process.env.RENDER = 'true'
  const consume = (body: object, source = '192.0.2.8') => reset(new NextRequest('http://localhost/api/auth/reset-password', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': source }, body: JSON.stringify(body),
  }))
  const askReset = (address = email) => requestReset(new NextRequest('http://untrusted.example.invalid/api/auth/request-reset', {
    method: 'POST', headers: { 'x-forwarded-for': '192.0.2.1' }, body: JSON.stringify({ email: address })
  }))
  const countResetTokens = async () => {
    const { count } = await db.from('password_reset_tokens').select('used', { count: 'exact', head: true })
      .eq('user_id', id).throwOnError()
    return count
  }

  for (let i = 0; i < 5; i++) assert.equal((await register(request({}))).status, 400)
  assert.equal((await register(request({}))).status, 429)

  const beforeRequest = await countResetTokens()
  limiterUnavailable = true
  assert.equal((await askReset()).status, 503)
  limiterUnavailable = false
  assert.equal(await countResetTokens(), beforeRequest)
  assert.equal(delivered.length, 0)
  const accepted = await askReset()
  assert.equal(accepted.status, 200)
  const unknownAccount = await askReset('unknown@example.invalid')
  assert.equal(unknownAccount.status, 200)
  assert.deepEqual(await unknownAccount.json(), await accepted.json())
  for (let i = 0; i < 3; i++) assert.equal((await askReset('unknown@example.invalid')).status, 200)
  assert.equal((await askReset()).status, 429)
  assert.equal(await countResetTokens(), (beforeRequest ?? 0) + 1)
  assert.equal(delivered.length, 1)
  const [resetLink] = delivered
  assert.equal(resetLink.origin, 'https://recovery.example.invalid')
  assert.equal(resetLink.pathname, '/reset-password')
  assert.equal(resetLink.search, '')
  const issued = new URLSearchParams(resetLink.hash.slice(1)).get('token')
  assert.ok(issued)

  const { data: expired } = await db.from('password_reset_tokens').insert({
    user_id: id, expires_at: new Date(0).toISOString()
  }).select('token').single().throwOnError()
  const { data: undated } = await db.from('password_reset_tokens').insert({
    user_id: id, expires_at: null
  }).select('token').single().throwOnError()
  const { data: used } = await db.from('password_reset_tokens').insert({ user_id: id, used: true })
    .select('token').single().throwOnError()
  const hashSpy = mock.method(bcrypt, 'hash')
  for (const invalid of [randomUUID(), expired!.token, undated!.token, used!.token]) {
    const denied = await consume({ token: invalid, password: fresh })
    assert.equal(denied.status, 400)
    assert.deepEqual(await denied.json(), { error: 'Lien de réinitialisation invalide ou expiré.' })
  }
  assert.equal(hashSpy.mock.callCount(), 0)
  hashSpy.mock.restore()
  const { data: expiring } = await db.from('password_reset_tokens').insert({ user_id: id })
    .select('token').single().throwOnError()
  expireBeforeConsume = async () => {
    await db.from('password_reset_tokens').update({ expires_at: new Date(0).toISOString() })
      .eq('token', expiring!.token).throwOnError()
  }
  assert.equal((await consume({ token: expiring!.token, password: fresh }, '192.0.2.9')).status, 400)
  assert.equal(expireBeforeConsume, undefined)
  assert.equal((await db.rpc('password_reset_is_usable', { p_token: expiring!.token }).throwOnError()).data, false)
  assert.equal((await authenticateUser(email, password)).user.id, id)

  await db.rpc('unlock_achievement',{p_user_id:id,p_achievement_id:'create_game'}).throwOnError()
  const profile = await getUserProfileById(id)
  const readAchievements = async () => (await db.from('user_achievements').select('achievement_id')
    .eq('user_id', id).throwOnError()).data
  const achievements = await readAchievements()
  assert.ok(achievements?.length)

  const competitor = randomUUID()
  const responses = await Promise.all([fresh, competitor].map(password =>
    consume({ token: issued, password }, '192.0.2.10')
  ))
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400])
  const winner = responses[0].status === 200 ? fresh : competitor
  const loser = winner === fresh ? competitor : fresh
  assert.equal((await consume({ token: issued, password: loser }, '192.0.2.10')).status, 400)
  await assert.rejects(authenticateUser(email, loser), /Identifiants invalides/)
  await assert.rejects(authenticateUser(email, password), /Identifiants invalides/)
  const { token, user } = await authenticateUser(email, winner)
  assert.equal(user.id, id)
  assert.deepEqual(await getUserProfileById(id), profile)
  assert.deepEqual(await readAchievements(), achievements)
  console.log('Password recovery PASS (simulated email, rate limiting, one-time concurrent reset, profile preserved)')
  const other = { id: randomUUID(), email: 'other@example.invalid' }
  await db.from('users').insert({ id: other.id, username: 'Teammate' }).throwOnError()
  const otherToken = generateJwt(other).token
  for (const variant of ['classic', 'ascending', 'descending']) {
    const response = await createGame(request({ variant, owner: other.id }, token))
    assert.equal(response.status, 201)
    const { game } = await response.json()
    assert.equal(game.owner, id)
    await play(db, game.id, token, otherToken)
  }
  assert.equal((await (await history(request({}, token))).json()).data.length, 3)
  const outsider = generateJwt({ id: randomUUID(), email: 'outsider@example.invalid' }).token
  assert.deepEqual((await (await history(request({}, outsider))).json()).data, [])
  const response = await createTicket(request({ title: 'Fixture', description: 'Ticket fixture' }, token))
  assert.equal(response.status, 201)
  const ticket = { params: Promise.resolve({ id: (await response.json()).data.id }) }
  assert.equal((await readTicket(request({}, token), ticket)).status, 200)
  assert.equal((await readTicket(request({}, otherToken), ticket)).status, 404)
  assert.equal((await patchStats(request({ values: { xp: 1 } }, token), { params: Promise.resolve({ id }) })).status, 404)
  assert.equal((await logout()).cookies.get('yams_auth_token')?.value, '')
  process.env.BACKOFFICE_JWT_SECRET = randomUUID()
  process.env.BACKOFFICE_TOTP_ENCRYPTION_KEY = randomBytes(32).toString('hex')
  const staff = { id: randomUUID(), email: 'staff@example.invalid', role: 'operator' as const }
  const device = randomUUID()
  const enrollment = createTotpEnrollment(staff.email)
  await db.from('backoffice_users').insert({ ...staff, password_hash: await hashPassword(fresh), totp_enabled: true,
    totp_secret_encrypted: encryptTotpSecret(enrollment.secret) }).throwOnError()
  await db.from('backoffice_devices').insert({ user_id: staff.id, token_hash: hashOpaqueToken(device),
    expires_at: new Date(Date.now() + 60000).toISOString() }).throwOnError()
  const staffPost = (body: object, challenge?: string) => new NextRequest('http://localhost/api', {
    method: 'POST', headers: { origin: 'http://localhost', cookie: 'yams_bo_device=' + device +
      (challenge ? '; yams_bo_challenge=' + challenge : '') }, body: JSON.stringify(body)
  })
  const challenge = (await staffLogin(staffPost({ email: staff.email, password: fresh }))).cookies.get('yams_bo_challenge')
  assert.ok(challenge?.value)
  assert.equal((await staffVerify(staffPost({ code: 'INVALID' }, challenge.value))).status, 400)
  const code = await generate({ secret: enrollment.secret })
  const session = (await staffVerify(staffPost({ code }, challenge.value))).cookies.get('yams_bo_session')?.value
  assert.ok(session)
  const staffReq = new NextRequest('http://localhost/api', { headers: {
    cookie: 'yams_bo_device=' + device + '; yams_bo_session=' + session
  } })
  assert.equal((await requireBackoffice(staffReq)).user?.id, staff.id)
  assert.equal((await requireBackoffice(staffReq, 'admin')).response?.status, 403)
  await db.from('backoffice_users').update({ session_version: 2 }).eq('id', staff.id).throwOnError()
  assert.equal((await requireBackoffice(staffReq)).response?.status, 404)
  const recoveryUser = '00000000-0000-0000-0000-000000000032'
  await assert.rejects(authenticateUser('recovery@example.invalid', fresh), /Identifiants invalides/)
  const recoveryToken = await db.from('password_reset_tokens').insert({user_id: recoveryUser}).select('token').single().throwOnError()
  assert.equal((await consume({token: recoveryToken.data!.token, password:fresh}, '192.0.2.11')).status, 200)
  assert.equal((await authenticateUser('recovery@example.invalid', fresh)).user.id,recoveryUser)
  await db.from('auth_rate_limits').update({ attempts: 0, window_started_at: new Date().toISOString() })
    .eq('bucket', 'reset-consume:global').throwOnError()
  const boundedLoad = mock.method(bcrypt, 'hash')
  const started = performance.now()
  const statuses: number[] = []
  for (let i = 1; i <= 40; i += 4) {
    const responses = await Promise.all([0, 1, 2, 3].map(offset =>
      consume({ token: randomUUID(), password: fresh }, '203.0.113.' + (i + offset)),
    ))
    statuses.push(...responses.map(response => response.status))
  }
  assert.equal(statuses.filter(status => status === 400).length, 30)
  assert.equal(statuses.filter(status => status === 429).length, 10)
  assert.equal(boundedLoad.mock.callCount(), 0)
  boundedLoad.mock.restore()
  console.log('Reset load PASS: 40 local requests, concurrency 4, 30 prechecks, 10 limited, zero bcrypt, '
    + Math.round(performance.now() - started) + ' ms')
  console.log('Auth, games, room authorization and tickets PASS')
}
void verify()
