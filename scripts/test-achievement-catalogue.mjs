// End-to-end catalogue checks against the locally built server and disposable data.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { io } from 'socket.io-client'
import { once } from 'node:events'
import fixture from './achievement-catalogue-fixture.mjs'

const sizes = [[1920,1080],[1366,768],[768,1024],[390,844],[360,800]]
const results = {}
const mark = ids => { for (const id of ids.split(' ')) results[id] = 'PASS' }
let browser
const out = process.argv[2]

async function smoke(origin, cookie, label) {
  const response = await fetch(origin + '/api/games', {
    method:'POST', headers:{Origin:origin, Cookie:cookie, 'Content-Type':'application/json'},
    body:JSON.stringify({variant:'classic'}),
  })
  assert.equal(response.status, 201, label)
  const {game} = await response.json()
  assert.equal(game.visibility, 'PRIVATE')
  const socket = io(origin, {path:'/api/socket',transports:['websocket'],extraHeaders:{cookie},timeout:5000,reconnection:false})
  try { await Promise.race([once(socket,'connect'),once(socket,'connect_error').then(() => assert.fail(label))]) }
  finally { socket.disconnect() }
}

async function run() {
  const origin = await fixture.setup()
  const [unlockedLater, historical] = fixture.users
  const cookie = fixture.accountCookie(unlockedLater)
  const otherCookie = fixture.accountCookie(historical)
  const route = id => '/api/users/' + id + '/achievements'
  const response = (path, session = cookie) => fetch(origin + path, {headers: session ? {Cookie:session} : {}})
  const catalogue = async (id, session) => {
    const fetched = await response(route(id) + '?all=1', session)
    assert.equal(fetched.status, 200)
    assert.match(fetched.headers.get('cache-control'), /private.*no-store/)
    assert.ok(fetched.headers.get('vary')?.split(',').some(value => value.trim().toLowerCase() === 'cookie'))
    return (await fetched.json()).data
  }
  const sources = JSON.parse(fixture.sql(`SELECT jsonb_agg(a ORDER BY rarity_rank, name, id) FROM public.achievements_with_rarity_rank a;`))
  const rubies = sources.filter(row => row.rarity === 'Rubis')
  const catalogueDigest = fixture.digest(JSON.stringify(sources))
  assert.equal(sources.length, 35)
  assert.equal(rubies.length, 4)
  const art = JSON.parse(readFileSync('src/server/medal-art.json', 'utf8'))
  assert.ok(sources.every(row => art[row.image_path]))
  const ruby = rubies[0]
  fixture.sql(`INSERT INTO public.user_achievements(user_id,achievement_id,unlocked_at)
    VALUES ('${historical.id}','${ruby.id}','2024-01-01T12:00:00Z');`)
  const historicDigest = fixture.sql(`SELECT id||'|'||achievement_id||'|'||unlocked_at FROM public.user_achievements WHERE user_id='${historical.id}';`)
  const locked = await catalogue(unlockedLater.id, cookie)
  assert.equal(locked.length, sources.length)
  for (const [index, original] of sources.entries()) {
    const {achievement, unlocked_at} = locked[index]
    for (const url of Object.values(achievement.art)) assert.match(url, /^\/images\/medals\/[a-f0-9]{20}\.webp$/)
    assert.deepEqual(achievement.art, art[original.image_path])
    if (original.rarity !== 'Rubis') {
      assert.equal(achievement.id, original.id)
      assert.equal(achievement.name, original.name, 'Ordre ou nom modifié')
      assert.equal(achievement.description, original.description)
      assert.equal(achievement.rarity, original.rarity)
      assert.equal(achievement.secret, false)
      continue
    }
    assert.equal(achievement.rarity, 'Rubis')
    assert.match(achievement.id, /^secret-[a-f0-9]{20}$/)
    assert.equal(unlocked_at, null)
    assert.equal(achievement.name, 'Succès secret')
    assert.ok(achievement.secret)
    assert.equal(JSON.stringify(locked).includes(original.description), false)
    assert.equal(JSON.stringify(locked).includes('"' + original.id + '"'), false)
    for (const field of ['objective','target','category','progress','counter','created_at']) assert.ok(!(field in achievement))
    assert.equal((await response(original.image_path, null)).status, 404)
    const legacy = await fetch(origin + '/_next/image?url=' + encodeURIComponent(original.image_path) + '&w=96&q=75', {
      headers: { Accept: 'image/webp' },
    })
    assert.ok([400,404].includes(legacy.status), 'Anciens chemins Rubis encore servis')
    const served = await response(achievement.image_path, null)
    assert.equal(served.status, 200)
    assert.match(served.headers.get('cache-control'), /public, max-age=31536000, immutable/)
    assert.match(served.headers.get('content-type'), /image\/webp/)
  }
  mark('RUBIS01 RUBIS02 RUBIS03 RUBIS06 RUBIS09')

  const historicalCatalogue = await catalogue(historical.id, otherCookie)
  const unlocked = historicalCatalogue.find(item => item.achievement.id === ruby.id)
  assert.equal(unlocked.achievement.name, ruby.name)
  assert.equal(unlocked.achievement.description, ruby.description)
  assert.equal(unlocked.achievement.secret, false)
  assert.equal(unlocked.unlocked_at.slice(0, 10), '2024-01-01')
  assert.equal((await response(route(historical.id) + '?all=1', null)).status, 401)
  assert.equal((await response(route(historical.id) + '?all=1', cookie)).status, 403)
  assert.equal((await response(route(historical.id), cookie)).status, 403)
  assert.equal((await catalogue(unlockedLater.id, cookie)).filter(row => row.achievement.secret).length, 4)
  mark('RUBIS05 RUBIS07')

  const guest = await fetch(origin + '/api/guest/session', {method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({nickname:'Invité Catalogue'}),
  })
  assert.equal(guest.status, 201)
  const guestCookie = guest.headers.getSetCookie().find(value => value.startsWith('yams_guest_token=')).split(';')[0]
  assert.equal((await response(route(historical.id) + '?all=1', guestCookie)).status, 401)
  const surfaces = ['/dashboard', '/profile', '/api/auth/me', '/api/users/' + unlockedLater.id + '/profile', '/play']
  for (const path of surfaces) {
    const html = await (await response(path)).text()
    assert.ok(!rubies.some(row => html.includes(row.description) || html.includes(row.image_path)))
  }
  const bundle = readdirSync('.next/static', {recursive:true}).filter(file => /\.(js|json|map)$/.test(file))
  for (const file of bundle) {
    const js = readFileSync(join('.next/static',file),'utf8')
    assert.ok(!rubies.some(row => js.includes(row.description) || js.includes(row.image_path)), 'Référence Rubis dans ' + file)
  }
  mark('RUBIS08')

  const { chromium } = createRequire(import.meta.url)(process.env.POLISH_PLAYWRIGHT_MODULE)
  browser = await chromium.launch({executablePath:process.env.POLISH_EDGE,headless:true})
  const context = await browser.newContext({locale:'fr-FR',viewport:{width:1366,height:768},reducedMotion:'reduce'})
  const equals = cookie.indexOf('=')
  await context.addCookies([{name:cookie.slice(0,equals),value:cookie.slice(equals+1),url:origin, httpOnly:true}])
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  const page = await context.newPage()
  await page.goto(origin + '/dashboard')
  assert.equal(await page.locator('.club-table-preview').count(), 0)
  const open = page.getByRole('button',{name:/Voir tous les succès/})
  const grid = page.locator('.club-collection-dialog')
  const proof = name => page.screenshot({path:join(out,name+'.png')})
  // Block only derivatives, so interaction is verified with all artwork still pending.
  let release
  const artwork = new Promise(resolve => { release = resolve })
  const block = async route => { await artwork; await route.continue().catch(() => {}) }
  await context.route('**/images/medals/*', block)
  await open.click()
  const first = grid.locator('.club-achievement-medal').first()
  await first.waitFor()
  await first.click()
  const detail = page.locator('.club-achievement-detail')
  await detail.waitFor()
  assert.equal(await detail.locator('img').evaluate(img => img.naturalWidth), 0)
  await page.keyboard.press('Escape')
  await detail.waitFor({state:'hidden'})
  assert.ok(await first.evaluate(el => document.activeElement === el))
  release()
  await context.unroute('**/images/medals/*', block)
  mark('PERF02')

  const secretCard = grid.getByRole('button',{name:'Succès secret — Rubis — Non débloqué', exact:true}).first()
  await secretCard.scrollIntoViewIfNeeded()
  await secretCard.click()
  await detail.getByRole('heading',{name:'Succès secret',exact:true}).waitFor()
  assert.equal(await detail.locator('img').getAttribute('alt'), '')
  assert.match(await detail.locator('img').getAttribute('src'), /^\/images\/medals\/[a-f0-9]{20}\.webp$/)
  assert.equal(await detail.getByText('Rubis · Non débloqué',{exact:true}).count(),1)
  await detail.locator('picture.is-ready').waitFor()
  await proof('rubis-verrouille')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await grid.waitFor({state:'hidden'})
  assert.ok(await open.evaluate(el => document.activeElement === el))
  assert.notEqual(await open.evaluate(el => getComputedStyle(el).outlineStyle), 'none')

  // Use the canonical award RPC with synthetic data and re-open in the same context.
  assert.equal(fixture.sql(`SELECT public.unlock_achievement('${unlockedLater.id}','${ruby.id}');`),'t')
  await open.click()
  const newCard = grid.getByRole('button',{name:`${ruby.name} — Rubis — Débloqué`,exact:true})
  await newCard.waitFor()
  await newCard.click()
  await detail.getByRole('heading',{name:ruby.name,exact:true}).waitFor()
  assert.equal(await detail.getByText(ruby.description,{exact:true}).count(), 1)
  await detail.locator('picture.is-ready').waitFor()
  await proof('rubis-debloque')
  await page.keyboard.press('Escape')
  mark('RUBIS04')

  for (const [width,height] of sizes) {
    await page.setViewportSize({width,height})
    const state = await grid.evaluate(node => {
      const r = node.getBoundingClientRect()
      return { x:r.x,y:r.y,right:r.right,bottom:r.bottom, scrollable:node.scrollHeight>node.clientHeight,
        overflow:node.scrollWidth>node.clientWidth || document.documentElement.scrollWidth>innerWidth }
    })
    assert.ok(state.x>=0 && state.y>=0 && state.right<=width+1 && state.bottom<=height+1 && !state.overflow)
    assert.ok(state.scrollable)
    if (width <= 640) assert.ok(state.x <= 1 && state.right >= width - 1, 'Largeur de la collection sur mobile')
  }
  await grid.evaluate(el => {el.scrollTop = el.scrollHeight})
  await secretCard.waitFor()
  await proof('rubis-mobile')
  await page.keyboard.press('Escape')
  const listing = '**/api/users/*/achievements?all=1'
  let resume
  const verifyAgain = new Promise(resolve => { resume = resolve })
  const pause = async route => { await verifyAgain; await route.continue().catch(() => {}) }
  await context.route(listing, pause)
  await open.click()
  await grid.getByRole('button',{name:'Succès Rubis — Rubis — Vérification', exact:true}).waitFor()
  assert.equal(await newCard.count(), 0)
  resume()
  await context.unroute(listing, pause)
  await newCard.waitFor()
  await page.keyboard.press('Escape')
  mark('REVALIDATION_RUBIS')

  fixture.sql("INSERT INTO public.announcements(title,body,type,audience,status,created_at,published_at) VALUES ('Annonce synthétique','Texte de contrôle','INFORMATION','ALL','PUBLISHED','2024-01-01','2024-01-02');")
  const available = await response('/api/announcements')
  assert.equal(available.status, 200, 'API des annonces')
  assert.equal((await available.json()).data[0]?.title, 'Annonce synthétique', 'Annonce publiée visible serveur')
  const delivery = page.waitForResponse(candidate => candidate.url().endsWith('/api/announcements'))
  await page.reload()
  const received = await delivery
  assert.equal(received.status(), 200, 'API des annonces depuis Edge')
  assert.equal((await received.json()).data[0]?.title, 'Annonce synthétique', 'Annonce publiée visible navigateur')
  const announcements = page.getByRole('dialog',{name:'Annonce synthétique'})
  await announcements.waitFor()
  await announcements.getByRole('button',{name:'Compris'}).click()
  await announcements.waitFor({state:'hidden'})
  await smoke(origin, cookie, 'compte')
  await smoke(origin, guestCookie, 'invité')
  mark('ANNONCES COMPTE INVITE A11Y RESOLUTIONS')

  const data = await catalogue(unlockedLater.id, cookie)
  assert.equal(data.find(item => item.achievement.id === ruby.id)?.achievement.description, ruby.description)
  const after = JSON.parse(fixture.sql(`SELECT jsonb_agg(a ORDER BY rarity_rank, name, id) FROM public.achievements_with_rarity_rank a;`))
  assert.equal(fixture.digest(JSON.stringify(after)), catalogueDigest)
  assert.equal(fixture.sql(`SELECT id||'|'||achievement_id||'|'||unlocked_at FROM public.user_achievements WHERE user_id='${historical.id}';`),historicDigest)
  mark('RUBIS10')
  writeFileSync(join(out,'qualification.json'),JSON.stringify(results,null,2))
  console.log(JSON.stringify(results))
}

mkdirSync(out,{recursive:true})
run().catch(error => { console.error(error.message); console.error(JSON.stringify(results)); process.exitCode = 1 })
  .finally(async () => { await browser?.close(); await fixture.close() })
