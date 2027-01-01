import { NextRequest, NextResponse } from 'next/server'
import {
  BACKOFFICE_CHALLENGE_COOKIE,
  BACKOFFICE_SESSION_COOKIE,
  BACKOFFICE_SESSION_SECONDS,
  auditBackoffice,
  backofficeCookieOptions,
  createSessionToken,
  hiddenNotFound,
  readChallengeToken,
  requireBackofficeGate,
  verifySameOrigin,
} from '@/lib/backofficeAuth'
import { decryptTotpSecret, hashOpaqueToken, verifiedTotpStep } from '@/lib/backofficeCrypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { allowAuthAttempt } from '@/lib/authRateLimit'

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) return NextResponse.json({ error: 'Requête refusée.' }, { status: 403 })
  const gate = await requireBackofficeGate(request)
  if (!gate?.user_id) return hiddenNotFound()
  const challenge = readChallengeToken(request.cookies.get(BACKOFFICE_CHALLENGE_COOKIE)?.value)
  if (!challenge || challenge.deviceId !== gate.id || challenge.sub !== gate.user_id) {
    await auditBackoffice('mfa.denied', gate.id)
    return NextResponse.json({ error: 'Défi expiré.' }, { status: 401 })
  }
  const body = await request.json().catch(() => null)
  const code = typeof body?.code === 'string' && body.code.length <= 32 ? body.code.trim().toUpperCase() : ''
  const limit = await allowAuthAttempt(request, 'backoffice-mfa', challenge.sub)
  if (limit !== 'allowed') {
    await auditBackoffice('mfa.denied', gate.id)
    return NextResponse.json({ error: 'Vérification temporairement indisponible.' }, { status: limit === 'limited' ? 429 : 503 })
  }
  const supabase = createAdminClient()
  if (!supabase) return NextResponse.json({ error: 'Service indisponible.' }, { status: 503 })
  const { data: user } = await supabase.from('backoffice_users').select('totp_secret_encrypted, disabled_at, totp_enabled')
    .eq('id', challenge.sub).maybeSingle()
  const step = user?.totp_enabled && !user.disabled_at && /^\d{6}$/.test(code)
    ? await verifiedTotpStep(decryptTotpSecret(user.totp_secret_encrypted), code)
    : null
  const recovery = /^[A-F0-9]{12}$/.test(code) ? hashOpaqueToken(code) : null
  const { data: completed, error } = await supabase.rpc('complete_backoffice_login', {
    p_challenge_id: challenge.id, p_device_id: gate.id, p_totp_step: step, p_recovery_hash: recovery,
  })
  if (error) return NextResponse.json({ error: 'Vérification indisponible.' }, { status: 503 })
  if (!completed) {
    await auditBackoffice('mfa.denied', gate.id)
    return NextResponse.json({ error: 'Code ou défi invalide.' }, { status: 400 })
  }
  const session = createSessionToken({ sub: completed.id, email: completed.email, role: completed.role,
    sessionVersion: completed.session_version, deviceId: gate.id, deviceEpoch: completed.session_epoch })
  const response = NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } })
  response.cookies.set(BACKOFFICE_SESSION_COOKIE, session, backofficeCookieOptions(BACKOFFICE_SESSION_SECONDS))
  response.cookies.set(BACKOFFICE_CHALLENGE_COOKIE, '', backofficeCookieOptions(0))
  return response
}
