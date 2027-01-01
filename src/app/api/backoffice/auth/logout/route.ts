import { NextRequest, NextResponse } from 'next/server'
import {
  BACKOFFICE_CHALLENGE_COOKIE, BACKOFFICE_SESSION_COOKIE, auditBackoffice,
  backofficeCookieOptions, requireBackoffice, verifySameOrigin,
} from '@/lib/backofficeAuth'
import { createAdminClient } from '@/lib/supabase/admin'

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) return NextResponse.json({ error: 'Requête refusée.' }, { status: 403 })
  const auth = await requireBackoffice(request)
  if (auth.response) return auth.response
  const result = await createAdminClient()?.from('backoffice_devices')
    .update({ session_epoch: auth.gate.session_epoch + 1 }).eq('id', auth.gate.id)
    .eq('session_epoch', auth.gate.session_epoch)
  if (!result || result.error) return NextResponse.json({ error: 'Déconnexion indisponible.' }, { status: 503 })
  await auditBackoffice('session.revoked', auth.gate.id, auth.user.id)
  const response = NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } })
  response.cookies.set(BACKOFFICE_SESSION_COOKIE, '', backofficeCookieOptions(0))
  response.cookies.set(BACKOFFICE_CHALLENGE_COOKIE, '', backofficeCookieOptions(0))
  return response
}
