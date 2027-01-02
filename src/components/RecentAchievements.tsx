'use client'

import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import Image from 'next/image'
import { useSupabase } from './Providers'
import type { AchievementListingItem, ListedAchievement } from '@/types/achievement'
import { CloseIcon, ChevronRightIcon } from './icons/ClubIcons'

function MedalImage({ achievement, detail = false, priority = false }: {
  achievement: ListedAchievement; detail?: boolean; priority?: boolean
}) {
  const [ready, setReady] = useState(false)
  const { art, image_path: fallback } = achievement
  const src = detail ? art?.detail ?? fallback : art?.small ?? fallback
  if (!src) return null
  return <picture className={ready ? 'is-ready' : undefined}>
    {!detail && art && <source media="(min-resolution: 1.5dppx)" srcSet={art.dense}/>}
    <Image src={src} unoptimized alt="" width={detail ? 512 : 96} height={detail ? 512 : 96}
      loading="eager" fetchPriority={priority ? 'high' : undefined} onLoad={() => setReady(true)}/>
  </picture>
}

function AchievementMedal({ item, onOpen, compact = false, requested, priority, checking = false }: {
  item: AchievementListingItem; onOpen: (item: AchievementListingItem) => void; compact?: boolean
  requested: boolean; priority?: boolean; checking?: boolean
}) {
  const { achievement } = item
  const unlocked = !checking && Boolean(item.unlocked_at)
  const name = checking ? 'Succès Rubis' : achievement.name
  const status = checking ? 'Vérification' : unlocked ? 'Débloqué' : 'Non débloqué'
  return <button type="button" className={`club-achievement-medal ${unlocked ? 'is-unlocked' : 'is-locked'} ${compact ? 'is-compact' : ''}`}
    data-medal={item.id} aria-label={`${name} — ${achievement.rarity} — ${status}`} aria-disabled={checking || undefined}
    onClick={() => { if (!checking) onOpen(item) }}>
    <span className="club-medal-art">{requested && <MedalImage achievement={achievement} priority={priority}/>}</span>
    {!compact && <span className="club-medal-copy"><strong>{name}</strong>
      <small>{checking ? 'Vérification…' : unlocked ? achievement.rarity : achievement.secret ? 'Rubis · Non débloqué' : 'À découvrir'}</small>
    </span>}
  </button>
}

function AchievementDialog({ dialogRef, titleId, className, onDismiss, children }: {
  dialogRef: RefObject<HTMLDialogElement | null>; titleId: string; className: string
  onDismiss: () => void; children: ReactNode
}) {
  useEffect(() => {
    const node = dialogRef.current
    if (!node) return
    const focused = document.activeElement
    node.showModal()
    node.querySelector<HTMLElement>('[autofocus], [tabindex="-1"]')?.focus({ preventScroll: true })
    return () => {
      node.close()
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true })
    }
  }, [dialogRef])

  return <dialog ref={dialogRef} aria-labelledby={titleId} className={className}
    onCancel={event => { event.preventDefault(); onDismiss() }}
    onClick={event => {
      if (event.target !== event.currentTarget) return
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onDismiss()
    }}>
    {children}
  </dialog>
}

