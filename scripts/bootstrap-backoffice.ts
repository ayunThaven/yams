import 'dotenv/config'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { createAdminClient } from '../src/lib/supabase/admin'
import { hashOpaqueToken, randomToken } from '../src/lib/backofficeCrypto'
import { backofficeAccessUrl, backofficeActivationOrigin } from '../src/lib/backofficeLinks'

export async function createInitialAccess(rawEmail: string, rawOrigin: string) {
  const email = rawEmail.trim().toLowerCase()
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Adresse administrative invalide')
  const origin = backofficeActivationOrigin(rawOrigin)
  const supabase = createAdminClient()
  if (!supabase) throw new Error('Configuration Supabase serveur manquante')
  const invitation = randomToken()
  const access = randomToken()
  const { data, error } = await supabase.rpc('bootstrap_backoffice', {
    p_email: email, p_invitation_hash: hashOpaqueToken(invitation), p_link_hash: hashOpaqueToken(access),
  })
  if (error) throw new Error('Vérification ou création du bootstrap impossible')
  if (!data) throw new Error('Une identité administrative ou une invitation initiale valide existe déjà')
  return backofficeAccessUrl(origin, access, invitation)
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI || process.env.TERM === 'dumb') {
    throw new Error('Exécutez le bootstrap dans un terminal local interactif, sans transcription ni enregistrement')
  }
  const email = process.argv.find(arg => arg.startsWith('--email='))?.slice(8)
  const destination = process.argv.find(arg => arg.startsWith('--base-url='))?.slice(11)
  if (!email || !destination) {
    throw new Error('Usage : npm run backoffice:bootstrap -- --email=adresse --base-url=origine')
  }
  const origin = backofficeActivationOrigin(destination)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await terminal.question('Destination ' + origin + '. Vérifiez également la cible Supabase configurée. Tapez ACTIVER : ')
    if (answer !== 'ACTIVER') return
    const link = await createInitialAccess(email, origin)
    // Use the alternate screen so the link does not enter terminal scrollback.
    process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H')
    const restore = () => process.stdout.write('\x1b[2J\x1b[H\x1b[?1049l')
    process.once('exit', restore)
    try {
      process.stdout.write('Lien à usage unique, valable 30 minutes. Ouvrez-le sur le navigateur de confiance sans le sauvegarder.\n\n' + link + '\n\n')
      await terminal.question('Entrée pour effacer le lien : ', { signal: AbortSignal.timeout(90_000) })
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'AbortError') throw error
    } finally {
      restore()
      process.removeListener('exit', restore)
    }
  } finally {
    terminal.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Bootstrap impossible')
    process.exitCode = 1
  })
}
