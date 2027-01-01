// Run with node --import tsx scripts/test-backoffice-foundation.mjs after both builds.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import jwt from 'jsonwebtoken'
import { generate } from 'otplib'
import { io } from 'socket.io-client'
import { qualifyAnnouncements } from './test-announcements.mjs'

const read = file => readFileSync(file, 'utf8')
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const hash = text => createHash('sha256').update(text).digest('hex')
const password = randomUUID()
const jwtKey = randomUUID()
const playerKey = randomUUID()
const guestKey = randomUUID()
const adminKey = randomUUID()
const opsKey = randomBytes(32).toString('hex')
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const serviceKey = jwt.sign({ role: 'service_role' }, jwtKey, { expiresIn: 3600 })
const adminEmail = 'polish-ops@example.invalid'
const accountId = randomUUID()
const witnessed = new Set([password, jwtKey, playerKey, guestKey, adminKey, opsKey, serviceKey])
const requests = []
const logs = []
const external = []
let db, api, proxy, child, childExit, browser, origin, databaseOrigin, deviceRead
let phase = 'préparation'
const results = {}
const mark = ids => { for (const id of ids.split(' ')) results[id] = 'PASS' }

async function until(check, label) {
  const end = Date.now() + 45000
  while (Date.now() < end) {
    try { if (await check()) return } catch {}
    await wait(160)
  }
  throw new Error(label)
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

function sql(statement, database = 'postgres') {
  const execution = spawnSync('docker', ['exec', '-i', db, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-Atq', '-d', database],
    { input: statement, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  if (execution.status !== 0) {
    const reason = execution.stderr?.match(/^ERROR:\s+(.+)$/m)?.[1] ?? 'PostgreSQL indisponible'
    throw new Error(reason)
  }
  return execution.stdout.trim()
}

async function http(path, status, { body, cookie, method = body === undefined ? 'GET' : 'POST',
  from = origin, headers = {}, captureStatus = false } = {}) {
  const response = await fetch(origin + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: {
      ...(cookie && { cookie }), ...(method !== 'GET' && { Origin: from }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!captureStatus) assert.equal(response.status, status, method + ' ' + path + ' HTTP ' + response.status + ', attendu ' + status)
  for (const value of response.headers.getSetCookie()) {
    const raw = value.split(';')[0].split('=')[1]
    if (raw?.length > 20) witnessed.add(raw)
  }
  return response
}

function cookie(response, name) {
  const value = response.headers.getSetCookie().find(entry => entry.startsWith(name + '='))
  assert.ok(value, 'Missing cookie ' + name)
  assert.match(value, /; HttpOnly/i)
  assert.match(value, /; Secure/i)
  assert.match(value, /; SameSite=strict/i)
  return value.split(';')[0]
}

const session = (device, response) => device + '; ' + cookie(response, 'yams_bo_session')
const linkTokens = link => {
  const params = new URLSearchParams(new URL(link).hash.slice(1))
  const access = params.get('access'), invitation = params.get('invitation')
  witnessed.add(access)
  if (invitation) witnessed.add(invitation)
  return invitation ? { access, invitation } : { access }
}
function opsHeaders(action, state) {
  const command = [action, state?.instance ?? '-', state?.revision ?? '-', Date.now()].join('.')
  return { 'x-yams-command': command, 'x-yams-signature': createHmac('sha256', opsKey).update(command).digest('hex') }
}

async function operate(action, state, status = 200) {
  const response = await fetch(origin + '/_ops/game', {
    method: 'POST', headers: opsHeaders(action, state), signal: AbortSignal.timeout(10000),
  })
  assert.equal(response.status, status, action)
  return response.json()
}

const expiredAccess = () => {
  const access = randomBytes(32).toString('base64url')
  witnessed.add(access)
  sql("INSERT INTO public.backoffice_access_links(user_id, token_hash, expires_at) SELECT id, '" +
    hash(access) + "', now() - interval '1 minute' FROM public.backoffice_users;")
  return { access }
}
const rpc = (name, body, role) => fetch(databaseOrigin + '/rpc/' + name, {
  method: 'POST', headers: { Authorization: 'Bearer ' + jwt.sign({ role }, jwtKey), 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

async function start(port, shell = false) {
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'production',
    HOSTNAME: '127.0.0.1', PORT: String(port), NEXT_TELEMETRY_DISABLED: '1',
    SUPABASE_URL: 'http://127.0.0.1:' + proxy.address().port, SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    AUTH_JWT_SECRET: playerKey, GUEST_JWT_SECRET: guestKey, YAMS_CONTROL_SECRET: opsKey, YAMS_COMMIT: sha,
    BACKOFFICE_JWT_SECRET: adminKey, BACKOFFICE_TOTP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    ...(shell && { YAMS_MAINTENANCE_MODE: 'true' }),
  }
  witnessed.add(env.BACKOFFICE_TOTP_ENCRYPTION_KEY)
  child = spawn(process.execPath, ['dist/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  childExit = once(child, 'close')
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => logs.push(data.toString()))
  await until(async () => child.exitCode === null &&
    (await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1200) })).status === (shell ? 503 : 200),
  'Démarrage du serveur local')
}

async function stop() {
  if (child) {
    if (child.exitCode === null) child.kill()
    await childExit
    child = null
  }
}

async function setup() {
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    assert.ok(!existsSync(file), 'Utiliser un worktree sans fichier d’environnement')
  }
  const databasePassword = randomUUID()
  witnessed.add(databasePassword)
  db = docker('run', '--rm', '-d', '-p', '127.0.0.1::3000', '-e', 'POSTGRES_PASSWORD=' + databasePassword, 'postgres:17')
  await until(() => !!docker('exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'), 'PostgreSQL')
  sql(read('tests/sql/bootstrap.sql'))
  docker('exec', db, 'createdb', '-U', 'postgres', '-T', 'postgres', 'fresh')
  const files = readdirSync('supabase/migrations').filter(x => x.endsWith('.sql')).sort()
  const foundationIndex = files.findIndex(file => file.endsWith('_backoffice_foundation.sql'))
  assert.ok(foundationIndex >= 0)
  const foundation = files[foundationIndex]
  const migration = file => read('supabase/migrations/' + file)
  for (const file of files.slice(0, foundationIndex)) sql(migration(file))
  sql("UPDATE public.game_operation SET mode='OPEN' WHERE singleton;")
  const sentinel = " SELECT id, username, parties_jouees, parties_gagnees FROM public.users WHERE id = '" + accountId + "';"
  sql("INSERT INTO public.users(id,username,parties_jouees,parties_gagnees) VALUES ('" + accountId + "','Fixture Polish',7,3);")
  const before = sql(sentinel)
  sql(migration(foundation))
  sql("INSERT INTO public.backoffice_invitations(email, role, token_hash, expires_at) VALUES ('history@example.invalid','operator','fixture-history',now()-interval '1 hour');")
  const adminHistory = "SELECT id,email,role,expires_at FROM public.backoffice_invitations WHERE token_hash='fixture-history';"
  const beforeAdmin = sql(adminHistory)
  for (const file of files.slice(foundationIndex + 1)) sql(migration(file))
  assert.equal(sql(adminHistory), beforeAdmin)
  assert.equal(sql(sentinel), before)
  for (const file of files) sql(migration(file), 'fresh')
  const dump = name => docker('exec', db, 'pg_dump', '-U', 'postgres', '--schema-only', '-d', name)
    .split('\n').filter(line => !line.startsWith('\\restrict ') && !line.startsWith('\\unrestrict ')).join('\n')
  assert.equal(hash(dump('postgres')), hash(dump('fresh')), 'Schémas divergents')
  sql(read('tests/sql/club_guest_privileges.sql'))
  assert.equal(sql(`
    SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'backoffice_%'
      AND rowsecurity AND NOT has_table_privilege('public_probe','public.' || tablename,'SELECT')
      AND NOT has_any_column_privilege('anon','public.' || tablename,'SELECT,INSERT,UPDATE,REFERENCES')
      AND NOT has_any_column_privilege('authenticated','public.' || tablename,'SELECT,INSERT,UPDATE,REFERENCES')
      AND NOT has_table_privilege('service_role','public.' || tablename,'DELETE,TRUNCATE');
  `), '7')
  assert.equal(sql(`
    SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname LIKE '%backoffice%' AND NOT p.prosecdef
    AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
    AND NOT has_function_privilege('public_probe',p.oid,'EXECUTE')
    AND NOT has_function_privilege('anon',p.oid,'EXECUTE')
    AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE')
    AND has_function_privilege('service_role',p.oid,'EXECUTE');
  `), '6')
  assert.equal(sql(`SELECT num_nonnulls(to_regclass('public.bug_tickets'),to_regclass('public.bug_ticket_attachments'),
    to_regprocedure('public.backoffice_update_player_stats(uuid,uuid,jsonb,text,uuid,text)'),
    to_regprocedure('public.backoffice_grant_achievement(uuid,uuid,text,text,uuid,text)'),
    to_regprocedure('public.backoffice_revoke_achievement(uuid,uuid,text,text,uuid,text)'));`), '0')
  mark('DB01 DB02 DB03 DB04 DB05 DB07')

  api = docker('run', '--rm', '-d', '--network', 'container:' + db,
    '-e', 'PGRST_DB_URI=postgresql://postgres:' + databasePassword + '@127.0.0.1/postgres',
    '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', 'PGRST_JWT_SECRET=' + jwtKey, 'postgrest/postgrest:v12.2.12')
  databaseOrigin = 'http://' + docker('port', db, '3000/tcp')
  await until(async () => (await fetch(databaseOrigin, { signal: AbortSignal.timeout(1200) })).ok, 'PostgREST')
  for (const role of ['anon', 'authenticated']) {
    const headers = { Authorization: 'Bearer ' + jwt.sign({ role }, jwtKey) }
    const response = await fetch(databaseOrigin + '/backoffice_users?select=id', { headers })
    assert.ok([401, 403, 404].includes(response.status))
    const write = await fetch(databaseOrigin + '/backoffice_users', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}',
    })
    assert.ok([401, 403, 404].includes(write.status))
    const blocked = await rpc('bootstrap_backoffice', { p_email: adminEmail, p_invitation_hash: 'test', p_link_hash: 'test' }, role)
    assert.ok([401, 403, 404].includes(blocked.status))
  }
  mark('DB06')
  // Only forwards to the disposable PostgREST with a loopback-only endpoint.
  proxy = createServer((incoming, outgoing) => {
    if (!incoming.url.startsWith('/rest/v1/')) return outgoing.writeHead(404).end()
    requests.push(incoming.url)
    const forward = () => {
      const upstream = request(databaseOrigin + incoming.url.slice(8), {
        method: incoming.method, headers: incoming.headers,
      }, response => {
        outgoing.writeHead(response.statusCode, response.headers)
        if (response.statusCode >= 400 && incoming.url.includes('announc')) {
          const chunks = []
          response.on('data', chunk => chunks.push(chunk))
          response.on('end', () => {
            try {
              const error = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              logs.push('PostgREST annonces ' + response.statusCode + ' ' + error.code + ' ' + error.message)
            } catch { /* No JSON error. */ }
          })
        }
        response.pipe(outgoing)
      })
      upstream.on('error', () => outgoing.writeHead(502).end())
      incoming.pipe(upstream)
    }
    if (deviceRead && incoming.url.startsWith('/rest/v1/backoffice_devices?')) {
      deviceRead.seen = true
      deviceRead.release = forward
    } else forward()
  })
  await listen(proxy)
  const temporary = createServer()
  const port = await listen(temporary)
  await new Promise(resolve => temporary.close(resolve))
  origin = 'http://127.0.0.1:' + port
  await start(port)
  return port
}

async function openActivationPage(activationLink) {
  if (!process.env.POLISH_PLAYWRIGHT_MODULE) return
  const { chromium } = createRequire(import.meta.url)(process.env.POLISH_PLAYWRIGHT_MODULE)
  browser = await chromium.launch({ executablePath: process.env.POLISH_EDGE, headless: true })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fr-FR' })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) {
      external.push(url.origin)
      return route.abort()
    }
    requests.push(url.pathname + url.search)
    return route.continue()
  })
  const page = await context.newPage()
  const capture = name => page.screenshot({ path: join(process.env.POLISH_CAPTURES, name + '.png') })
  await page.goto(activationLink)
  await page.getByRole('button', { name: 'Continuer', exact: true }).waitFor()
  await capture('appareil')
  return { page, context, capture }
}

