import { cookies, headers } from 'next/headers'
import { notFound, redirect } from 'next/navigation'
import { requireBackoffice } from '@/lib/backofficeAuth'
import { isBackofficeLoopback } from '@/lib/backofficeLinks'
import TeamAccess from './TeamAccess'

export default async function TeamPage() {
  const auth = await requireBackoffice({ cookies: await cookies() }, 'admin')
  if (auth.response?.status === 401) redirect('/backoffice/login')
  if (auth.response) notFound()
  const emailEnabled = process.env.BACKOFFICE_EMAIL_ENABLED === 'true'
  return <TeamAccess emailEnabled={emailEnabled} canCreateDeviceLink={emailEnabled || isBackofficeLoopback((await headers()).get('host'))}/>
}
