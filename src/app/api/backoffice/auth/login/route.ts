import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { allowAuthAttempt } from '@/lib/authRateLimit'
import {
  BACKOFFICE_CHALLENGE_COOKIE,
  auditBackoffice,
  authenticateBackofficePassword,
  backofficeCookieOptions,
  createChallengeToken,
  requireBackofficeGate,
  hiddenNotFound,
  verifySameOrigin,
} from '@/lib/backofficeAuth'
import { createAdminClient } from '@/lib/supabase/admin'

const challengeSeconds = 300

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) return NextResponse.json({ error: 'Requête refusée.' }, { status: 403 })
  const gate = await requireBackofficeGate(request)
  if (!gate?.user_id) return hiddenNotFound()
  const body = await request.json().catch(() => null)
  if (typeof body?.email !== 'string' || body.email.length > 254 ||
    typeof body?.password !== 'string' || !body.password || Buffer.byteLength(body.password) > 72) {
    return NextResponse.json({ error: 'Identifiants invalides.' }, { status: 400 })
  }
  const limit = await allowAuthAttempt(request, 'backoffice-login', body.email)
  if (limit !== 'allowed') {
    await auditBackoffice('login.denied', gate.id)
    return NextResponse.json({ error: 'Connexion temporairement indisponible.' }, { status: limit === 'limited' ? 429 : 503 })
  }
  const user = await authenticateBackofficePassword(body.email, body.password)
  if (!user || user.id !== gate.user_id) {
    await auditBackoffice('login.denied', gate.id)
    return NextResponse.json({ error: 'Identifiants invalides.' }, { status: 400 })
  }
  const supabase = createAdminClient()
  const id = randomUUID()
  const token = createChallengeToken({ id, sub: user.id, deviceId: gate.id })
  const result = await supabase?.from('backoffice_challenges').upsert({
    id, user_id: user.id, device_id: gate.id, session_version: user.session_version,
    session_epoch: gate.session_epoch, expires_at: new Date(Date.now() + challengeSeconds * 1000).toISOString(),
    used_at: null,
  }, { onConflict: 'device_id' })
  if (!result || result.error) return NextResponse.json({ error: 'Connexion indisponible.' }, { status: 503 })

  const response = NextResponse.json({ mfaRequired: true }, { headers: { 'Cache-Control': 'no-store' } })
  response.cookies.set(BACKOFFICE_CHALLENGE_COOKIE, token, backofficeCookieOptions(challengeSeconds))
  return response
}
