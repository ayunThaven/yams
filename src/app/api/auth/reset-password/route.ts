import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { NextRequest, NextResponse } from 'next/server'
import { hashPassword } from '@/lib/authServer'
import { createAdminClient } from '@/lib/supabase/admin'

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const BODY_LIMIT = 1024
const WINDOW_SECONDS = 60
const SOURCE_LIMIT = 5
const GLOBAL_LIMIT = 30
const REQUEST_LIMIT = 8
const BCRYPT_LIMIT = 2

let activeRequests = 0
let activeHashes = 0

function resetSource(request: NextRequest) {
  // Render's public Cloudflare ingress overwrites this header.
  const ip = process.env.RENDER === 'true' ? request.headers.get('cf-connecting-ip') : null
  return ip && isIP(ip) ? createHash('sha256').update(ip).digest('hex') : 'unknown'
}

async function readInput(request: NextRequest) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return null

  const reader = request.body?.getReader()
  if (!reader) return null
  const buffer = new Uint8Array(BODY_LIMIT)
  let length = 0
  let timedOut = false
  const deadline = setTimeout(() => {
    timedOut = true
    void reader.cancel().catch(() => undefined)
  }, 3000)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (timedOut) return null
      if (done) break
      if (length + value.length > BODY_LIMIT) {
        void reader.cancel().catch(() => undefined)
        return null
      }
      buffer.set(value, length)
      length += value.length
    }
    const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)))
    if (!input || typeof input !== 'object' || Object.keys(input).length !== 2 ||
      !('token' in input) || !('password' in input)) return null
    const { token, password } = input
    if (typeof token !== 'string' || !UUID_PATTERN.test(token) || typeof password !== 'string' ||
      password.length < 6 || new TextEncoder().encode(password).length > 72) return null
    return { token, password }
  } catch {
    return null
  } finally {
    clearTimeout(deadline)
    reader.releaseLock()
  }
}

const invalidLink = () => NextResponse.json({ error: 'Lien de réinitialisation invalide ou expiré.' }, { status: 400 })
const limited = () => NextResponse.json({ error: 'Trop de tentatives. Réessaie plus tard.' }, {
  status: 429, headers: { 'Retry-After': String(WINDOW_SECONDS) },
})
const unavailable = () => NextResponse.json({ error: 'Service indisponible.' }, { status: 503 })

export async function POST(request: NextRequest) {
  if (activeRequests >= REQUEST_LIMIT) return limited()
  activeRequests++
  try {
    const input = await readInput(request)
    if (!input) return NextResponse.json({ error: 'Lien invalide ou mot de passe hors limites (6 caractères minimum, 72 octets maximum).' }, { status: 400 })

    const supabase = createAdminClient()
    if (!supabase) return unavailable()

    for (const [bucket, limit] of [
      ['reset-consume:source:' + resetSource(request), SOURCE_LIMIT],
      ['reset-consume:global', GLOBAL_LIMIT],
    ] as const) {
      const { data, error } = await supabase.rpc('consume_auth_rate_limit', {
        p_bucket: bucket, p_limit: limit, p_window_seconds: WINDOW_SECONDS,
      }).abortSignal(AbortSignal.timeout(3000))
      if (error || typeof data !== 'boolean') return unavailable()
      if (!data) return limited()
    }

    const { data: usable, error: precheckError } = await supabase
      .rpc('password_reset_is_usable', { p_token: input.token })
      .abortSignal(AbortSignal.timeout(3000))
    if (precheckError || typeof usable !== 'boolean') return unavailable()
    if (!usable) return invalidLink()

    if (activeHashes >= BCRYPT_LIMIT) return limited()
    activeHashes++
    let passwordHash: string
    try {
      passwordHash = await hashPassword(input.password)
    } finally {
      activeHashes--
    }

    // Only the transaction may accept the token and change the password.
    const { data: applied, error } = await supabase.rpc('consume_password_reset', {
      p_token: input.token,
      p_password_hash: passwordHash,
    }).abortSignal(AbortSignal.timeout(5000))
    if (error || typeof applied !== 'boolean') return unavailable()
    if (!applied) return invalidLink()

    return NextResponse.json({ message: 'Mot de passe mis à jour avec succès. Tu peux maintenant te connecter.' })
  } catch {
    return unavailable()
  } finally {
    activeRequests--
  }
}
