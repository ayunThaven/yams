import { cookies } from 'next/headers'
import { notFound, redirect } from 'next/navigation'
import { requireBackoffice } from '@/lib/backofficeAuth'
import BackofficePageHeader from '@/components/backoffice/BackofficePageHeader'

export default async function BackofficeHome() {
  const auth = await requireBackoffice({ cookies: await cookies() })
  if (auth.response?.status === 404) notFound()
  if (auth.response) redirect('/backoffice/login')
  return <BackofficePageHeader eyebrow="Administration" title="Back-office" description="Gérez les accès administratifs et les appareils approuvés." />
}
