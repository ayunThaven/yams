import type { NextRequest } from 'next/server'
import { verifySameOrigin } from '@/lib/backofficeAuth'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveRequestIdentity } from '@/server/playerIdentity'
import { announcementId, announcementResponse, sessionMatchesAnnouncementRequest } from '@/server/announcements'

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!verifySameOrigin(request)) return announcementResponse({ error: 'Requête refusée.' }, 403)
  try {
    const identity = await resolveRequestIdentity(request.cookies)
    if (!identity) return announcementResponse({ error: 'Session requise.' }, 401)
    if (identity.kind !== 'USER') return announcementResponse({ error: 'Compte requis.' }, 403)
    if (!sessionMatchesAnnouncementRequest(request, identity)) return announcementResponse({ error: 'La session a changé.' }, 409)
    const { id } = await params
    if (!announcementId.test(id) || (await request.text()) !== '') return announcementResponse({ error: 'Requête invalide.' }, 400)
    const result = await createAdminClient()?.rpc('read_announcement', { p_account: identity.userId, p_id: id })
    if (!result || result.error) return announcementResponse({ error: 'Consultation non enregistrée.' }, 503)
    return result.data ? announcementResponse({ read: true }) : announcementResponse({ error: 'Annonce introuvable.' }, 404)
  } catch {
    return announcementResponse({ error: 'Consultation non enregistrée.' }, 503)
  }
}
