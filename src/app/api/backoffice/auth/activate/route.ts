import bcrypt from 'bcryptjs'
import QRCode from 'qrcode'
import jwt from 'jsonwebtoken'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hiddenNotFound, requireBackofficeGate, verifySameOrigin } from '@/lib/backofficeAuth'
import { createTotpEnrollment, createTotpUri, decryptTotpSecret, encryptTotpSecret } from '@/lib/backofficeCrypto'
import { allowAuthAttempt } from '@/lib/authRateLimit'

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) return NextResponse.json({ error: 'Requête refusée.' }, { status: 403 })
  const device = await requireBackofficeGate(request)
  if (!device?.invitation_id) return hiddenNotFound()
  const body = await request.json().catch(() => null)
  if (typeof body?.password !== 'string' || body.password.length < 12 || Buffer.byteLength(body.password) > 72) {
    return NextResponse.json({ error: 'Mot de passe de 12 caractères minimum et 72 octets maximum.' }, { status: 400 })
  }
  const limit = await allowAuthAttempt(request, 'backoffice-login', device.id)
  if (limit !== 'allowed') return NextResponse.json({ error: 'Activation temporairement indisponible.' }, { status: limit === 'limited' ? 429 : 503 })
  const supabase = createAdminClient()
  const jwtSecret = process.env.BACKOFFICE_JWT_SECRET
  if (!supabase || !jwtSecret) return NextResponse.json({ error: 'Service indisponible.' }, { status: 503 })
  const { data: invitation } = await supabase.from('backoffice_invitations').select('email')
    .eq('id', device.invitation_id).is('used_at', null)
    .gt('expires_at', new Date().toISOString()).maybeSingle()
  if (!invitation) return hiddenNotFound()
  if (device.user_id) {
    const { data: pending } = await supabase.from('backoffice_users').select('password_hash')
      .eq('id', device.user_id).eq('totp_enabled', false).is('disabled_at', null).maybeSingle()
    if (!pending || !(await bcrypt.compare(body.password, pending.password_hash))) {
      return NextResponse.json({ error: 'Mot de passe invalide.' }, { status: 400 })
    }
  }
  const enrollment = createTotpEnrollment(invitation.email)
  const { data: setup, error } = await supabase.rpc('begin_backoffice_activation', {
    p_device_id: device.id, p_invitation_id: device.invitation_id,
    p_password_hash: await bcrypt.hash(body.password, 12),
    p_totp_secret_encrypted: encryptTotpSecret(enrollment.secret),
  })
  if (error) return NextResponse.json({ error: 'Activation indisponible.' }, { status: 503 })
  if (!setup) return hiddenNotFound()
  const secret = decryptTotpSecret(setup.totp_secret_encrypted)
  const setupToken = jwt.sign({
    sub: setup.id, invitationId: setup.invitation_id, deviceId: device.id, kind: 'backoffice-setup',
  }, jwtSecret, { expiresIn: 600 })
  return NextResponse.json({
    setupToken, qrCode: await QRCode.toDataURL(createTotpUri(invitation.email, secret)), manualSecret: secret,
  }, { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } })
}
