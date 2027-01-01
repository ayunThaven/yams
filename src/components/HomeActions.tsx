'use client'

import Link from 'next/link'
import { useSupabase } from '@/components/Providers'
import { ArrowRightIcon } from '@/components/icons/ClubIcons'

export default function HomeActions() {
  const { user } = useSupabase()

  return (
    <div className="club-hero-actions">
      <Link href={user ? '/dashboard' : '/play'} className="club-button club-button-primary">{user ? 'Accéder à l’accueil' : 'Jouer maintenant'}<ArrowRightIcon className="h-5 w-5"/></Link>
      {!user && <Link href="/register" className="club-button club-button-secondary">Créer un compte</Link>}
      {!user && <Link href="/login" className="club-button club-button-secondary">Se connecter</Link>}
    </div>
  )
}
