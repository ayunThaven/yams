'use client'

import { useEffect, useRef, useState } from 'react'
import { CloseIcon } from '@/components/icons/ClubIcons'
import AnnouncementContent from './AnnouncementContent'
import type { PlayerAnnouncement } from '@/types/announcement'

const storageKey = 'yams:guest-announcement-reads:v1'
const maxStoredReads = 300
const visitedReads = new Map<string, Set<string>>()

function storedGuestReads(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    return Array.isArray(value) ? value.filter(id => typeof id === 'string' && /^[a-f\d-]{36}$/i.test(id)).slice(-maxStoredReads) : []
  } catch {
    return []
  }
}

function remember(identity: string, guest: boolean, id: string) {
  const reads = visitedReads.get(identity) ?? new Set<string>()
  reads.add(id)
  visitedReads.set(identity, reads)
  if (guest) {
    try { localStorage.setItem(storageKey, JSON.stringify([...new Set([...storedGuestReads(), id])].slice(-maxStoredReads))) } catch { /* Viewed for this visit. */ }
  } else {
    void fetch('/api/announcements/' + id + '/read', {
      method: 'POST', keepalive: true, headers: { 'x-yams-announcement-session': identity },
    }).catch(() => {})
  }
}

export default function HallAnnouncements({ identity, guest = false }: { identity: string; guest?: boolean }) {
  return <AnnouncementQueue key={identity} identity={identity} guest={guest}/>
}

function AnnouncementQueue({ identity, guest }: { identity: string; guest: boolean }) {
  const [queue, setQueue] = useState<PlayerAnnouncement[]>([])
  const [index, setIndex] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const handled = useRef(new Set<string>())
  const current = queue[index]

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      const response = await fetch('/api/announcements', {
        cache: 'no-store', signal: controller.signal, headers: { 'x-yams-announcement-session': identity },
      })
      if (!response.ok) return
      const { data }: { data: PlayerAnnouncement[] } = await response.json()
      if (controller.signal.aborted || document.querySelector('[aria-modal="true"], dialog[open]')) return
      const stored = new Set(guest ? storedGuestReads() : [])
      setQueue(data.filter(({ id }) => !stored.has(id) && !visitedReads.get(identity)?.has(id)))
    }
    void load().catch(() => {})
    return () => controller.abort()
  }, [guest, identity])

  const open = !!current && !dismissed
  useEffect(() => {
    const node = dialog.current
    if (!node || !open) return
    const previouslyFocused = document.activeElement
    node.showModal()
    return () => {
      node.close()
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus()
    }
  }, [open])

  useEffect(() => {
    if (!current || !open) return
    if (scroll.current) scroll.current.scrollTop = 0
    dialog.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true })
  }, [current, open])

  function finish(closeQueue: boolean) {
    if (!current || handled.current.has(current.id)) return
    handled.current.add(current.id)
    remember(identity, guest, current.id)
    if (closeQueue || index === queue.length - 1) setDismissed(true)
    else setIndex(index + 1)
  }

  if (!open) return null
  return <dialog ref={dialog} className="club-dialog club-announcement" aria-labelledby="hall-announcement-title"
    onCancel={event => { event.preventDefault(); finish(true) }}>
    <div className="club-announcement-scroll" ref={scroll}>
      <AnnouncementContent announcement={current} titleId="hall-announcement-title"/>
    </div>
    <button className="club-icon-button club-announcement-close" onClick={() => finish(true)} aria-label="Fermer l’annonce"><CloseIcon/></button>
    <footer>
      {queue.length > 1 && <span className="club-announcement-progress" aria-live="polite">Annonce {index + 1} sur {queue.length}</span>}
      <button className="club-button club-button-primary" onClick={() => finish(false)}>
        {index < queue.length - 1 ? 'Lire la suivante' : 'Compris'}
      </button>
    </footer>
  </dialog>
}
