// No external database URL is accepted. All fixtures live in disposable containers.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'

const read = file => readFileSync(file, 'utf8')
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const directory = 'supabase/archive/pre_club_guest/'
// The confinement manifest describes V1. Exercise it before adding any V2 objects.
const v2Fixtures = [
  '026_refresh_achievement_rarities.sql', '027_rank_rubis_as_rarest_achievement.sql',
  '028_v2_foundations.sql', '029_guest_mode.sql',
]
const files = readdirSync(directory).filter(name => name.endsWith('.sql') && !v2Fixtures.includes(name)).sort()
const migration = '032_server_only.sql'

function schema(core) {
  const sql = [read('tests/sql/bootstrap.sql')]
  for (const file of files) {
    const source = read(directory + file)
    // Reconcile historical gaps only in the empty fixture. Never replay on a live DB.
    if (/^(005|010)_/.test(file)) sql.push('DROP VIEW public.leaderboard;')
    if (file.startsWith('014_')) sql.push('ALTER TABLE public.games DROP CONSTRAINT games_owner_fkey;')
    if (file.startsWith('021_')) sql.push('ALTER TABLE public.achievements ADD COLUMN is_active boolean DEFAULT true;')
    if (core && /^(018_add|022_backoffice|025_)/.test(file)) {
      if (file.startsWith('022_backoffice')) {
        // Only the score evidence objects exist in this variant.
        for (const pattern of [
          /CREATE TABLE IF NOT EXISTS public\.game_score_actions[\s\S]+?\);/,
          /CREATE OR REPLACE FUNCTION public\.record_score_action_and_snapshot[\s\S]+?\$\$;/
        ]) sql.push(source.match(pattern)[0])
      }
      continue
    }
    if (file === migration) {
      sql.push(read('supabase/audit_server_only.sql'), read('supabase/confine_public_access.sql'),
        read('tests/sql/p0_assertions.sql'), source)
    }
    sql.push(source) // Apply the hotfix twice to check repeatability.
  }
  const placeholder = read(directory + '013_link_auth_local_with_users.sql').match(/\$2a\$[^']+/)[0]
  sql.push(`INSERT INTO public.users(id,username) VALUES ('00000000-0000-0000-0000-000000000032','Recovery fixture');
    INSERT INTO public.auth_local_users(id,email,password_hash,email_verified)
      VALUES ('00000000-0000-0000-0000-000000000032','recovery@example.invalid','${placeholder}',true);
    INSERT INTO public.password_reset_tokens(user_id) VALUES ('00000000-0000-0000-0000-000000000032');`,
    read('supabase/retire_legacy_passwords.sql'), read('supabase/retire_legacy_passwords.sql'),
    read('tests/sql/reset_link_invalidation_seed.sql'),
    read('supabase/invalidate_legacy_reset_links.sql'), read('supabase/invalidate_legacy_reset_links.sql'),
    read('tests/sql/reset_link_invalidation_assertions.sql'),
    read('supabase/audit_server_only.sql'))
  return sql.join('\n') + '\n' + read('tests/sql/security.sql')
}

async function verify(core) {
  const password = randomUUID()
  const db = docker('run','--rm','-d','-p','127.0.0.1::3000','-e','POSTGRES_PASSWORD=' + password,'postgres:17')
  let api
  try {
    for (let i=0; i<60; i++) {
      try { docker('exec',db,'pg_isready','-h','127.0.0.1','-U','postgres'); break }
      catch { await wait(500) }
    }
    execFileSync('docker',['exec','-i',db,'psql','-X','-q','-U','postgres','-v','ON_ERROR_STOP=1'], {
      input: schema(core), stdio: ['pipe','ignore','inherit']
    })
    // An indirect grant must abort the migration, even if direct ACLs are clean.
    const psql = ['exec','-i',db,'psql','-X','-q','-U','postgres','-v','ON_ERROR_STOP=1']
    const run = input => execFileSync('docker',psql,{input, stdio:['pipe','ignore','pipe']})
    run('CREATE ROLE inherited_reader; GRANT SELECT ON public.users TO inherited_reader; GRANT inherited_reader TO anon;')
    assert.throws(() => run(read(directory + migration)), error =>
      String(error.stderr).includes('Inherited privileges on users for anon'))
    run('REVOKE inherited_reader FROM anon;')

    // Restore a logical backup to a separate disposable database with the same role model.
    const dump = execFileSync('docker',['exec',db,'pg_dump','-U','postgres','-Fc'], {maxBuffer: 8 * 1024 * 1024})
    docker('exec',db,'createdb','-U','postgres','yams_restore')
    execFileSync('docker',['exec','-i',db,'pg_restore','-U','postgres','--exit-on-error','-d','yams_restore'],
      {input:dump,stdio:['pipe','ignore','inherit']})
    const afterRestore = docker('exec',db,'psql','-U','postgres','-At','-d','yams_restore','-c',
      "select count(*) from public.auth_local_users u join public.password_reset_tokens t on t.user_id=u.id where u.password_hash = '!yams-password-reset-required' and t.used and u.email = 'recovery@example.invalid'")
    assert.equal(afterRestore,'1')
    execFileSync('docker',[...psql,'-d','yams_restore'],{
      input:read('tests/sql/security.sql'),stdio:['pipe','ignore','inherit'] })
    console.log('Logical restore PASS',core ? 'core' : 'main')

    const secret = randomUUID()
    api = docker('run','--rm','-d','--network','container:' + db,
      '-e','PGRST_DB_URI=postgres://postgres:' + password + '@127.0.0.1/postgres',
      '-e','PGRST_DB_ANON_ROLE=anon','-e','PGRST_JWT_SECRET=' + secret,'postgrest/postgrest:v12.2.12')
    const url = 'http://' + docker('port',db,'3000/tcp')
    for (let i=0; i<40; i++) {
      try { if ((await fetch(url)).ok) break } catch { /* waiting for schema cache */ }
      await wait(250)
    }
    for (const role of ['anon','authenticated','service_role']) {
      const headers = { Authorization: 'Bearer ' + jwt.sign({role},secret,{expiresIn:120}), 'Content-Type':'application/json' }
      for (const resource of ['users','auth_local_users','password_reset_tokens','leaderboard','game_results']) {
        const response = await fetch(url + '/' + resource + '?limit=0',{headers})
        assert.equal(response.status,role === 'service_role' ? 200 : role === 'anon' ? 401 : 403,role + '/' + resource + ' ' + response.status)
      }
      const precheck = await fetch(url + '/rpc/password_reset_is_usable',{headers, method:'POST',
        body: JSON.stringify({p_token:randomUUID()})})
      assert.equal(precheck.status,role === 'service_role' ? 200 : role === 'anon' ? 401 : 403)
      if (role === 'service_role') assert.equal(await precheck.json(),false)
      if (role !== 'service_role') {
        const deniedReset = await fetch(url + '/rpc/consume_password_reset',{headers, method:'POST',
          body: JSON.stringify({p_token:randomUUID(),p_password_hash:'invalid-fixture-hash'})})
        assert.equal(deniedReset.status,role === 'anon' ? 401 : 403)
      }
      const response = await fetch(url + '/rpc/consume_auth_rate_limit',{headers, method:'POST',
        body: JSON.stringify({p_bucket:'fixture',p_limit:2,p_window_seconds:60})})
      assert.equal(response.status,role === 'service_role' ? 200 : role === 'anon' ? 401 : 403)
    }
    if (!core) {
      // Historical V2 SQL is used only to supply the runtime contract to this disposable
      // fixture. Confinement of the combined schema is qualified with the future delta.
      // The fixture's V1 view has a different column order from 026.
      run([
        'DROP VIEW public.achievements_with_rarity_rank;',
        ...v2Fixtures.map(file => read(directory + file)),
        read('supabase/migrations/20261230140000_game_transaction_integrity.sql'),
        'GRANT SELECT ON public.achievements_with_rarity_rank TO service_role;',
        "NOTIFY pgrst, 'reload schema';",
      ].join('\n'))
      const headers = { Authorization: 'Bearer ' + jwt.sign({role:'service_role'}, secret, {expiresIn:120}) }
      let fixtureReady = false
      for (let i=0; i<40; i++) {
        if ((await fetch(url + '/games?select=match_type&limit=0', {headers})).ok) {
          fixtureReady = true
          break
        }
        await wait(250)
      }
      assert.ok(fixtureReady, 'PostgREST did not load the V2 fixture')
      execFileSync(process.execPath,['--import','tsx','tests/server-only.ts'], {
        stdio:'inherit', env: { ...process.env, SUPABASE_URL:url, BREVO_API_KEY:'fixture-only', BREVO_FROM_EMAIL:'test@example.invalid',
          SUPABASE_SERVICE_ROLE_KEY:jwt.sign({role:'service_role'},secret,{expiresIn:120}) }
      })
    }
    console.log('PostgreSQL + PostgREST PASS',core ? 'core' : 'main')
  } finally {
    if (api) docker('stop','-t','1',api)
    docker('stop','-t','1',db)
  }
}
await verify(true)
await verify(false)
