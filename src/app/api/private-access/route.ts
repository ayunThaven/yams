import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { BACKOFFICE_DEVICE_COOKIE, backofficeCookieOptions, hiddenNotFound, verifySameOrigin } from '@/lib/backofficeAuth'
import { hashOpaqueToken, randomToken } from '@/lib/backofficeCrypto'

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) return hiddenNotFound()
  const body = await request.json().catch(() => null)
  const opaqueToken = /^[\w-]{43}$/
  if (typeof body?.access !== 'string' || !opaqueToken.test(body.access) ||
    (body.invitation !== undefined && (typeof body.invitation !== 'string' || !opaqueToken.test(body.invitation)))) {
    return hiddenNotFound()
  }
  const supabase = createAdminClient()
  if (!supabase) return hiddenNotFound()
  const rawDevice = randomToken()
  const maxAge = 30 * 24 * 60 * 60
  const { data, error } = await supabase.rpc('consume_backoffice_access_link', {
    p_link_hash: hashOpaqueToken(body.access),
    p_device_hash: hashOpaqueToken(rawDevice),
    p_label: request.headers.get('user-agent')?.slice(0, 250) || 'Appareil',
    p_device_expires_at: new Date(Date.now() + maxAge * 1000).toISOString(),
    p_invitation_hash: body.invitation ? hashOpaqueToken(body.invitation) : null,
  })
  if (error || !data) return hiddenNotFound()
  const response = NextResponse.json({ needsActivation: !!data.invitation_id }, {
    headers: { 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
  })
  response.cookies.set(BACKOFFICE_DEVICE_COOKIE, rawDevice, backofficeCookieOptions(maxAge))
  return response
}
