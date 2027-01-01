'use client'

import { lazy, Suspense } from 'react'
import { ClockIcon, JournalIcon, PlusCircleIcon } from '@/components/icons/ClubIcons'
import { announcementTypeLabels, type AnnouncementType, type PlayerAnnouncement } from '@/types/announcement'

const AnnouncementMarkdown = lazy(() => import('./AnnouncementMarkdown'))
const icons = { UPDATE: PlusCircleIcon, MAINTENANCE: ClockIcon, INFORMATION: JournalIcon }
const date = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Europe/Paris' })

export default function AnnouncementContent({
  announcement, titleId,
}: {
  announcement: Omit<PlayerAnnouncement, 'published_at'> & { published_at: string | null }
  titleId: string
}) {
  const Icon = icons[announcement.type]
  return <>
    <p className="club-eyebrow club-announcement-type" data-type={announcement.type satisfies AnnouncementType}>
      <Icon aria-hidden="true"/>{announcementTypeLabels[announcement.type]}
    </p>
    <h2 id={titleId} tabIndex={-1}>{announcement.title}</h2>
    {announcement.published_at && <time dateTime={announcement.published_at}>
      {date.format(new Date(announcement.published_at))}
    </time>}
    <Suspense fallback={<p role="status">Chargement…</p>}>
      <AnnouncementMarkdown body={announcement.body}/>
    </Suspense>
  </>
}
