import { cookies } from 'next/headers'
import { notFound, redirect } from 'next/navigation'
import { requireBackoffice } from '@/lib/backofficeAuth'
import AnnouncementsEditor from './AnnouncementsEditor'

export default async function AnnouncementsPage() {
  const auth = await requireBackoffice({ cookies: await cookies() }, 'admin')
  if (auth.response?.status === 401) redirect('/backoffice/login')
  if (auth.response) notFound()
  return <AnnouncementsEditor/>
}
