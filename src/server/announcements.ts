import { NextResponse } from 'next/server'
import type { ResolvedIdentity } from '@/server/playerIdentity'
import { createAdminClient } from '@/lib/supabase/admin'
import { announcementAudiences, announcementLimits, announcementTypes } from '@/types/announcement'
import type { AnnouncementFields } from '@/types/announcement'

export const announcementFields = 'id,title,body,type,audience,status,published_at,expires_at,updated_at'
export const announcementId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export function announcementResponse(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

export function sessionMatchesAnnouncementRequest(request: Request, identity: ResolvedIdentity) {
  const expected = request.headers.get('x-yams-announcement-session')
  const actual = identity.kind === 'USER' ? identity.userId : identity.guestSessionId
  return expected === null || expected === actual
}

export function matchesValue<T extends string>(options: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && options.some(option => option === value)
}

const fieldNames = ['title', 'body', 'type', 'audience', 'expires_at']
function isCanonicalExpiration(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.valueOf()) && date.toISOString() === (value.length === 20 ? value.replace('Z', '.000Z') : value)
}

export function parseAnnouncementFields(input: unknown): AnnouncementFields | null {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !fieldNames.includes(key))) return null
  const { title, body, type, audience, expires_at } = input as Record<string, unknown>
  if (typeof title !== 'string' || typeof body !== 'string' ||
    !title.trim() || !body.trim() || title.length > announcementLimits.title || body.length > announcementLimits.body ||
    /[\u0000-\u001f\u007f]/.test(title) || body.includes('\0') ||
    !matchesValue(announcementTypes, type) || !matchesValue(announcementAudiences, audience) ||
    (expires_at !== null && (typeof expires_at !== 'string' || !isCanonicalExpiration(expires_at)))) return null
  return { title: title.trim(), body: body.trim(), type, audience, expires_at }
}

export function isAnnouncementVersion(value: unknown): value is string {
  return typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
}

export async function collectAnnouncements<T>(page: (from: number, to: number) => PromiseLike<{
  data: T[] | null; error: unknown; count: number | null
}>) {
  const size = 100
  const data: T[] = []
  do {
    const { data: rows, error, count } = await page(data.length, data.length + size - 1)
    if (error || !rows) return null
    data.push(...rows)
    if (rows.length === 0 || data.length >= (count ?? data.length)) return data
  } while (true)
}

export async function mutateAnnouncement(
  actor: string, action: 'create' | 'edit' | 'publish' | 'archive' | 'delete',
  id: string | null, version: string | null, fields: AnnouncementFields | null,
) {
  const result = await createAdminClient()?.rpc('mutate_announcement', {
    p_actor: actor, p_action: action, p_id: id, p_expected_at: version, p_fields: fields,
  })
  if (result && !result.error) return announcementResponse({ data: result.data }, action === 'create' ? 201 : 200)
  const code = result?.error?.code
  const errors: Record<string, [number, string]> = {
    PT400: [400, 'Commande invalide.'],
    PT403: [403, 'Accès refusé.'],
    PT404: [404, 'Annonce introuvable.'],
    PT409: [409, 'L’annonce a changé, ne permet plus cette action ou son expiration est passée.'],
    PT503: [503, 'Maintenance en cours.'],
    '23514': [400, 'Vérifiez le contenu et la date d’expiration de l’annonce.'],
    '22008': [400, 'Date invalide.'],
  }
  const [status, error] = errors[code ?? ''] ?? [503, 'Annonces indisponibles.']
  return announcementResponse({ error }, status)
}