async function test(port) {
  phase = 'bootstrap'
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + proxy.address().port
  process.env.SUPABASE_SERVICE_ROLE_KEY = serviceKey
  const bootstrapScript = await import('./bootstrap-backoffice.ts')
  const createInitialAccess = bootstrapScript.createInitialAccess ?? bootstrapScript.default.createInitialAccess
  await assert.rejects(createInitialAccess(adminEmail, 'http://example.invalid'), /HTTPS/)
  const [bootstrap, duplicate] = await Promise.allSettled([
    createInitialAccess(adminEmail, origin), createInitialAccess(adminEmail, origin),
  ])
  const runs = [bootstrap, duplicate]
  assert.equal(runs.filter(result => result.status === 'fulfilled').length, 1)
  const initialLink = runs.find(result => result.status === 'fulfilled').value
  const initial = linkTokens(initialLink)
  assert.equal(sql('SELECT count(*) FROM public.backoffice_users;'), '0')
  assert.equal(sql('SELECT count(*) FROM public.backoffice_devices;'), '0')
  assert.equal(sql("SELECT count(*) FROM public.backoffice_access_links WHERE expires_at > now() AND expires_at <= now() + interval '30 minutes';"), '1')
  mark('BO01 BO02')

  phase = 'activation'
  const view = await openActivationPage(initialLink)
  await http('/api/private-access', 404, { body: { access: initial.access, invitation: randomBytes(32).toString('base64url') } })
  await http('/api/private-access', 404, { body: initial, from: 'https://other.invalid' })
  let firstDevice
  if (view) {
    const [exchange] = await Promise.all([
      view.page.waitForResponse(response => response.url().endsWith('/api/private-access')),
      view.page.getByRole('button', { name: 'Continuer', exact: true }).click(),
    ])
    assert.equal(exchange.status(), 200)
    const device = (await view.context.cookies()).find(value => value.name === 'yams_bo_device')
    assert.ok(device?.httpOnly && device.secure && device.sameSite === 'Strict')
    firstDevice = device.name + '=' + device.value
    witnessed.add(device.value)
    await view.page.waitForURL(origin + '/backoffice/activate')
    await view.page.getByRole('button', { name: 'Configurer le TOTP' }).waitFor()
    await view.capture('activation')
  } else {
    firstDevice = cookie(await http('/api/private-access', 200, { body: initial }), 'yams_bo_device')
  }
  await http('/api/private-access', 404, { body: initial })
  await http('/api/backoffice/auth/me', 401, { cookie: firstDevice })
  mark('BO06 SEC04')
  const setup = await (await http('/api/backoffice/auth/activate', 200, {
    body: { password }, cookie: firstDevice,
  })).json()
  witnessed.add(setup.manualSecret)
  witnessed.add(setup.setupToken)
  const enrolledStep = Math.floor(Date.now() / 30000)
  const otp = (step = enrolledStep) => generate({ secret: setup.manualSecret, epoch: step * 30 + 1 })
  const pending = jwt.decode(setup.setupToken)
  const failedActivation = await rpc('complete_backoffice_activation', {
    p_user_id: pending.sub, p_invitation_id: pending.invitationId, p_device_id: pending.deviceId,
    p_totp_step: enrolledStep, p_recovery_hashes: Array(8).fill(hash(randomUUID())),
  }, 'service_role')
  assert.equal(failedActivation.status, 409)
  assert.equal(sql('SELECT count(*) FROM public.backoffice_recovery_codes;'), '0')
  assert.equal(sql('SELECT count(*) FROM public.backoffice_invitations WHERE used_at IS NOT NULL;'), '0')
  assert.equal(sql('SELECT count(*) FROM public.backoffice_users WHERE totp_enabled;'), '0')
  const activation = await http('/api/backoffice/auth/activate/verify', 200, {
    body: { setupToken: setup.setupToken, code: await otp() }, cookie: firstDevice,
  })
  const recovery = (await activation.json()).recoveryCodes
  assert.equal(recovery.length, 8)
  recovery.forEach(code => witnessed.add(code))
  const activated = session(firstDevice, activation)
  await http('/api/backoffice/auth/activate/verify', 409, {
    body: { setupToken: setup.setupToken, code: await otp() }, cookie: firstDevice,
  })
  await assert.rejects(createInitialAccess(adminEmail, origin), /existe déjà/)
  await http('/api/private-access', 404, { body: expiredAccess() })
  await http('/backoffice', 200, { cookie: activated })
  await http('/api/backoffice/auth/me', 200, { cookie: activated })
  mark('BO03 BO04 BO07 BO10')

  if (view) {
    const sessionRaw = activated.split('; ')[1].split('=')[1]
    await view.context.addCookies([{ name: 'yams_bo_session', value: sessionRaw, url: origin, secure: true, httpOnly: true, sameSite: 'Strict' }])
    await view.page.goto(origin + '/backoffice')
    await view.page.getByRole('link', { name: /Équipe/ }).waitFor()
    await view.capture('accueil')
    await view.page.getByRole('link', { name: /Équipe/ }).click()
    await view.page.getByRole('heading', { name: 'Équipe et appareils' }).waitFor()
    await view.capture('equipe')
    await view.context.close()
  }

  phase = 'connexion et MFA'
  const actor = (await (await http('/api/backoffice/auth/me', 200, { cookie: activated })).json()).user
  const authorized = await (await http('/api/backoffice/team/devices', 201, { body: { userId: actor.id }, cookie: activated })).json()
  const secondLink = linkTokens(authorized.accessUrl)
  const raced = await Promise.all(Array.from({ length: 2 },
    () => http('/api/private-access', 200, { body: secondLink, captureStatus: true })))
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 404])
  const secondDevice = cookie(raced.find(r => r.ok), 'yams_bo_device')
  mark('BO05')
  const login = async (device = firstDevice) => {
    const response = await http('/api/backoffice/auth/login', 200, { body: { email: adminEmail, password }, cookie: device })
    return device + '; ' + cookie(response, 'yams_bo_challenge')
  }
  const challenge = await login()
  await http('/api/backoffice/auth/verify', 400, { body: { code: 'INVALIDE' }, cookie: challenge })
  await http('/api/backoffice/auth/verify', 400, { body: { code: await otp() }, cookie: challenge })
  await http('/api/backoffice/auth/verify', 401, { body: { code: await otp() }, cookie: secondDevice + '; ' + challenge.split('; ')[1] })
  const nowStep = Math.floor(Date.now() / 30000)
  const validTotp = await otp(Math.max(enrolledStep + 1, nowStep))
  const concurrentLogin = await Promise.all(Array.from({ length: 2 }, () =>
    http('/api/backoffice/auth/verify', 200, { body: { code: validTotp }, cookie: challenge, captureStatus: true })))
  assert.deepEqual(concurrentLogin.map(r => r.status).sort(), [200, 400])
  const logged = session(firstDevice, concurrentLogin.find(r => r.ok))
  await http('/api/backoffice/auth/me', 200, { cookie: logged })
  await http('/api/backoffice/auth/logout', 200, { body: {}, cookie: logged })
  await http('/api/backoffice/auth/me', 401, { cookie: logged })
  // Each test phase uses a fresh limiter window in the disposable DB.
  sql('DELETE FROM public.auth_rate_limits;')
  const recovered = session(secondDevice, await http('/api/backoffice/auth/verify', 200, {
    body: { code: recovery[0] }, cookie: await login(secondDevice),
  }))
  await http('/api/backoffice/auth/verify', 400, {
    body: { code: recovery[0] }, cookie: await login(secondDevice),
  })
  assert.equal(sql('SELECT count(*) FROM public.backoffice_recovery_codes WHERE used_at IS NOT NULL;'), '1')
  const firstDeviceId = sql("SELECT id FROM public.backoffice_devices WHERE token_hash = '" + hash(firstDevice.split('=')[1]) + "';")
  await http('/api/backoffice/team/devices?id=' + firstDeviceId, 200, { method: 'DELETE', cookie: recovered })
  await http('/api/backoffice/auth/me', 404, { cookie: logged })
  await http('/api/backoffice/auth/me', 404, { cookie: 'yams_bo_device=invalid; ' + recovered.split('; ')[1] })
  await http('/api/backoffice/auth/me', 404, { cookie: recovered.split('; ')[1] })
  mark('BO08 BO09 BO11 BO12 BO15 SEC03')

  phase = 'isolation et modes'
  const expiredSession = { ...jwt.decode(recovered.split('; ')[1].split('=')[1]), exp: Math.floor(Date.now() / 1000) - 5 }
  const expired = secondDevice + '; yams_bo_session=' + jwt.sign(expiredSession, adminKey)
  await http('/api/backoffice/auth/me', 401, { cookie: expired })
  const userCookie = 'yams_auth_token=' + jwt.sign({ id: accountId, email: 'account@example.invalid' }, playerKey, { expiresIn: 1800 })
  const guestResponse = await http('/api/guest/session', 201, { body: { nickname: 'Invité Polish' } })
  const guestCookie = guestResponse.headers.getSetCookie().find(entry => entry.startsWith('yams_guest_token=')).split(';')[0]
  await http('/api/backoffice/auth/me', 404, { cookie: userCookie })
  await http('/api/backoffice/auth/me', 404, { cookie: guestCookie })
  const status = await operate('STATUS')
  assert.equal(status.mode, 'OPEN')
  await http('/api/backoffice/auth/me', 404, { headers: opsHeaders('STATUS') })
  mark('SEC01 SEC02 SEC08')
  for (const path of ['/backoffice/tickets', '/backoffice/players', '/api/backoffice/tickets', '/api/backoffice/players/' + accountId + '/stats']) {
    await http(path, 404, { cookie: recovered })
    await http(path, 404, { body: {}, method: 'PATCH', cookie: recovered })
  }
  mark('SEC10')
  await http('/api/backoffice/auth/logout', 403, { body: {}, cookie: recovered, from: 'https://other.invalid' })
  sql('DELETE FROM public.auth_rate_limits;')
  for (let attempt = 0; attempt < 7; attempt++) await http('/api/backoffice/auth/login', attempt < 6 ? 400 : 429, {
    body: { email: adminEmail, password: 'mot-de-passe-invalide' }, cookie: secondDevice,
  })
  mark('SEC05')

  for (const actorCookie of [userCookie, guestCookie]) {
    const { game } = await (await http('/api/games', 201, { body: { variant: 'classic' }, cookie: actorCookie })).json()
    assert.equal(game.visibility, 'PRIVATE')
    const socket = io(origin, { path: '/api/socket', transports: ['websocket'], extraHeaders: { cookie: actorCookie },
      timeout: 5000, reconnection: false })
    try {
      await Promise.race([once(socket, 'connect'), once(socket, 'connect_error').then(() => assert.fail('Socket refusé'))])
    } finally { socket.disconnect() }
  }
  mark('SMOKE')

  const draining = await operate('DRAINING', await operate('STATUS'))
  assert.equal(draining.mode, 'DRAINING')
  await http('/api/games', 503, { body: { variant: 'classic' }, cookie: userCookie })
  await http('/api/backoffice/auth/me', 200, { cookie: recovered })
  await http('/api/backoffice/auth/logout', 403, { body: {}, cookie: recovered, from: 'https://other.invalid' })
  deviceRead = { seen: false }
  const inFlight = http('/api/backoffice/auth/me', 200, { cookie: recovered })
  try {
    await until(() => deviceRead.seen, 'Lecture administrative engagée')
    const refusal = await operate('MAINTENANCE', draining, 409)
    assert.ok(refusal.local.http > 0 && refusal.reasons.includes('http'))
  } finally {
    deviceRead.release?.()
    deviceRead = undefined
    await inFlight
  }
  const closed = await operate('MAINTENANCE', await operate('STATUS'))
  assert.equal(closed.mode, 'MAINTENANCE')
  await http('/api/backoffice/auth/logout', 503, { body: {}, cookie: recovered })
  await http('/api/backoffice/announcements', 503, { body: {}, cookie: recovered })
  await http('/api/announcements/' + randomUUID() + '/read', 503, { method: 'POST', cookie: userCookie })
  const blockedAnnouncement = await rpc('mutate_announcement', {
    p_actor: actor.id, p_action: 'create', p_id: null, p_expected_at: null,
    p_fields: { title: 'Maintenance fixture', body: 'Test local', type: 'UPDATE', audience: 'ALL', expires_at: null },
  }, 'service_role')
  assert.equal(blockedAnnouncement.status, 503)
  assert.equal(sql('SELECT count(*) FROM public.announcements;'), '0')
  mark('ANN_MAINTENANCE S07')
  await until(async () => (await fetch(origin + '/api/backoffice/auth/me', { headers: { cookie: recovered } })).status === 503,
    'Maintenance durable visible')
  assert.equal((await operate('OPEN', closed)).mode, 'OPEN')
  await until(async () => (await fetch(origin + '/api/backoffice/auth/me', { headers: { cookie: recovered } })).status === 200,
    'Réouverture locale')
  phase = 'annonces'
  const otherId = randomUUID()
  sql("INSERT INTO public.users(id,username) VALUES ('" + otherId + "','Autre compte Polish');")
  const otherCookie = 'yams_auth_token=' + jwt.sign({ id: otherId, email: 'other@example.invalid' }, playerKey, { expiresIn: 1800 })
  await qualifyAnnouncements({
    origin, databaseOrigin, http, sql, mark, admin: recovered, user: userCookie, guest: guestCookie, other: otherCookie,
    adminId: actor.id, accountId, otherId, jwtKey, browser, evidence: process.env.POLISH_CAPTURES, phase: name => { phase = name },
  })
  phase = 'révocation et coquille'
  sql('UPDATE public.backoffice_users SET session_version=session_version+1; DELETE FROM public.auth_rate_limits;')
  await http('/api/backoffice/auth/me', 404, { cookie: recovered })
  const renewed = session(secondDevice, await http('/api/backoffice/auth/verify', 200, {
    body: { code: recovery[1] }, cookie: await login(secondDevice),
  }))
  assert.equal(sql("SELECT count(DISTINCT action) FROM public.backoffice_audit_logs WHERE action IN ('admin.activated','device.registered','login.succeeded','login.denied','mfa.denied','login.recovered','session.revoked','device.revoked');"), '8')
  sql("UPDATE public.backoffice_users SET disabled_at=now();")
  await http('/api/backoffice/auth/me', 404, { cookie: renewed })
  await http('/api/backoffice/auth/login', 400, { body: { email: adminEmail, password }, cookie: secondDevice })
  mark('BO13 BO14 SEC07')
  await stop()
  await start(port, true)
  await http('/private-access', 503)
  await http('/api/private-access', 503, { body: initial })
  mark('SEC09')

  assert.equal(external.length, 0, 'Requête tierce depuis le parcours administratif')
  const audit = sql("SELECT coalesce(jsonb_agg(to_jsonb(audit)), '[]') FROM public.backoffice_audit_logs audit;")
  const texts = [...requests, ...logs, audit, JSON.stringify(results)].join('\n')
  for (const secret of witnessed) assert.ok(!texts.includes(secret), 'Valeur sensible présente dans une preuve ou une URL')
  for (const key of ['SUPABASE_SERVICE_ROLE_KEY', 'BACKOFFICE_TOTP_ENCRYPTION_KEY', 'BACKOFFICE_JWT_SECRET']) {
    const scan = spawnSync('rg', ['-l', '-F', key, '.next/static'], { stdio: ['ignore', 'pipe', 'pipe'] })
    assert.equal(scan.status, 1, 'Recherche dans le bundle ' + key)
  }
  mark('SEC06 S06')
}

try {
  const port = await setup()
  await test(port)
  console.log(JSON.stringify(results, null, 2))
  if (process.env.POLISH_CAPTURES) writeFileSync(join(process.env.POLISH_CAPTURES, 'resultats.json'), JSON.stringify(results, null, 2) + '\n')
} catch (error) {
  // Avoid assertion diffs of responses, request options and credentials.
  const message = String(error.message).split('\n')[0]
  console.error('Échec ' + phase + ' — ' + message.replace(/[A-Za-z0-9_=-]{20,}/g, '[masqué]'))
  console.error(JSON.stringify(results))
  for (const diagnostic of logs.filter(line => line.startsWith('PostgREST annonces ')).slice(-4)) {
    console.error(diagnostic.replace(/[A-Za-z0-9_=-]{24,}/g, '[masqué]'))
  }
  process.exitCode = 1
} finally {
  await browser?.close()
  await stop()
  if (proxy) {
    proxy.closeAllConnections()
    await new Promise(resolve => proxy.close(resolve))
  }
  for (const id of [api, db]) if (id) docker('stop', '-t', '1', id)
}
