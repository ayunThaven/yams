import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendPasswordResetEmail } from '@/lib/emailSender'
import { allowAuthAttempt } from '@/lib/authRateLimit'

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const genericResponse = () => NextResponse.json({
  message: 'Si un compte existe avec cet email, tu recevras un lien de réinitialisation.',
})
const unavailable = () => NextResponse.json({ error: 'Service indisponible.' }, { status: 503 })

export async function POST(request: NextRequest) {
  const limit = await allowAuthAttempt(request, 'request-reset').catch(() => 'unavailable')
  if (limit === 'limited') {
    return NextResponse.json({ error: 'Trop de tentatives. Réessaie plus tard.' }, { status: 429 })
  }
  if (limit !== 'allowed') return unavailable()

  const body = await request.json().catch(() => null)
  const email = body?.email
  if (typeof email !== 'string' || !EMAIL.test(email)) {
    return NextResponse.json({ error: 'Email requis.' }, { status: 400 })
  }

  const production = process.env.NODE_ENV === 'production'
  let resetUrl: URL
  try {
    const configuredOrigin = process.env.NEXT_PUBLIC_BASE_URL
    if (production && !configuredOrigin) return unavailable()
    resetUrl = new URL('/reset-password', configuredOrigin || request.nextUrl.origin)
    if ((production && resetUrl.protocol !== 'https:') || resetUrl.username || resetUrl.password) return unavailable()
  } catch {
    return unavailable()
  }

  const supabase = createAdminClient()
  if (!supabase) return unavailable()

  try {
    const { data: user, error: lookupError } = await supabase
      .from('auth_local_users')
      .select('id, email')
      .eq('email', email.toLowerCase())
      .maybeSingle()
    if (lookupError) throw new Error('Reset account lookup failed')
    if (!user) return genericResponse()

    const { data: tokenRow, error: tokenError } = await supabase
      .from('password_reset_tokens')
      .insert({ user_id: user.id })
      .select('token')
      .single()
    if (tokenError || !tokenRow) throw new Error('Reset token creation failed')

    // Fragments stay in the browser and are excluded from HTTP request URLs.
    resetUrl.hash = new URLSearchParams({ token: tokenRow.token }).toString()
    await sendPasswordResetEmail({ to: user.email, resetUrl: resetUrl.toString() })
  } catch {
    console.error('Échec du traitement d’une demande de réinitialisation.')
  }
  return genericResponse()
}
