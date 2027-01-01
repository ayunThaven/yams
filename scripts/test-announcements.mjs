import assert from 'node:assert/strict'
import { join } from 'node:path'
import jwt from 'jsonwebtoken'

const root = '/api/backoffice/announcements'
const feed = '/api/announcements'
const subjects = {
  title: 'Annonce Club', body: '## À la table\n\nUne partie **privée**.', type: 'UPDATE', audience: 'ALL', expires_at: null,
}
const markdown = [
  '## À la table', 'Un **mot** et un *autre*.', '- Un point', '1. Une étape',
  '[Yams](https://example.invalid/info) [Interdit](javascript:alert%281%29) [HTTP](http://example.invalid)',
  '[Données](data:text/html;base64,AAAA) [Relatif](/api/auth/me) [Protocole](//example.invalid)',
  '![Illustration](https://example.invalid/pixel)', '<iframe src="https://example.invalid"></iframe>',
  '<script>window.__polishInjected=true</script>', '<img src=x onerror="window.__polishInjected=true">',
].join('\n\n')

export async function qualifyAnnouncements(fixture) {
  const { http, sql, mark, admin, user, other, guest, adminId, accountId, otherId, databaseOrigin, jwtKey, phase } = fixture
  const get = async (path, cookie) => (await (await http(path, 200, { cookie })).json()).data
  const create = async fields => (await (await http(root, 201, { body: { ...subjects, ...fields }, cookie: admin })).json()).data
  const mutate = async (row, action, fields) => (await (await http(root + '/' + row.id, 200, {
    method: 'PATCH', cookie: admin, body: { action, version: row.updated_at, ...(fields && { fields }) },
  })).json()).data
  const remove = (row, status = 200) => http(root + '/' + row.id + '?version=' + encodeURIComponent(row.updated_at), status,
    { method: 'DELETE', cookie: admin })
  const postRead = (row, cookie, status = 200) => http(feed + '/' + row.id + '/read', status, { method: 'POST', cookie })

  phase('annonces — brouillons, audiences et publications')
  const original = await create()
  const draft = await mutate(original, 'edit', { ...subjects, title: 'Bienvenue dans le Club !' })
  assert.equal(draft.status, 'DRAFT')
  assert.equal(draft.published_at, null)
  assert.equal((await get(root + '?status=DRAFT&type=UPDATE', admin))[0].id, draft.id)
  assert.ok(!(await get(feed, user)).some(row => row.id === draft.id))
  mark('A01')
  const all = await mutate(draft, 'publish')
  assert.equal(all.status, 'PUBLISHED')
  assert.ok(Date.now() - Date.parse(all.published_at) < 30_000)
  mark('A02')
  const account = await mutate(await create({ title: 'Pour les comptes', audience: 'ACCOUNTS' }), 'publish')
  const guests = await mutate(await create({ title: 'Pour les invités', audience: 'GUESTS', type: 'INFORMATION' }), 'publish')
  const archived = await mutate(await mutate(await create({ title: 'Archivée', type: 'MAINTENANCE' }), 'publish'), 'archive')
  const expires = await mutate(await create({ title: 'Échue' }), 'publish')
  sql("UPDATE public.announcements SET created_at=now()-interval '4s', published_at=now()-interval '3s', expires_at=now()-interval '2s' WHERE id='" + expires.id + "';")
  const draftOnly = await create({ title: 'Brouillon privé' })
  const eligibleUser = await get(feed, user)
  const eligibleGuest = await get(feed, guest)
  assert.deepEqual(eligibleUser.map(a => a.id), [account.id, all.id])
  assert.deepEqual(eligibleGuest.map(a => a.id), [guests.id, all.id])
  assert.deepEqual(Object.keys(eligibleUser[0]).sort(), ['body','expires_at','id','published_at','title','type'])
  for (const hidden of [archived, expires, draftOnly]) await postRead(hidden, user, 404)
  mark('A03 A04')

  phase('annonces — consultations')
  const reads = await Promise.all([postRead(all, user), postRead(all, user)])
  assert.equal(reads.length, 2)
  assert.equal(sql("SELECT count(*) FROM public.announcement_reads WHERE announcement_id='" + all.id + "';"), '1')
  await postRead(all, guest, 403)
  await postRead(guests, user, 404)
  await http(feed + '/' + all.id + '/read', 400, { method: 'POST', body: { account_id: otherId }, cookie: user })
  await http(feed + '/' + all.id + '/read', 409, { method: 'POST', cookie: other, headers: { 'x-yams-announcement-session': accountId } })
  await http(feed + '?account_id=' + accountId, 200, { cookie: other }).then(async response => {
    assert.ok((await response.json()).data.some(a => a.id === all.id), 'L’identité vient de la session')
  })
  assert.ok(!(await get(feed, user)).some(row => row.id === all.id))
  assert.ok((await get(feed, other)).some(row => row.id === all.id))
  mark('A05 A08 S02')
  const changed = await mutate(all, 'edit', { ...subjects, title: 'Bienvenue dans le Club, édition corrigée' })
  assert.equal(changed.published_at, all.published_at)
  assert.ok(!(await get(feed, user)).some(row => row.id === changed.id))
  mark('A12')

  phase('annonces — autorisations et audit')
  await http(feed, 401)
  const variants = [
    ['', 'GET', undefined], ['', 'POST', subjects],
    ['/' + draftOnly.id, 'PATCH', { action: 'edit', version: draftOnly.updated_at, fields: subjects }],
    ['/' + draftOnly.id, 'PATCH', { action: 'publish', version: draftOnly.updated_at }],
    ['/' + changed.id, 'PATCH', { action: 'archive', version: changed.updated_at }],
    ['/' + draftOnly.id + '?version=' + encodeURIComponent(draftOnly.updated_at), 'DELETE', undefined],
  ]
  for (const [path, method, body] of variants) {
    for (const cookie of [user, guest]) await http(root + path, 404, { method, body, cookie })
  }
  sql("UPDATE public.backoffice_users SET role='operator' WHERE id='" + adminId + "';")
  try {
    for (const [path, method, body] of variants) await http(root + path, 403, { method, body, cookie: admin })
  } finally { sql("UPDATE public.backoffice_users SET role='admin' WHERE id='" + adminId + "';") }
  mark('S01 ANN_ROLES')
  const beforeEmail = sql('SELECT count(*) FROM public.backoffice_invitations;')
  await http('/api/backoffice/team/invitations', 403, { body: { email: 'disabled@example.invalid', role: 'operator' }, cookie: admin })
  assert.equal(sql('SELECT count(*) FROM public.backoffice_invitations;'), beforeEmail)
  mark('ANN_EMAIL_DISABLED')
  for (const extra of [
    { type: 'BAD' }, { audience: 'BAD' }, { body: '  ' }, { title: 'x'.repeat(121) },
    { body: 'x'.repeat(5001) }, { expires_at: '2027-02-31T12:00:00Z' },
    { status: 'PUBLISHED' }, { published_at: '2026-01-01T00:00:00Z' }, { expires_at: '02/02/2027' },
  ]) await http(root, 400, { cookie: admin, body: { ...subjects, ...extra } })
  await http(root, 403, { cookie: admin, body: subjects, from: 'https://other.invalid' })
  await http(feed + '/' + all.id + '/read', 403, { cookie: user, method: 'POST', from: 'https://other.invalid' })
  await http(root + '/' + changed.id, 409, { cookie: admin, method: 'PATCH', body: { action: 'publish', version: changed.updated_at } })
  await http(root + '/' + archived.id, 409, { cookie: admin, method: 'PATCH', body: { action: 'edit', version: archived.updated_at, fields: subjects } })
  await http(root + '/' + changed.id, 409, { cookie: admin, method: 'PATCH', body: { action: 'archive', version: all.updated_at } })
  await remove(changed, 409)
  await remove(draftOnly)
  const past = await create({ expires_at: '2000-01-01T12:00:00.000Z' })
  await http(root + '/' + past.id, 409, { cookie: admin, method: 'PATCH', body: { action: 'publish', version: past.updated_at } })
  await remove(past)
  mark('S05')

  const audit = JSON.parse(sql("SELECT jsonb_agg(a.action ORDER BY a.created_at) FROM public.backoffice_audit_logs a WHERE a.target_id='" + all.id + "';"))
  assert.deepEqual(audit, ['announcement.create','announcement.edit','announcement.publish','announcement.edit'])
  assert.equal(sql("SELECT count(*) FROM public.backoffice_audit_logs WHERE target_type='announcement' AND (actor_id IS DISTINCT FROM '" + adminId + "' OR before_data ?| ARRAY['body','title'] OR after_data ?| ARRAY['body','title']);"), '0')
  assert.equal(sql("SELECT count(*) FROM public.backoffice_audit_logs WHERE action='announcement.delete' AND target_id='" + draftOnly.id + "' AND before_data->>'status'='DRAFT' AND after_data IS NULL;"), '1')
  sql(`CREATE FUNCTION public.fixture_reject_announcement_audit() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'fixture audit rollback'; END $$;
    CREATE TRIGGER fixture_reject_announcement_audit BEFORE INSERT ON public.backoffice_audit_logs
    FOR EACH ROW WHEN (NEW.target_type = 'announcement') EXECUTE FUNCTION public.fixture_reject_announcement_audit();`)
  try {
    await http(root + '/' + changed.id, 503, { cookie: admin, method: 'PATCH',
      body: { action: 'archive', version: changed.updated_at } })
    assert.equal(sql("SELECT status FROM public.announcements WHERE id='" + changed.id + "';"), 'PUBLISHED')
  } finally {
    sql('DROP TRIGGER fixture_reject_announcement_audit ON public.backoffice_audit_logs; DROP FUNCTION public.fixture_reject_announcement_audit();')
  }
  mark('ANN_AUDIT')

  for (const actor of ['anon', 'authenticated']) {
    const headers = { Authorization: 'Bearer ' + jwt.sign({ role: actor }, jwtKey), 'Content-Type': 'application/json' }
    for (const table of ['announcements','announcement_reads']) {
      const read = await fetch(databaseOrigin + '/' + table, { headers })
      const write = await fetch(databaseOrigin + '/' + table, { method: 'POST', headers, body: '{}' })
      assert.ok([401,403,404].includes(read.status) && [401,403,404].includes(write.status))
    }
    const rpc = await fetch(databaseOrigin + '/rpc/read_announcement', {
      method: 'POST', headers, body: JSON.stringify({ p_account: accountId, p_id: all.id }),
    })
    assert.ok([401,403,404].includes(rpc.status))
  }
  assert.equal(sql(`SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename IN ('announcements','announcement_reads')
    AND rowsecurity AND NOT has_any_column_privilege('public_probe','public.'||tablename,'SELECT,INSERT,UPDATE');`), '2')
  assert.equal(sql(`SELECT count(*) FROM pg_proc WHERE oid IN ('public.read_announcement(uuid,uuid)'::regprocedure,
    'public.mutate_announcement(uuid,text,uuid,timestamptz,jsonb)'::regprocedure)
      AND NOT prosecdef AND proconfig=ARRAY['search_path=pg_catalog, pg_temp']
      AND NOT has_function_privilege('public_probe',oid,'EXECUTE');`), '2')
  mark('S03')

  if (fixture.browser) await browserScenarios(fixture, { create, mutate, all: changed, account, guests, get })
}

