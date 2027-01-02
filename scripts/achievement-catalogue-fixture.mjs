// A disposable PostgreSQL 17/PostgREST fixture for the local catalogue checks.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const read = file => readFileSync(file, 'utf8')
const databasePassword = randomUUID()
const postgrestKey = randomUUID()
const accountKey = randomUUID()
const guestKey = randomUUID()
const key = jwt.sign({ role: 'service_role' }, postgrestKey, { expiresIn: 3600 })
const users = ['Atlas Club', 'Boreal Club', 'Cobalt Club'].map((name, i) => ({
  name, id: '14000000-0000-4000-8000-00000000000' + (i + 1), email: 'qualif-' + (i + 1) + '@example.invalid',
}))
let db, api, gateway, server, serverExit, origin

function sql(input) {
  return execFileSync('docker', ['exec','-i',db,'psql','-X','-v','ON_ERROR_STOP=1','-U','postgres','-Atq'],
    { input, encoding:'utf8' }).trim()
}

async function until(predicate, timeout = 45000) {
  const end = Date.now() + timeout
  do {
    try { const result = await predicate(); if (result) return result } catch { /* Readiness is retried. */ }
    await delay(100)
  } while (Date.now() < end)
  throw new Error('Démarrage de la fixture indisponible')
}

async function listen(socket) {
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  return socket.address().port
}

async function setup() {
  for (const local of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    assert.ok(!existsSync(local), 'Utiliser un worktree sans fichier d’environnement')
  }
  assert.ok(existsSync('dist/server.js') && existsSync('.next/BUILD_ID'), 'Construire Next.js et le serveur')
  db = docker('run','--rm','-d','-p','127.0.0.1::3000','-e','POSTGRES_PASSWORD=' + databasePassword,'postgres:17')
  await until(() => docker('exec',db,'pg_isready','-h','127.0.0.1','-U','postgres'))
  sql(read('tests/sql/bootstrap.sql'))
  for (const name of readdirSync('supabase/migrations').filter(file => file.endsWith('.sql')).sort()) {
    sql(read('supabase/migrations/' + name))
  }
  sql(read('tests/sql/club_guest_privileges.sql'))
  sql("UPDATE public.game_operation SET mode='OPEN' WHERE singleton;")
  const passwordHash = bcrypt.hashSync(randomUUID(), 10)
  for (const { id, name, email } of users) {
    sql(`INSERT INTO public.users (id,username,parties_jouees,parties_gagnees,avatar_url) VALUES ('${id}','${name}',5,1,null);
      INSERT INTO public.auth_local_users (id,email,password_hash,email_verified) VALUES ('${id}','${email}','${passwordHash}',true);`)
  }

  api = docker('run','--rm','-d','--network','container:' + db,
    '-e','PGRST_DB_URI=postgresql://postgres:' + databasePassword + '@127.0.0.1/postgres',
    '-e','PGRST_DB_ANON_ROLE=anon','-e','PGRST_JWT_SECRET=' + postgrestKey,'postgrest/postgrest:v12.2.12')
  const database = 'http://' + docker('port',db,'3000/tcp')
  await until(async () => (await fetch(database,{signal:AbortSignal.timeout(2000)})).ok)

  gateway = createServer((incoming, outgoing) => {
    if (!incoming.url.startsWith('/rest/v1/')) return outgoing.writeHead(404).end()
    const upstream = request(database + incoming.url.slice(8), {method:incoming.method,headers:incoming.headers}, response => {
      outgoing.writeHead(response.statusCode,response.headers)
      response.pipe(outgoing)
    })
    upstream.on('error', () => outgoing.writeHead(502).end())
    incoming.pipe(upstream)
  })
  const gatewayPort = await listen(gateway)
  const temporary = createServer()
  const port = await listen(temporary)
  await new Promise(resolve => temporary.close(resolve))
  origin = 'http://127.0.0.1:' + port
  const sha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
  server = spawn(process.execPath,['dist/server.js'], {
    env: { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, NODE_ENV:'production', NEXT_TELEMETRY_DISABLED:'1',
      HOSTNAME:'127.0.0.1', PORT:String(port), SUPABASE_URL:'http://127.0.0.1:' + gatewayPort,
      SUPABASE_SERVICE_ROLE_KEY:key, AUTH_JWT_SECRET:accountKey, GUEST_JWT_SECRET:guestKey,
      YAMS_CONTROL_SECRET:randomBytes(32).toString('hex'), YAMS_COMMIT:sha,
    }, stdio:'ignore',
  })
  serverExit = once(server,'close')
  await until(async () => (await fetch(origin + '/api/health',{signal:AbortSignal.timeout(2000)})).ok)
  return origin
}

async function close() {
  if (server) { if (server.exitCode === null) server.kill(); await serverExit }
  if (gateway) { gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve)) }
  for (const id of [api,db]) if (id) docker('stop','-t','1',id)
}

const accountCookie = user => 'yams_auth_token=' + jwt.sign({id:user.id,email:user.email},accountKey,{expiresIn:1200})
const digest = value => createHash('sha256').update(value).digest('hex')
const fixture = { setup, close, accountCookie, sql, users, digest }
export default fixture
