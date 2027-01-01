'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import BackofficePageHeader from '@/components/backoffice/BackofficePageHeader'
import AnnouncementContent from '@/components/announcements/AnnouncementContent'
import {
  announcementAudienceLabels, announcementAudiences, announcementLimits, announcementStatusLabels,
  announcementStatuses, announcementTypeLabels, announcementTypes,
  type AnnouncementFields, type AnnouncementRow, type AnnouncementAudience, type AnnouncementType,
} from '@/types/announcement'

type FormFields = Omit<AnnouncementFields, 'expires_at'> & { expiration: string }
const empty: FormFields = { title: '', body: '', type: 'UPDATE', audience: 'ALL', expiration: '' }
const dateTime = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })
const formatDate = (value: string | null) => value ? dateTime.format(new Date(value)) : '—'
const labels = { publish: 'Publier', archive: 'Archiver', delete: 'Supprimer' }

function localDate(value: string) {
  const date = new Date(value)
  const pad = (part: number) => String(part).padStart(2, '0')
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-')
    + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

export default function AnnouncementsEditor() {
  const [rows, setRows] = useState<AnnouncementRow[]>([])
  const [statusFilter, setStatus] = useState('')
  const [typeFilter, setType] = useState('')
  const [reload, setReload] = useState(0)
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [feedback, setFeedback] = useState<{ text: string; error?: true }>()
  const [changing, setChanging] = useState(false)
  const [editing, setEditing] = useState<AnnouncementRow | null>()
  const [fields, setFields] = useState<FormFields>(empty)
  const preview = useRef<HTMLDialogElement>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const filters = new URLSearchParams()
    if (statusFilter) filters.set('status', statusFilter)
    if (typeFilter) filters.set('type', typeFilter)
    setLoading(true); setListError('')
    async function list() {
      try {
        const response = await fetch('/api/backoffice/announcements?' + filters, {
          signal: controller.signal, cache: 'no-store',
        })
        if (!response.ok) throw new Error('Impossible de charger les annonces.')
        const { data } = await response.json()
        if (!controller.signal.aborted) setRows(data)
      } catch {
        if (!controller.signal.aborted) setListError('Impossible de charger les annonces.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void list()
    return () => controller.abort()
  }, [statusFilter, typeFilter, reload])

  useEffect(() => {
    const node = preview.current
    if (!node || !previewOpen) return
    const focused = document.activeElement
    node.showModal()
    node.querySelector<HTMLElement>('h2')?.focus()
    return () => {
      node.close()
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus()
    }
  }, [previewOpen])

  function openEditor(row: AnnouncementRow | null) {
    setFeedback(undefined)
    setEditing(row)
    setFields(row ? {
      title: row.title, body: row.body, type: row.type, audience: row.audience,
      expiration: row.expires_at ? localDate(row.expires_at) : '',
    } : empty)
  }

  async function mutate(path: string, method: 'POST' | 'PATCH' | 'DELETE', payload?: unknown) {
    setChanging(true); setFeedback(undefined)
    try {
      const response = await fetch('/api/backoffice/announcements' + path, {
        method, headers: payload ? { 'Content-Type': 'application/json' } : {},
        body: payload ? JSON.stringify(payload) : undefined,
      })
      const result = await response.json().catch(() => null)
      if (!response.ok) throw new Error(result?.error ?? 'Action indisponible.')
      setEditing(undefined)
      setFeedback({ text: 'Annonce enregistrée.' })
      setReload(value => value + 1)
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : 'Action indisponible.', error: true })
      setReload(value => value + 1)
    } finally { setChanging(false) }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const { expiration, ...values } = fields
    const date = expiration ? new Date(expiration) : null
    if (date && !Number.isFinite(date.valueOf())) { setFeedback({text: 'Date invalide.', error: true}); return }
    // Preserve precision when a published announcement is edited without changing its expiry.
    const expiry = editing?.expires_at && expiration === localDate(editing.expires_at)
      ? new Date(editing.expires_at).toISOString()
      : date?.toISOString() ?? null
    const input = { ...values, expires_at: expiry }
    if (editing) await mutate('/' + editing.id, 'PATCH', { action: 'edit', version: editing.updated_at, fields: input })
    else await mutate('', 'POST', input)
  }

  function transition(row: AnnouncementRow, action: keyof typeof labels) {
    if (!window.confirm(labels[action] + ' « ' + row.title + ' » ?')) return
    if (action === 'delete') void mutate('/' + row.id + '?version=' + encodeURIComponent(row.updated_at), 'DELETE')
    else void mutate('/' + row.id, 'PATCH', { action, version: row.updated_at })
  }

  return <div className="space-y-5">
    <BackofficePageHeader eyebrow="Administration" title="Annonces" description="Préparez vos messages, puis publiez-les dans le hall."/>
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1">Statut<select className="bo-input" value={statusFilter} onChange={event => setStatus(event.target.value)}>
        <option value="">Tous les statuts</option>
        {announcementStatuses.map(status => <option key={status} value={status}>{announcementStatusLabels[status]}</option>)}
      </select></label>
      <label className="grid gap-1">Type<select className="bo-input" value={typeFilter} onChange={event => setType(event.target.value)}>
        <option value="">Tous les types</option>
        {announcementTypes.map(type => <option key={type} value={type}>{announcementTypeLabels[type]}</option>)}
      </select></label>
      <button className="bo-button-secondary px-3 py-2" disabled={changing} onClick={() => openEditor(null)}>Nouvelle annonce</button>
    </div>

    {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
    {editing !== undefined && <form className="bo-panel grid gap-4 p-4" onSubmit={save} aria-label="Éditeur d’annonce">
      <h2 className="text-xl font-bold">{editing ? 'Modifier l’annonce' : 'Nouvelle annonce'}</h2>
      <label className="grid gap-1">Titre<input className="bo-input" name="title" required maxLength={announcementLimits.title}
        value={fields.title} onChange={event => setFields({ ...fields, title: event.target.value })}/></label>
      <div className="bo-announcement-fields">
        <label className="grid gap-1">Type de l’annonce<select className="bo-input" value={fields.type}
          onChange={event => setFields({ ...fields, type: event.target.value as AnnouncementType })}>
          {announcementTypes.map(type => <option key={type} value={type}>{announcementTypeLabels[type]}</option>)}
        </select></label>
        <label className="grid gap-1">Audience<select className="bo-input" value={fields.audience}
          onChange={event => setFields({ ...fields, audience: event.target.value as AnnouncementAudience })}>
          {announcementAudiences.map(audience => <option key={audience} value={audience}>{announcementAudienceLabels[audience]}</option>)}
        </select></label>
        <label className="grid gap-1">Expiration facultative<input className="bo-input" type="datetime-local"
          value={fields.expiration} onChange={event => setFields({ ...fields, expiration: event.target.value })}/></label>
      </div>
      <label className="grid gap-1">Contenu Markdown<textarea className="bo-input" name="body" required rows={8}
        value={fields.body} maxLength={announcementLimits.body} aria-describedby="announcement-help"
        onChange={event => setFields({ ...fields, body: event.target.value })}/></label>
      <p className="text-sm text-slate-400" id="announcement-help">Titres, paragraphes, gras, italique, listes et liens HTTPS. {fields.body.length} / {announcementLimits.body}</p>
      <div className="flex flex-wrap gap-2">
        <button className="bo-button-secondary px-3 py-2" type="button" onClick={() => setPreviewOpen(true)}>Prévisualiser</button>
        <button className="bo-button-secondary px-3 py-2" disabled={changing}>{editing ? 'Enregistrer' : 'Enregistrer le brouillon'}</button>
        <button className="bo-button-secondary px-3 py-2" type="button" disabled={changing} onClick={() => setEditing(undefined)}>Annuler</button>
      </div>
    </form>}

    {previewOpen && <dialog ref={preview} className="club-dialog club-announcement" aria-labelledby="announcement-preview-title"
      onCancel={event => { event.preventDefault(); setPreviewOpen(false) }}>
      <div className="club-announcement-scroll">
        <AnnouncementContent announcement={{ ...fields, id: editing?.id ?? '', expires_at: null,
          title: fields.title || 'Titre de l’annonce', published_at: editing?.published_at ?? null }} titleId="announcement-preview-title"/>
      </div>
      <footer><button className="club-button club-button-primary" onClick={() => setPreviewOpen(false)}>Fermer l’aperçu</button></footer>
    </dialog>}

    {listError ? <p role="alert">{listError} <button type="button" onClick={() => setReload(value => value + 1)}>Réessayer</button></p>
      : loading ? <p role="status">Chargement…</p>
        : rows.length === 0 ? <p>Aucune annonce.</p> : <div className="bo-panel overflow-x-auto" role="region" aria-label="Liste des annonces" tabIndex={0}>
          <table className="bo-table bo-announcement-table">
            <thead><tr>{['Titre', 'Type', 'Audience', 'Statut', 'Publication', 'Expiration', 'Actions'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
            <tbody>{rows.map(row => <tr key={row.id}>
              <th scope="row">{row.title}</th>
              <td data-label="Type">{announcementTypeLabels[row.type]}</td><td data-label="Audience">{announcementAudienceLabels[row.audience]}</td>
              <td data-label="Statut">{announcementStatusLabels[row.status]}</td><td data-label="Publication">{formatDate(row.published_at)}</td><td data-label="Expiration">{formatDate(row.expires_at)}</td>
              <td><div className="flex flex-wrap gap-2">
                {row.status !== 'ARCHIVED' && <button className="bo-button-secondary px-2 py-1" disabled={changing} onClick={() => openEditor(row)}>Modifier</button>}
                {row.status === 'DRAFT' && <>
                  <button className="bo-button-secondary px-2 py-1" disabled={changing} onClick={() => transition(row, 'publish')}>Publier</button>
                  <button className="bo-button-secondary px-2 py-1" disabled={changing} onClick={() => transition(row, 'delete')}>Supprimer</button>
                </>}
                {row.status === 'PUBLISHED' && <button className="bo-button-secondary px-2 py-1" disabled={changing} onClick={() => transition(row, 'archive')}>Archiver</button>}
              </div></td>
            </tr>)}</tbody>
          </table>
        </div>}
  </div>
}
