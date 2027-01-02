// Run with a local production Next/custom-server build and the Playwright module.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import defaultFixture from './achievement-catalogue-fixture.mjs'

const profiles = {
  local: { width: 1366, height: 768, deviceScaleFactor: 1 },
  mobile: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
}
const imageUrl = url => /\/images\/(?:achievements|medals)\//i.test(decodeURIComponent(url))
const card = '.club-collection-grid .club-achievement-medal'

async function waitFor(fn, timeout = 25000) {
  const end = Date.now() + timeout
  do {
    if (await fn()) return true
    await delay(50)
  } while (Date.now() < end)
  return false
}

async function measure(page, evidence, prefix, shot) {
  const open = page.getByRole('button', { name: /Voir tous les succès/ })
  await open.waitFor()
  await page.evaluate(() => performance.clearResourceTimings())
  const start = () => performance.now() - started
  const started = performance.now()
  await open.click()
  const modal = page.locator('.club-collection-dialog')
  await modal.waitFor()
  const structureMs = start()
  const cards = modal.locator(card)
  await cards.first().waitFor()
  const gridMs = start()
  const initial = await cards.evaluateAll((nodes) => {
    const bounds = document.querySelector('.club-collection-dialog').getBoundingClientRect()
    return nodes.flatMap((node, id) => {
      const r = node.getBoundingClientRect()
      return r.bottom > bounds.top && r.top < bounds.bottom && r.top < innerHeight ? [id] : []
    })
  })
  const geometry = () => cards.evaluateAll(nodes => nodes.map(node => {
    const rect = node.getBoundingClientRect()
    return [rect.width, rect.height, node.textContent]
  }))
  const firstGeometry = await geometry()
  assert.ok(initial.length >= 1)
  async function loaded(positions) {
    return await cards.evaluateAll((nodes, ids) => ids.every(id => {
      const image = nodes[id]?.querySelector('img')
      return image?.complete && image.naturalWidth > 0
    }), positions)
  }
  assert.ok(await waitFor(() => loaded(initial)), 'initial images missing')
  const visibleMs = start()
  const initialHighPriority = await cards.evaluateAll((nodes, ids) => ids.filter(id =>
    nodes[id]?.querySelector('img')?.fetchPriority === 'high').length, initial)
  if (shot) await page.screenshot({path:join(evidence, prefix + '.png')})
  const opening = await resources(page)
  const scrollStarted = performance.now()
  const positions = await modal.evaluate(node => ({height: node.clientHeight, max: node.scrollHeight - node.clientHeight}))
  for (let offset = positions.height * .8; offset < positions.max + positions.height * .8; offset += positions.height * .8) {
    await modal.evaluate((node, top) => { node.scrollTop = top }, offset)
    await delay(85)
  }
  const totalCards = await cards.count()
  const positionsAll = Array.from({ length: totalCards }, (_, i) => i)
  const complete = await waitFor(() => loaded(positionsAll))
  const full = await resources(page)
  const stable = JSON.stringify(firstGeometry) === JSON.stringify(await geometry())
  const errors = await cards.evaluateAll(nodes => nodes.filter(node => {
    const image = node.querySelector('img')
    return !image || !image.complete || !image.naturalWidth
  }).length)
  await modal.getByRole('button', { name: 'Fermer' }).click()
  return {
    structureMs: Math.round(structureMs), gridMs: Math.round(gridMs), visibleMs: Math.round(visibleMs),
    fullAfterScrollMs: Math.round(performance.now() - scrollStarted), initialVisible: initial.length, initialHighPriority,
    totalCards, complete, errors, stable, opening, full,
  }
}

async function resources(page) {
  const timings = await page.evaluate(() => performance.getEntriesByType('resource').map(r => ({
    url: r.name, bytes: r.transferSize, duration: Math.round(r.duration),
  })))
  const images = timings.filter(r => imageUrl(r.url))
  const api = timings.filter(r => /\/achievements\?all=1$/.test(r.url))
  return {
    requests: images.length, transferredRequests: images.filter(r => r.bytes > 0).length,
    bytes: images.reduce((sum, r) => sum + r.bytes, 0), apiRequests: api.length, apiMs: api[0]?.duration ?? null,
  }
}

async function run() {
  const mode = process.argv[2]
  const evidence = process.argv[3]
  if (!['avant', 'apres'].includes(mode) || !evidence) {
    throw new Error('Usage: node scripts/measure-achievement-catalogue.mjs avant|apres dossier')
  }
  mkdirSync(evidence, { recursive: true })
  const fixture = process.env.POLISH_CATALOGUE_FIXTURE
    ? (await import(pathToFileURL(process.env.POLISH_CATALOGUE_FIXTURE).href)).default
    : defaultFixture
  const { chromium } = createRequire(import.meta.url)(process.env.POLISH_PLAYWRIGHT_MODULE)
  let browser
  const data = {}
  try {
    const origin = await fixture.setup()
    // Synthetic attribution exclusively. It lets the strip and the catalogue share a few sources.
    for (const id of ['create_game','join_game','play_game']) {
      fixture.sql("INSERT INTO public.user_achievements(user_id,achievement_id) VALUES ('" + fixture.users[0].id + "','" + id + "');")
    }
    const catalogue = fixture.sql("SELECT jsonb_agg(jsonb_build_object('id',id,'path',image_path,'rarity',rarity) ORDER BY rarity_rank,name) FROM public.achievements_with_rarity_rank;")
    data.catalogue = JSON.parse(catalogue)
    browser = await chromium.launch({ executablePath: process.env.POLISH_EDGE, headless: true, args:['--disable-background-networking'] })
    for (const [profile, { width, height, ...device }] of Object.entries(profiles)) {
      data[profile] = []
      for (let trial = 0; trial < 3; trial++) {
        const context = await browser.newContext({ viewport: { width, height }, locale: 'fr-FR', ...device })
        const auth = fixture.accountCookie(fixture.users[0])
        const separator = auth.indexOf('=')
        await context.addCookies([{ name: auth.slice(0, separator), value: auth.slice(separator + 1), url: origin }])
        // CDP blocks known unrelated external resources without Playwright interception,
        // which disables the browser HTTP cache.
        const page = await context.newPage()
        const cdp = await context.newCDPSession(page)
        await cdp.send('Network.enable')
        await cdp.send('Network.setBlockedURLs', {urls:['https://fonts.googleapis.com/*','https://fonts.gstatic.com/*','https://api.dicebear.com/*']})
        if (profile === 'mobile') {
          await cdp.send('Network.emulateNetworkConditions', {
            offline:false, latency:150, downloadThroughput:200000, uploadThroughput:94000, connectionType:'cellular4g',
          })
        }
        await page.goto(origin + '/dashboard')
        await page.locator('.club-achievement-strip button').first().waitFor()
        const cold = await measure(page, evidence, mode + '-' + profile, trial === 0)
        const warm = await measure(page, evidence, mode + '-' + profile + '-chaud', false)
        data[profile].push({cold,warm})
        await context.close()
      }
    }
    writeFileSync(join(evidence, mode + '.json'), JSON.stringify(data,null,2))
    console.log(JSON.stringify({local:data.local, mobile:data.mobile}))
  } finally { await browser?.close(); await fixture.close() }
}

run().catch(error => { console.error(error.message); process.exitCode = 1 })
