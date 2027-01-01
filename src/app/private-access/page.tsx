'use client'

import { useEffect, useState } from 'react'

type Access = { access: string; invitation?: string }

export default function PrivateAccessPage() {
  const [credentials, setCredentials] = useState<Access>()
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const params = new URLSearchParams(location.hash.slice(1))
    const access = params.get('access')
    if (!access) return
    const invitation = params.get('invitation') ?? undefined
    history.replaceState(history.state, '', location.pathname)
    setCredentials({ access, invitation })
  }, [])

  async function register() {
    setLoading(true)
    try {
      const response = await fetch('/api/private-access', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials), redirect: 'error',
      })
      if (!response.ok) throw new Error('Invalid link')
      const result = await response.json()
      location.replace(result.needsActivation ? '/backoffice/activate' : '/backoffice/login')
    } catch {
      setCredentials(undefined)
      setFailed(true)
      setLoading(false)
    }
  }

  return <main className="bo-shell fixed inset-0 grid place-items-center p-4 text-slate-100">
    <section className="bo-panel w-full max-w-md space-y-4 p-6">
      <h1 className="text-2xl font-bold">Autoriser cet appareil</h1>
      {credentials && <button className="bo-button-secondary px-4 py-2" disabled={loading} onClick={register}>
        Continuer
      </button>}
      {failed && <p role="alert">Ce lien est invalide, a expiré ou a déjà été utilisé.</p>}
      {!credentials && !failed && <p>Ouvrez votre lien d’accès privé pour continuer.</p>}
    </section>
  </main>
}
