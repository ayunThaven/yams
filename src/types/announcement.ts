export const announcementTypes = ['UPDATE', 'MAINTENANCE', 'INFORMATION'] as const
export const announcementAudiences = ['ALL', 'ACCOUNTS', 'GUESTS'] as const
export const announcementStatuses = ['DRAFT', 'PUBLISHED', 'ARCHIVED'] as const
export type AnnouncementType = typeof announcementTypes[number]
export type AnnouncementAudience = typeof announcementAudiences[number]
export type AnnouncementStatus = typeof announcementStatuses[number]

export const announcementTypeLabels: Record<AnnouncementType, string> = {
  UPDATE: 'Mise à jour', MAINTENANCE: 'Maintenance', INFORMATION: 'Information',
}
export const announcementAudienceLabels: Record<AnnouncementAudience, string> = {
  ALL: 'Tous les joueurs', ACCOUNTS: 'Comptes', GUESTS: 'Invités',
}
export const announcementStatusLabels: Record<AnnouncementStatus, string> = {
  DRAFT: 'Brouillon', PUBLISHED: 'Publiée', ARCHIVED: 'Archivée',
}
export const announcementLimits = { title: 120, body: 5000 } as const

export interface AnnouncementFields {
  title: string
  body: string
  type: AnnouncementType
  audience: AnnouncementAudience
  expires_at: string | null
}

export interface AnnouncementRow extends AnnouncementFields {
  id: string
  status: AnnouncementStatus
  published_at: string | null
  updated_at: string
}

export type PlayerAnnouncement = Pick<AnnouncementRow, 'id' | 'title' | 'body' | 'type' | 'expires_at'> & {
  published_at: string
}
