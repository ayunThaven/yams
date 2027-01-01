import type { NextRequest } from 'next/server'
import { requireBackoffice, verifySameOrigin } from '@/lib/backofficeAuth'
import { announcementId, announcementResponse, isAnnouncementVersion, mutateAnnouncement, parseAnnouncementFields } from '@/server/announcements'

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireBackoffice(request, 'admin')
  if (auth.response) return auth.response
  if (!verifySameOrigin(request)) return announcementResponse({ error: 'Requête refusée.' }, 403)
  const { id } = await params
  const body: unknown = await request.json().catch(() => null)
  if (!announcementId.test(id) || !body || typeof body !== 'object' || Array.isArray(body)) {
    return announcementResponse({ error: 'Requête invalide.' }, 400)
  }
  const { action, version, fields, ...extra } = body as Record<string, unknown>
  if (Object.keys(extra).length || !isAnnouncementVersion(version)) return announcementResponse({ error: 'Version invalide.' }, 400)
  if (action === 'edit') {
    const input = parseAnnouncementFields(fields)
    if (input) return mutateAnnouncement(auth.user.id, action, id, version, input)
  } else if ((action === 'publish' || action === 'archive') && fields === undefined) {
    return mutateAnnouncement(auth.user.id, action, id, version, null)
  }
  return announcementResponse({ error: 'Action ou champs invalides.' }, 400)
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireBackoffice(request, 'admin')
  if (auth.response) return auth.response
  if (!verifySameOrigin(request)) return announcementResponse({ error: 'Requête refusée.' }, 403)
  const { id } = await params
  const version = request.nextUrl.searchParams.get('version')
  if (!announcementId.test(id) || !isAnnouncementVersion(version)) return announcementResponse({ error: 'Requête invalide.' }, 400)
  return mutateAnnouncement(auth.user.id, 'delete', id, version, null)
}