async function loadAchievements(account: string, all: boolean, signal: AbortSignal): Promise<AchievementListingItem[]> {
  const response = await fetch(`/api/users/${account}/achievements${all ? '?all=1' : ''}`, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error('Impossible de charger les succès.')
  return (await response.json()).data
}

export default function RecentAchievements() {
  const { user, userProfile } = useSupabase()
  return user && userProfile?.id === user.id ? <AchievementsForAccount key={user.id} account={user.id}/> : null
}

function AchievementsForAccount({ account }: { account: string }) {
  const [items, setItems] = useState<AchievementListingItem[]>([])
  const [allItems, setAllItems] = useState<AchievementListingItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingCollection, setLoadingCollection] = useState(false)
  const [recentError, setRecentError] = useState(false)
  const [collectionError, setCollectionError] = useState(false)
  const [collectionOpen, setCollectionOpen] = useState(false)
  const [preview, setPreview] = useState<AchievementListingItem | null>(null)
  const [requested, setRequested] = useState(new Set<string>())
  const [first, setFirst] = useState(new Set<string>())
  const collection = useRef<HTMLDialogElement>(null)
  const detail = useRef<HTMLDialogElement>(null)
  const hasDialog = collectionOpen || preview !== null

  useEffect(() => {
    const controller = new AbortController()
    void loadAchievements(account, false, controller.signal)
      .then(setItems).catch(() => { if (!controller.signal.aborted) setRecentError(true) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [account])

  useEffect(() => {
    if (!collectionOpen) return
    const controller = new AbortController()
    void loadAchievements(account, true, controller.signal)
      .then(data => { if (!controller.signal.aborted) setAllItems(data) })
      .catch(() => { if (!controller.signal.aborted) setCollectionError(true) })
      .finally(() => { if (!controller.signal.aborted) setLoadingCollection(false) })
    return () => controller.abort()
  }, [account, collectionOpen])

  useEffect(() => {
    const root = collection.current
    if (!root || !allItems.length) return
    const cards = [...root.querySelectorAll<HTMLElement>('[data-medal]')]
    const viewport = root.getBoundingClientRect()
    const initiallyVisible = new Set(cards.filter(card => {
      const box = card.getBoundingClientRect()
      return box.bottom > viewport.top && box.top < viewport.bottom
    }).map(card => card.dataset.medal!))
    setFirst(initiallyVisible)
    setRequested(previous => new Set([...previous, ...initiallyVisible]))

    if (typeof IntersectionObserver !== 'function') {
      setRequested(new Set(cards.map(card => card.dataset.medal!)))
      return
    }
    const observer = new IntersectionObserver(entries => {
      const nearby = entries.filter(entry => entry.isIntersecting).map(entry => entry.target as HTMLElement)
      if (!nearby.length) return
      for (const card of nearby) observer.unobserve(card)
      setRequested(previous => new Set([...previous, ...nearby.map(card => card.dataset.medal!)]))
    }, { root, rootMargin: '0px 0px 48px 0px' })
    for (const card of cards) if (!initiallyVisible.has(card.dataset.medal!)) observer.observe(card)
    return () => observer.disconnect()
  }, [allItems, collectionOpen])

  useEffect(() => {
    if (!hasDialog) return
    const oldOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = oldOverflow }
  }, [hasDialog])

  function openCollection() {
    setFirst(new Set())
    setRequested(new Set())
    setCollectionError(false)
    setLoadingCollection(true)
    setCollectionOpen(true)
  }

  const unlockedCount = allItems.filter(item => item.unlocked_at).length
  return <section className="club-achievements-panel">
    <header className="club-achievements-header"><div><p className="club-eyebrow">Succès</p><h2>Vos derniers succès</h2></div>
      <button onClick={openCollection} className="club-text-action">Voir tous les succès <ChevronRightIcon/></button></header>
    {loading && <div className="club-achievements-state" role="status"><span className="loading loading-spinner"/>Chargement de vos succès…</div>}
    {!loading && recentError && <p className="club-form-error" role="alert">Impossible de charger les succès.</p>}
    {!loading && !recentError && !items.length && <div className="club-achievements-empty"><span>Aucun succès pour le moment.</span><small>Jouez pour en débloquer.</small></div>}
    {items.length > 0 && <div className="club-achievement-strip">
      {items.map(item => <AchievementMedal key={item.id} item={item} onOpen={setPreview} compact requested/>)}
    </div>}

    {collectionOpen && <AchievementDialog dialogRef={collection} titleId="collection-title" className="club-collection-dialog"
      onDismiss={() => setCollectionOpen(false)}>
      <header><div><p className="club-eyebrow">Succès</p><h2 id="collection-title" tabIndex={-1}>Tous vos succès</h2>
        <p>{loadingCollection ? 'Chargement…' : `${unlockedCount} succès obtenus sur ${allItems.length || '—'}`}</p>
      </div><button className="club-icon-button" onClick={() => setCollectionOpen(false)} aria-label="Fermer"><CloseIcon/></button></header>
      {loadingCollection && !allItems.length && <div className="club-achievements-state" role="status"><span className="loading loading-spinner"/>Chargement des succès…</div>}
      {collectionError && <p className="club-form-error" role="alert">Impossible de charger les succès.</p>}
      {allItems.length > 0 && <div className="club-collection-grid">{allItems.map(item =>
        <AchievementMedal key={item.id} item={item} onOpen={setPreview} requested={requested.has(item.id)} priority={first.has(item.id)}
          checking={(loadingCollection || collectionError) && item.achievement.rarity === 'Rubis' && !item.achievement.secret}/>
      )}</div>}
    </AchievementDialog>}

    {preview && <AchievementDialog dialogRef={detail} titleId="achievement-title" className="club-achievement-detail"
      onDismiss={() => setPreview(null)}>
      <button className="club-icon-button club-detail-close" onClick={() => setPreview(null)} aria-label="Fermer"><CloseIcon/></button>
      <div className={`club-detail-medal ${preview.unlocked_at ? 'is-unlocked' : 'is-locked'}`}><MedalImage achievement={preview.achievement} detail priority/></div>
      <p className="club-eyebrow">{preview.unlocked_at ? preview.achievement.rarity : preview.achievement.secret ? 'Rubis · Non débloqué' : 'Succès à découvrir'}</p>
      <h2 id="achievement-title" tabIndex={-1}>{preview.achievement.name}</h2>
      <p>{preview.achievement.description}</p>
      {preview.unlocked_at && <small>Obtenu le {new Date(preview.unlocked_at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}</small>}
    </AchievementDialog>}
  </section>
}
