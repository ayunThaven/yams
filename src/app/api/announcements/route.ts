import type { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveRequestIdentity } from '@/server/playerIdentity'
import { announcementResponse, collectAnnouncements, sessionMatchesAnnouncementRequest } from '@/server/announcements'
import type { PlayerAnnouncement } from '@/types/announcement'

export async function GET(request: NextRequest) {
  try {
    const identity = await resolveRequestIdentity(request.cookies)
    if (!identity) return announcementResponse({ error: 'Session requise.' }, 401)
    if (!sessionMatchesAnnouncementRequest(request, identity)) return announcementResponse({ error: 'La session a changé.' }, 409)
    const supabase = createAdminClient()
    if (!supabase) return announcementResponse({ error: 'Annonces indisponibles.' }, 503)
    const selection = 'id,title,body,type,published_at,expires_at'
    const now = new Date().toISOString()
    const rows = await collectAnnouncements<PlayerAnnouncement>((from, to) => {
      const query = supabase.from('announcements')
        .select(identity.kind === 'USER' ? selection + ',personal:announcement_reads()' : selection, { count: 'exact' })
        .eq('status', 'PUBLISHED').lte('published_at', now)
        .in('audience', ['ALL', identity.kind === 'USER' ? 'ACCOUNTS' : 'GUESTS'])
        .or('expires_at.is.null,expires_at.gt.' + now)
        .order('published_at', { ascending: false }).order('id', { ascending: false }).range(from, to)
      if (identity.kind === 'USER') query.eq('personal.account_id', identity.userId).is('personal', null)
      return query.returns<PlayerAnnouncement[]>()
    })
    return rows ? announcementResponse({ data: rows }) : announcementResponse({ error: 'Annonces indisponibles.' }, 503)
  } catch {
    return announcementResponse({ error: 'Annonces indisponibles.' }, 503)
  }
}