const sizes = [[1920,1080], [1366,768], [768,1024], [390,844], [360,800]]
async function browserScenarios(f, { create, mutate, all, account, guests, get }) {
  const { browser, http, origin, admin, user, other, guest, evidence, mark, phase } = f
  const capture = async (page, name) => {
    if (evidence) await page.screenshot({path:join(evidence, name + '.png')})
  }
  async function context(cookie, options) {
    const browserContext = await browser.newContext({ locale: 'fr-FR', ...options })
    await browserContext.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    if (cookie) await browserContext.addCookies(cookie.split('; ').map(pair => ({
      name: pair.slice(0, pair.indexOf('=')), value: pair.slice(pair.indexOf('=') + 1),
      url: origin, secure: true, httpOnly: true, sameSite: 'Strict',
    })))
    return browserContext
  }
  async function dimensions(page, dialog, name) {
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height })
      const box = await dialog.boundingBox()
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1, name)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Débordement sur ' + name)
      if ([1366, 360].includes(width)) await capture(page, name + '-' + width)
    }
  }

  phase('annonces — gestion et Markdown dans Edge')
  const ops = await context(admin)
  const backoffice = await ops.newPage()
  await backoffice.setViewportSize({ width: 1366, height: 768 })
  await backoffice.goto(origin + '/backoffice/announcements')
  await backoffice.getByRole('table').waitFor()
  for (const [width, height] of sizes) {
    await backoffice.setViewportSize({ width, height })
    assert.ok(await backoffice.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Débordement sur la liste')
    if ([1366, 360].includes(width)) await capture(backoffice, 'liste-' + width)
  }
  await backoffice.getByRole('button', { name: 'Nouvelle annonce' }).click()
  const editor = backoffice.getByRole('form', { name: 'Éditeur d’annonce' })
  await editor.getByRole('textbox', { name: 'Titre', exact: true }).fill('Prévisualisation locale')
  await editor.getByRole('textbox', { name: 'Contenu Markdown' }).fill(markdown + '\n\n' + 'Long paragraphe. '.repeat(130))
  for (const [width, height] of sizes) {
    await backoffice.setViewportSize({ width, height })
    assert.ok(await editor.evaluate(node => node.scrollWidth <= node.clientWidth), 'Débordement sur l’éditeur')
    if ([1366, 360].includes(width)) await capture(backoffice, 'editeur-' + width)
  }
  await backoffice.getByRole('button', { name: 'Prévisualiser' }).click()
  const preview = backoffice.getByRole('dialog')
  const content = preview.locator('.club-announcement-markdown')
  await content.getByRole('link', { name: 'Yams' }).waitFor()
  assert.equal(await content.getByRole('link').count(), 1)
  assert.equal(await content.getByRole('link').getAttribute('href'), 'https://example.invalid/info')
  assert.equal(await content.locator('iframe,script,form,img').count(), 0)
  assert.equal(await content.locator('strong,em,ul,ol').count(), 4)
  assert.equal(await backoffice.evaluate(() => !!window.__polishInjected), false)
  await dimensions(backoffice, preview, 'previsualisation')
  await assert.doesNotReject(() => preview.getByRole('button', { name: 'Fermer l’aperçu' }).click())
  await editor.getByRole('button', { name: 'Enregistrer le brouillon' }).click()
  const createdRow = backoffice.getByRole('row').filter({ hasText: 'Prévisualisation locale' })
  await createdRow.waitFor()
  backoffice.once('dialog', confirmation => confirmation.dismiss())
  await createdRow.getByRole('button', { name: 'Publier' }).click()
  await createdRow.getByText('Brouillon', { exact: true }).waitFor()
  backoffice.once('dialog', confirmation => confirmation.accept())
  await createdRow.getByRole('button', { name: 'Publier' }).click()
  await createdRow.getByText('Publiée', { exact: true }).waitFor()
  backoffice.once('dialog', confirmation => confirmation.accept())
  await createdRow.getByRole('button', { name: 'Archiver' }).click()
  await createdRow.getByText('Archivée', { exact: true }).waitFor()
  await capture(backoffice, 'liste-apres-edition')
  mark('ANN_GUI_ACTIONS')
  mark('S04')
  await ops.close()

  phase('annonces — hall et mémorisation dans Edge')
  const second = await mutate(await create({ title: 'En tête de file', audience: 'ACCOUNTS',
    body: markdown + '\n\n' + 'Long paragraphe. '.repeat(130) }), 'publish')
  const accountBrowser = await context(user)
  const page = await accountBrowser.newPage()
  await page.goto(origin + '/dashboard')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('heading', { name: second.title }).waitFor()
  assert.equal(await dialog.count(), 1)
  assert.equal(await dialog.getByText('Annonce 1 sur 2').count(), 1)
  assert.equal(await dialog.getByRole('heading', { name: all.title }).count(), 0)
  assert.equal(await dialog.getByRole('link', { name: 'Yams' }).getAttribute('href'), 'https://example.invalid/info')
  await dimensions(page, dialog, 'annonce')
  const scroll = dialog.locator('.club-announcement-scroll')
  assert.ok(await scroll.evaluate(node => node.scrollHeight > node.clientHeight))
  await page.keyboard.press('Tab')
  assert.ok(await dialog.evaluate(node => node.contains(document.activeElement)))
  const read = page.waitForResponse(response => response.url().endsWith('/' + second.id + '/read'))
  await page.keyboard.press('Escape')
  assert.equal((await read).status(), 200)
  await dialog.waitFor({ state: 'hidden' })
  assert.ok((await get(feed, user)).some(a => a.id === account.id))
  await accountBrowser.close()
  const newBrowser = await context(user)
  const newPage = await newBrowser.newPage()
  await newPage.goto(origin + '/dashboard')
  await newPage.getByRole('dialog').getByRole('heading', { name: account.title }).waitFor()
  assert.equal(await newPage.getByRole('heading', { name: second.title }).count(), 0)
  assert.equal(await newPage.getByRole('heading', { name: all.title }).count(), 0)
  mark('A06 A09')
  await newBrowser.close()

  const guestBrowser = await context(guest)
  const guestPage = await guestBrowser.newPage()
  await guestPage.goto(origin + '/play')
  await guestPage.getByRole('dialog').getByRole('heading', { name: guests.title }).waitFor()
  await guestPage.getByRole('button', { name: 'Fermer l’annonce' }).click()
  const storage = await guestPage.evaluate(() => JSON.parse(localStorage.getItem('yams:guest-announcement-reads:v1')))
  assert.deepEqual(storage, [guests.id])
  await guestPage.reload()
  await guestPage.getByRole('dialog').getByRole('heading', { name: all.title }).waitFor()
  mark('A07')
  await guestBrowser.close()

  const unavailable = await context(other)
  await unavailable.route('**/api/announcements', route => route.fulfill({ status: 503, body: '{}' }))
  const fallback = await unavailable.newPage()
  const unavailableResponse = fallback.waitForResponse(response => response.url().endsWith(feed))
  await fallback.goto(origin + '/dashboard')
  assert.equal((await unavailableResponse).status(), 503)
  await fallback.getByRole('heading', { name: 'Créer une partie' }).waitFor()
  assert.equal(await fallback.getByRole('dialog').count(), 0)
  await unavailable.close()

  const failedRead = await context(other)
  await failedRead.route('**/api/announcements/*/read', route => route.fulfill({ status: 503, body: '{}' }))
  const readPage = await failedRead.newPage()
  await readPage.goto(origin + '/dashboard')
  await readPage.getByRole('dialog').getByRole('heading', {name: second.title}).waitFor()
  const rejected = readPage.waitForResponse(response => response.url().endsWith('/' + second.id + '/read'))
  await readPage.keyboard.press('Escape')
  assert.equal((await rejected).status(), 503)
  await readPage.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.ok((await get(feed, other)).some(a => a.id === second.id))
  await failedRead.close()

  const blockedStorage = await context()
  await blockedStorage.addInitScript(() => {
    Storage.prototype.getItem = Storage.prototype.setItem = () => { throw new Error('fixture storage disabled') }
  })
  const blockedPage = await blockedStorage.newPage()
  await blockedPage.goto(origin + '/play')
  await blockedPage.getByLabel('Votre pseudo').fill('Invité sans stockage')
  await blockedPage.getByRole('button', { name: 'Entrer en invité' }).click()
  await blockedPage.getByRole('dialog').getByRole('heading', { name: guests.title }).waitFor()
  await blockedPage.getByRole('dialog').getByRole('button', { name: 'Lire la suivante' }).click()
  await blockedPage.getByRole('dialog').getByRole('heading', { name: all.title }).waitFor()
  await blockedPage.getByRole('dialog').getByRole('button', { name: 'Compris' }).click()
  await blockedPage.getByRole('dialog').waitFor({ state: 'hidden' })
  mark('A11')
  await blockedStorage.close()

  phase('annonces — compte à rebours, partie active et reconnexion')
  const hostContext = await context(user)
  const guestContext = await context(guest)
  const host = await hostContext.newPage()
  const visitor = await guestContext.newPage()
  let readsInGame = 0
  for (const gamePage of [host, visitor]) gamePage.on('request', request => {
    if (request.url().endsWith(feed)) readsInGame++
  })
  const { game } = await (await http('/api/games', 201, { body: { variant: 'classic' }, cookie: user })).json()
  const gameUrl = origin + '/game/' + game.id
  await host.goto(gameUrl)
  await host.getByRole('button', { name: 'Commencer la partie' }).waitFor()
  await visitor.goto(gameUrl)
  await visitor.getByRole('button', { name: 'Je suis prêt' }).click()
  await host.getByRole('button', { name: 'Commencer la partie' }).click()
  const late = await mutate(await create({ title: 'Parution pendant la partie' }), 'publish')
  for (const gamePage of [host, visitor]) await gamePage.getByRole('heading', { name: /Votre lancer|Au tour de/ }).first().waitFor()
  await visitor.reload()
  await visitor.getByRole('heading', { name: /Votre lancer|Au tour de/ }).first().waitFor()
  assert.equal(readsInGame, 0)
  assert.equal(await visitor.getByRole('heading', { name: late.title }).count(), 0)
  await visitor.goto(origin + '/play')
  await visitor.getByRole('dialog').getByRole('heading', { name: late.title }).waitFor()
  mark('A10')
  await hostContext.close()
  await guestContext.close()
}
