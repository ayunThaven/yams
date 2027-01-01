import type { NextRequest } from 'next/server'
import { requireBackoffice, verifySameOrigin } from '@/lib/backofficeAuth'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  announcementFields, announcementResponse, collectAnnouncements, matchesValue, mutateAnnouncement, parseAnnouncementFields,
} from '@/server/announcements'
import { announcementStatuses, announcementTypes, type AnnouncementRow } from '@/types/announcement'

export async function GET(request: NextRequest) {
  const auth = await requireBackoffice(request, 'admin')
  if (auth.response) return auth.response
  const { searchParams } = request.nextUrl
  const status = searchParams.get('status')
  const type = searchParams.get('type')
  if ((status !== null && !matchesValue(announcementStatuses, status)) ||
    (type !== null && !matchesValue(announcementTypes, type))) return announcementResponse({ error: 'Filtre invalide.' }, 400)
  const supabase = createAdminClient()
  if (!supabase) return announcementResponse({ error: 'Annonces indisponibles.' }, 503)
  const rows = await collectAnnouncements<AnnouncementRow>((from, to) => {
    const query = supabase.from('announcements').select(announcementFields, { count: 'exact' })
      .order('updated_at', { ascending: false }).order('id', { ascending: false }).range(from, to)
    if (status) query.eq('status', status)
    if (type) query.eq('type', type)
    return query.returns<AnnouncementRow[]>()
  })
  return rows ? announcementResponse({ data: rows }) : announcementResponse({ error: 'Annonces indisponibles.' }, 503)
}

export async function POST(request: NextRequest) {
  const auth = await requireBackoffice(request, 'admin')
  if (auth.response) return auth.response
  if (!verifySameOrigin(request)) return announcementResponse({ error: 'Requête refusée.' }, 403)
  const fields = parseAnnouncementFields(await request.json().catch(() => null))
  if (!fields) return announcementResponse({ error: 'Champs de l’annonce invalides.' }, 400)
  return mutateAnnouncement(auth.user.id, 'create', null, null, fields)
}
