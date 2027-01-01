// All connections are created by this script and use disposable Docker instances.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as wait } from 'node:timers/promises'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { probeV1 } from '../tests/club-guest-v1-rollback.mjs'

const read = file => readFileSync(file, 'utf8')
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const cli = process.env.CLUB_GUEST_SUPABASE_CLI || 'supabase'
const migrations = readdirSync('supabase/migrations').filter(x => x.endsWith('.sql')).sort()
assert.deepEqual(migrations, ['20261229121906_post_hotfix_baseline.sql', '20261229121911_club_guest.sql', '20261230140000_game_transaction_integrity.sql', '20261231120000_game_drain.sql', '20270101204554_backoffice_foundation.sql', '20270101211211_announcements.sql'])
const [baseFile, deltaFile, integrityFile] = migrations
const catalog = read('tests/sql/post_hotfix_catalog.sql')
const delta = read('supabase/migrations/' + deltaFile)
const baseline = read('supabase/migrations/' + baseFile)
const known = JSON.parse(delta.match(/expected constant jsonb := '([^']+)'/)[1])
const workspace = mkdtempSync(joinPath(tmpdir(),'yams-club-guest-cli-'))

function runCli(...args) {
  const { stdout, stderr, status, error } = spawnSync(cli, ['--workdir',workspace,...args], {
    encoding: 'utf8', env: {...process.env, SUPABASE_ACCESS_TOKEN:'', SUPABASE_DB_PASSWORD:'', SUPABASE_YES:''},
  })
  // The CLI can print a successful dry-run plan to stderr.
  const output = [stdout, stderr].filter(Boolean).join('\n')
  if (status !== 0 || error) {
    throw new Error((output || error?.message || 'Supabase CLI failed').replaceAll(containerPassword, '[fixture password]'))
  }
  return args[0] === '--version' ? stdout : output
}
const containerPassword = randomUUID()
let container
const dbUrl = name => 'postgresql://postgres:' + containerPassword + '@' + docker('port',container,'5432/tcp') + '/' + name
const cliname = name => '--remote=' + dbUrl(name)
const psqlArgs = name => ['exec','-i',container,'psql','-X','-v','ON_ERROR_STOP=1','-U','postgres','-d',name,'-Atq']
const psql = (name, sql, singleTransaction = false) => execFileSync('docker',
  [...psqlArgs(name), ...(singleTransaction ? ['-1'] : [])], { input: sql, encoding: 'utf8' }).trim()
const schema = name => Object.fromEntries(psql(name, catalog).split('\n').map(line => line.split('|')))
const digest = name => psql(name, [
  ['users'], ['auth_local_users'], ['password_reset_tokens'], ['email_verification_tokens'],
  ['auth_rate_limits'], ['user_achievements'], ['game_snapshots'],
  ['games','visibility','match_type','guest_owner_session_id','legacy_hostless'],
  ['game_players','id','guest_session_id'], ['game_results','game_player_id'], ['game_score_actions','game_player_id'],
].map(([table,...added]) =>
  'SELECT md5(coalesce(string_agg(v, chr(10) ORDER BY v COLLATE "C"),\'\')) FROM ' +
  '(SELECT (to_jsonb(t)' + added.map(c => " - '" + c + "'").join('') + ')::text AS v FROM public.' + table + ' t) s;'
).join('\n'))
const active = migrations.map(file => file.slice(0, 14))
const versions = name => psql(name,'SELECT version FROM supabase_migrations.schema_migrations ORDER BY version;').split('\n')
const owner = '10000000-0000-4000-8000-000000000001'
const syntheticBase = 'club_base'
const syntheticRestore = 'club_restore'
let api

async function until(check, label) {
  for (let i=0; i<80; i++) {
    if (await check()) return
    await wait(125)
  }
  throw new Error(label)
}

