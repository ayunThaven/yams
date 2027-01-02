// Re-create the versioned WebP derivatives from the unchanged repository sources.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'

const sources = [
  ['public/images/achievements', '/images/achievements/'],
  ['assets/achievement-sources', '/images/achievements/'],
]
const destination = 'public/images/medals'
const variants = [
  ['small', 96, 80], ['dense', 160, 82], ['detail', 512, 88],
]

async function generate() {
  const catalogue = new Map()
  mkdirSync(destination, { recursive: true })
  for (const [folder, prefix] of sources) {
    for (const filename of readdirSync(folder, { recursive: true }).sort()) {
      if (!filename.endsWith('.webp')) continue
      const paths = {}
      for (const [label, edge, quality] of variants) {
        const image = await sharp(join(folder, filename)).resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality, alphaQuality: 100, effort: 6 }).toBuffer()
        const hash = createHash('sha256').update(image).digest('hex').slice(0, 20)
        const asset = hash + '.webp'
        writeFileSync(join(destination, asset), image)
        paths[label] = '/images/medals/' + asset
      }
      catalogue.set(prefix + filename.split('\\').join('/'), paths)
    }
  }
  writeFileSync('src/server/medal-art.json', JSON.stringify(Object.fromEntries(catalogue), null, 2) + '\n')
}

generate().catch(error => { console.error(error.message); process.exitCode = 1 })