try {
  mkdirSync(joinPath(workspace,'supabase','migrations'),{recursive:true})
  copyFileSync('supabase/transition.config.toml',joinPath(workspace,'supabase','config.toml'))
  for (const file of migrations) copyFileSync('supabase/migrations/'+file,joinPath(workspace,'supabase','migrations',file))
  assert.equal(runCli('--version').trim(),'3.8.0')
  container = docker('run','--rm','-d','-p','127.0.0.1::5432','-p','127.0.0.1::3000',
    '-e','POSTGRES_PASSWORD=' + containerPassword,'postgres:17')
  await until(() => {
    try { docker('exec',container,'pg_isready','-h','127.0.0.1','-U','postgres'); return true }
    catch { return false }
  }, 'PostgreSQL readiness')
  psql('postgres', read('tests/sql/bootstrap.sql'))
  for (const name of [syntheticBase, 'club_fixture', syntheticRestore]) {
    docker('exec',container,'createdb','-U','postgres','-T',name===syntheticRestore ? 'template1' : 'postgres',name)
    psql(name,'GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;')
  }

  // A. Apply both canonical versions using the actual CLI.
  const planA = runCli('db','push',cliname(syntheticBase),'--skip-vault','--dry-run')
  for (const file of migrations) assert.ok(planA.includes(file))
  const startA = performance.now()
  runCli('db','push',cliname(syntheticBase),'--skip-vault','--yes')
  assert.deepEqual(versions(syntheticBase), active)
  const targetCatalog = schema(syntheticBase)
  assert.equal(psql(syntheticBase,"SELECT count(*) FROM public.users"),'0')
  console.log('A fresh schema and registry PASS', Math.round(performance.now()-startA), 'ms')

  // B. Require observed production fingerprints on a synthetic post-035 fixture,
  // then prove that its logical backup restores to the same catalog and data.
  psql('club_fixture',baseline)
  assert.deepEqual(schema('club_fixture'),known)
  psql('club_fixture',read('tests/sql/club_guest_history.sql'),true)
  const initialData = digest('club_fixture')
  const resetFingerprint = name => psql(name,
    "select md5(pg_get_functiondef('public.consume_password_reset(uuid,text)'::regprocedure) || pg_get_functiondef('public.password_reset_is_usable(uuid)'::regprocedure));")
  const expectedReset = resetFingerprint('club_fixture')
  const dump = execFileSync('docker',['exec',container,'pg_dump','-U','postgres','-Fc','club_fixture'], {maxBuffer: 8*1024*1024})
  execFileSync('docker',['exec','-i',container,'pg_restore','-U','postgres','--exit-on-error','-d',syntheticRestore],{input:dump})
  assert.deepEqual(schema(syntheticRestore),known)
  assert.equal(digest(syntheticRestore),initialData)
  assert.equal(psql(syntheticRestore,"SELECT to_regclass('supabase_migrations.schema_migrations') IS NULL"),'t')

  // An intentional structural drift is rejected with a CLI transaction and does
  // not mark the delta as applied. Restore exactly the last attested state.
  assert.ok(runCli('migration','list',cliname(syntheticRestore)).includes(active[0]))
  runCli('migration','repair',active[0],'--status','applied',cliname(syntheticRestore),'--yes')
  assert.deepEqual(schema(syntheticRestore),known)
  assert.deepEqual(versions(syntheticRestore),[active[0]])
  const planB = runCli('db','push',cliname(syntheticRestore),'--skip-vault','--dry-run')
  assert.ok(planB.includes(deltaFile) && planB.includes(integrityFile) && planB.includes(migrations[3]) && !planB.includes(baseFile))
  psql(syntheticRestore,'ALTER TABLE public.games ALTER COLUMN max_players SET DEFAULT 5;')
  assert.throws(() => runCli('db','push',cliname(syntheticRestore),'--skip-vault','--yes'),
    err => err.message.includes('Unexpected post-Hotfix catalog groups'))
  assert.deepEqual(versions(syntheticRestore),[active[0]])
  assert.equal(psql(syntheticRestore,"SELECT to_regclass('public.guest_sessions') IS NULL"),'t')
  psql(syntheticRestore,'ALTER TABLE public.games ALTER COLUMN max_players SET DEFAULT 4;')
  assert.deepEqual(schema(syntheticRestore),known)

  const addedReference = "INSERT INTO public.achievements (id,name,description,image_path,rarity,category) VALUES ('fixture_unmapped','Fixture','Fixture','/fixture','Silver','action');"
  psql(syntheticRestore,addedReference)
  const beforeCatalogueFailure = psql(syntheticRestore,"SELECT md5(jsonb_agg(to_jsonb(a) ORDER BY id)::text) FROM public.achievements a;")
  assert.throws(() => runCli('db','push',cliname(syntheticRestore),'--skip-vault','--yes'),
    err => err.message.includes('Achievement rarity migration is missing'))
  assert.equal(psql(syntheticRestore,"SELECT md5(jsonb_agg(to_jsonb(a) ORDER BY id)::text) FROM public.achievements a;"),beforeCatalogueFailure)
  assert.deepEqual(schema(syntheticRestore),known)
  assert.deepEqual(versions(syntheticRestore),[active[0]])
  psql(syntheticRestore,"DELETE FROM public.achievements WHERE id='fixture_unmapped';")

  // Wait for a migration blocked on an existing transaction, cancel exactly
  // that backend, and compare the schema and data before retrying.
  const lockTag = 'club_guest_holding_lock'
  const holdingLock = spawn('docker',psqlArgs(syntheticRestore),
    {stdio:['pipe','ignore','pipe']})
  const heldExit = new Promise((resolve,reject) => {
    holdingLock.on('error',reject); holdingLock.on('close',resolve)
  })
  holdingLock.stdin.end("SET application_name='"+lockTag+"'; BEGIN; LOCK TABLE public.games IN ACCESS SHARE MODE; SELECT pg_sleep(30); ROLLBACK;")
  let pending
  try {
    await until(() => psql(syntheticRestore,
      "SELECT count(*) FROM pg_stat_activity WHERE application_name='"+lockTag+"' AND wait_event='PgSleep';")==='1',
    'lock fixture readiness')
    const migrationTag = 'club_guest_interrupted_migration'
    const child = spawn('docker',psqlArgs(syntheticRestore),{stdio:['pipe','ignore','pipe']})
    let interruption = ''
    child.stderr.on('data', data => { interruption += String(data) })
    pending = new Promise((resolve,reject) => { child.on('error',reject); child.on('close',resolve) })
    child.stdin.end("SET application_name='"+migrationTag+"';\n"+delta)
    await until(() => psql(syntheticRestore,
      "SELECT count(*) FROM pg_stat_activity WHERE application_name='"+migrationTag+"' AND wait_event_type='Lock';")==='1',
    'migration did not await relation lock')
    assert.equal(psql(syntheticRestore,
      "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name='"+migrationTag+"';"),'t')
    assert.notEqual(await pending,0)
    assert.match(interruption,/canceling statement due to user request/)
  } finally {
    psql(syntheticRestore,"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='"+lockTag+"';")
    await heldExit
    if (pending) await pending
  }
  assert.deepEqual(schema(syntheticRestore),known)
  assert.equal(digest(syntheticRestore),initialData)
  assert.deepEqual(versions(syntheticRestore),[active[0]])
  console.log('B drift and interruption rollback PASS')

  const startB = performance.now()
  runCli('db','push',cliname(syntheticRestore),'--skip-vault','--yes')
  const msB = Math.round(performance.now()-startB)
  assert.deepEqual(versions(syntheticRestore),active)
  assert.deepEqual(schema(syntheticRestore),targetCatalog)
  assert.equal(resetFingerprint(syntheticRestore),expectedReset)
  psql(syntheticRestore,read('tests/sql/club_guest_privileges.sql'))
  assert.equal(digest(syntheticRestore),initialData)
  assert.equal(psql(syntheticRestore, "SELECT count(*) FROM public.achievements WHERE id='create_private_game' AND NOT is_active"),'1')
  assert.equal(psql(syntheticRestore, "SELECT count(*) FROM public.user_achievements WHERE achievement_id='create_private_game'"),'7')
  assert.equal(psql(syntheticRestore, "SELECT count(*) FROM public.achievements WHERE id='top_10' AND is_active"),'1')
  assert.equal(psql(syntheticRestore, "SELECT to_regclass('public.user_ratings') IS NULL AND to_regclass('public.rating_history') IS NULL"),'t')
  assert.match(runCli('db','push',cliname(syntheticRestore),'--skip-vault','--dry-run'),/up to date/i)
  assert.ok(runCli('migration','list',cliname(syntheticRestore)).includes(active[1]))
  console.log('B restore, data, catalog equality, registry and retry PASS', msB, 'ms')

  // Simulate a committed DDL transaction whose registry entry was lost. Repair
  // is metadata-only in both directions. Never rerun a committed delta.
  runCli('migration','repair',active[1],'--status','reverted',cliname(syntheticBase),'--yes')
  assert.deepEqual(schema(syntheticBase),targetCatalog)
  assert.deepEqual(versions(syntheticBase),active.filter(version => version !== active[1]))
  runCli('migration','repair',active[1],'--status','applied',cliname(syntheticBase),'--yes')
  assert.deepEqual(versions(syntheticBase),active)
  assert.deepEqual(schema(syntheticBase),targetCatalog)
  console.log('Metadata-only repair after simulated loss of committed version PASS')

  const secret = randomUUID()
  api = docker('run','--rm','-d','--network','container:'+container,
    '-e','PGRST_DB_URI=postgresql://postgres:'+containerPassword+'@127.0.0.1/'+syntheticRestore,
    '-e','PGRST_DB_ANON_ROLE=anon','-e','PGRST_JWT_SECRET='+secret,'postgrest/postgrest:v12.2.12')
  const root = 'http://' + docker('port',container,'3000/tcp')
  await until(async () => { try { return (await fetch(root)).ok } catch { return false } },'PostgREST readiness')
  const auth = role => jwt.sign({role},secret,{expiresIn:600})
  const headers = role => ({Authorization:'Bearer '+auth(role),'Content-Type':'application/json'})
  const json = async (path, body, expected=200) => {
    const response = await fetch(root+path, {signal:AbortSignal.timeout(10000),...(body===undefined ? {} : {method:'POST',body:JSON.stringify(body)}),headers:headers('service_role')})
    const data = await response.text()
    assert.equal(response.status,expected,path + ': ' + data)
    return data ? JSON.parse(data) : null
  }
  for (const [role, denied] of [['anon',401],['authenticated',403]]) {
    for (const relation of ['game_operation','achievements','achievements_with_rarity_rank','auth_local_users','auth_rate_limits',
      'email_verification_tokens','game_players','game_results','game_score_actions','game_snapshots','games',
      'guest_sessions','leaderboard','password_reset_tokens','user_achievements','users']) {
      const response = await fetch(root+'/'+relation+'?limit=0',{headers:headers(role)})
      assert.equal(response.status,denied,role+'/'+relation)
    }
    const rpcs = {
      control_game_operation:{p_revision:0,p_target:'OPEN',p_memory:{}},
      join_casual_game:{p_game_id:'none',p_user_id:owner,p_guest_session_id:null,p_player_name:'Fixture'},
      password_reset_is_usable:{p_token:randomUUID()},
      consume_password_reset:{p_token:randomUUID(),p_password_hash:'synthetic-only'},
      finalize_game:{p_game_id:'none',p_results:[]},
      commit_game_transition:{p_game_id:'none',p_state:{},p_expected_version:0,p_turn_expires_at:null,p_kind:'start',p_action:null},
      reconcile_game_transition:{p_game_id:'none',p_expected_version:0,p_mutation_id:randomUUID()},
      finalize_game_transition:{p_game_id:'none',p_results:[],p_reason:'completed'},
    }
    for (const [name,args] of Object.entries(rpcs)) {
      const response = await fetch(root+'/rpc/'+name,{method:'POST',headers:headers(role),body:JSON.stringify(args)})
      assert.equal(response.status,denied,role+'/'+name)
    }
  }

  assert.equal((await json('/rpc/control_game_operation',{p_revision:0,p_target:null,p_memory:{}})).mode,'MAINTENANCE')
  psql(syntheticRestore,"UPDATE public.game_operation SET mode='OPEN'")
  const reset = psql(syntheticRestore,'SELECT token FROM public.password_reset_tokens WHERE user_id=\''+owner+'\';')
  assert.equal(await json('/rpc/password_reset_is_usable',{p_token:reset}),true)
  const contenders = await Promise.all(['synthetic-a','synthetic-b'].map(value => bcrypt.hashSync(value,10)).map(p_password_hash =>
    json('/rpc/consume_password_reset',{p_token:reset,p_password_hash})))
  assert.deepEqual(contenders.sort(),[false,true])
  assert.equal(await json('/rpc/password_reset_is_usable',{p_token:reset}),false)

  const v1Artifact = process.env.CLUB_GUEST_V1_ARTIFACT
  const verifyV1 = (phase, guestCookie) => v1Artifact
    ? probeV1({root, key:auth('service_role'), owner, guestCookie, phase, artifact:v1Artifact})
    : Promise.resolve()
  if (!v1Artifact) console.log('V1 binary skipped: CLUB_GUEST_V1_ARTIFACT is missing')
  await verifyV1('before guest writes')

  const oldSnapshot = (await json('/game_snapshots?game_id=eq.H0000084&select=game_id,state'))[0]
  const hydrate = {p_game_id:oldSnapshot.game_id,p_user_id:owner,p_player_name:'Fixture account 1'}
  const canonical = await json('/rpc/ensure_user_game_player',hydrate)
  assert.equal(await json('/rpc/ensure_user_game_player',hydrate),canonical)
  assert.equal(oldSnapshot.state.players[0].userId,owner)

  const [guest,otherGuest] = [randomUUID(),randomUUID()]
  const guestCookie = 'yams_guest_token='+jwt.sign({kind:'GUEST',guestSessionId:guest},randomUUID(),{expiresIn:600})
  await json('/guest_sessions',[guest,otherGuest].map((id,i)=>({
    id,nickname:'Fixture guest '+i,expires_at:new Date(Date.now()+3600_000).toISOString(),
  })),201)
  await json('/games',[{id:'MIXED001',owner,guest_owner_session_id:null,variant:'classic',status:'waiting'},
    {id:'GUEST001',owner:null,guest_owner_session_id:guest,variant:'ascending',status:'waiting'}],201)
  const join = (p_game_id,p_user_id,p_guest_session_id) => json('/rpc/join_casual_game',
    {p_game_id,p_user_id,p_guest_session_id,p_player_name:'Ignored fixture label'})
  const [mixedGuest,dupe] = await Promise.all([join('MIXED001',null,guest),join('MIXED001',null,guest)])
  assert.equal(mixedGuest,dupe)
  const mixedUser = await join('MIXED001',owner,null)
  const guestA = await join('GUEST001',null,guest)
  const guestB = await join('GUEST001',null,otherGuest)
  const action = {p_game_id:'MIXED001',p_game_player_id:mixedGuest,p_player_name:'Guest',p_turn_number:1,
    p_category:'ones',p_dice_values:[1,2,3,4,5],p_score:1,p_total_after:1,p_yams_face:null,
    p_state:{roomId:'MIXED001',gameStatus:'playing',players:[{gamePlayerId:mixedGuest,guestSessionId:guest}]},p_turn_expires_at:null}
  assert.equal(await json('/rpc/save_game_snapshot',{
    p_game_id:action.p_game_id,p_state:action.p_state,p_expected_version:0,p_turn_expires_at:null,
  }),1)
  await json('/rpc/record_player_score_action_and_snapshot',{...action,p_expected_version:0},409)
  assert.deepEqual(await json('/game_score_actions?game_id=eq.MIXED001'),[])
  assert.deepEqual(await json('/game_snapshots?game_id=eq.MIXED001&select=version,state'),[{version:1,state:action.p_state}])
  assert.equal(await json('/rpc/record_player_score_action_and_snapshot',{...action,p_expected_version:1}),2)
  assert.equal(await join('MIXED001',null,guest),mixedGuest)

  const result = (game_player_id,user_id,won) => ({
    game_player_id,user_id,won,player_name:'Fixture',score:40,abandoned:false,yams_count:0,
    score_sheet:{},reason:'completed',
  })
  const before = await json('/users?id=eq.'+owner+'&select=xp,parties_jouees')
  const mixed = {p_game_id:'MIXED001',p_results:[result(mixedUser,owner,true),result(mixedGuest,null,false)]}
  const concurrent = await Promise.all([json('/rpc/finalize_game',mixed),json('/rpc/finalize_game',mixed)])
  assert.equal(concurrent.filter(x=>x.first_completion).length,1)
  assert.deepEqual(await json('/rpc/finalize_game',mixed),{first_completion:false,processed_user_ids:[]})
  await verifyV1('after mixed finalization and V2 snapshot score',guestCookie)
  const preAbandon = {p_game_id:'GUEST001',p_game_player_id:guestB,p_player_name:'Fixture',
    p_score:40,p_won:false,p_abandoned:true,p_yams_count:0,p_yams_faces:[],p_xp_gained:999,
    p_score_sheet:{},p_reason:'abandon'}
  assert.equal(await json('/rpc/record_player_game_result',preAbandon),true)
  assert.equal(await json('/rpc/record_player_game_result',preAbandon),false)
  const guestGame = {p_game_id:'GUEST001',p_results:[result(guestA,null,true),
    {...result(guestB,null,false),abandoned:true,reason:'abandon'}]}
  assert.deepEqual(await json('/rpc/finalize_game',guestGame),{first_completion:true,processed_user_ids:[]})
  const after = await json('/users?id=eq.'+owner+'&select=xp,parties_jouees')
  assert.equal(after[0].parties_jouees,before[0].parties_jouees+1)
  assert.equal(after[0].xp,before[0].xp+29)
  const guestResults = await json('/game_results?user_id=is.null&select=xp_gained,game_players!inner(guest_session_id)')
  assert.equal(guestResults.length,3)
  assert.ok(guestResults.every(row=>row.xp_gained===0 && row.game_players.guest_session_id))
  console.log('PostgREST cache, client denial, resets, canonical join, score rollback and finalization PASS')
  await verifyV1('after guest-only finalization',guestCookie)
  await json('/games',{id:'LEGACY01',owner,variant:'classic',status:'waiting'},201)
  const legacyResult = {p_game_id:'LEGACY01',p_user_id:owner,p_player_name:'Fixture',
    p_score:20,p_won:false,p_abandoned:false,p_yams_count:0,p_yams_faces:[],p_xp_gained:2,
    p_score_sheet:{},p_reason:'completed'}
  assert.equal(await json('/rpc/record_canonical_game_result',legacyResult),true)
  assert.equal(await json('/rpc/record_canonical_game_result',legacyResult),false)
  const legacyRows = await json('/game_results?game_id=eq.LEGACY01&select=user_id,game_player_id')
  assert.equal(legacyRows.length,1)
  assert.ok(legacyRows[0].user_id===owner && legacyRows[0].game_player_id)
  assert.equal((await json('/users?id=eq.'+owner+'&select=xp'))[0].xp,after[0].xp+2)
  console.log('Legacy result and guest early-abandon RPCs PASS')
  const advisors = runCli('db','advisors',cliname(syntheticRestore),'--level','warn','--fail-on','none')
  console.log('Local Advisor output:', advisors.trim())
} finally {
  if (api) docker('stop','-t','1',api)
  if (container) docker('stop','-t','1',container)
  rmSync(workspace,{recursive:true,force:true})
}
