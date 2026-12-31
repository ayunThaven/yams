
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { GameState, ScoreSheet } from '@/types/game'
import { setGameUncertain, stopStaleGameWriter } from './gameTransactions'

export type ScoreActionWrite = {
  gamePlayerId: string
  playerName: string
  turnNumber: number
  category: string
  diceValues: number[]
  score: number
  totalAfter: number
  yamsFace: number | null
}

type Transition =
  | { kind: 'start' | 'snapshot' | 'finalization_complete' }
  | { kind: 'score'; action: ScoreActionWrite }
  | { kind: 'abandon'; action: { gamePlayerId: string; playerName: string; score: number; scoreSheet: ScoreSheet; yamsCount: number; yamsFaces: number[] } }

type Snapshot = { state: GameState & { mutationId?: string; rejectedMutationId?: string; achievementContext?: unknown }; version: number; turn_expires_at: string | null }
type SnapshotRow = Snapshot & { game_id: string }

export type StoredGameSnapshot = {
  gameId: string
  state: GameState
  turnExpiresAt: number | null
}

const snapshotVersions = new Map<string, number>()

export function confirmedVersion(id: string) { return snapshotVersions.get(id) }

export function confirmFinalizationVersion(roomId: string, version: number): void {
  snapshotVersions.set(roomId, Math.max(snapshotVersions.get(roomId) ?? 0, version))
}

function knownRejection(error: { code?: string } | null): boolean {
  // A database error received from PostgREST is evidence of rollback. A
  // transport or gateway error carries no such guarantee.
  return Boolean(error?.code && /^(22|23|25|40|42|55|P0|PT)[0-9A-Z]{3}$/.test(error.code))
}

export class GameRepository {
  constructor(private readonly supabase: SupabaseClient) {}

  async save(state: GameState, transition: Transition = { kind: 'snapshot' }): Promise<void> {
    const id = state.roomId
    const version = snapshotVersions.get(id) ?? 0
    const mutationId = randomUUID()
    const turnExpiresAt = state.gameStatus === 'playing' && state.turnStartTime !== undefined && state.turnTimeLeft !== undefined
      ? new Date(state.turnStartTime + state.turnTimeLeft * 1000).toISOString() : null
    const { data, error } = await this.supabase.rpc('commit_game_transition', {
      p_game_id: id,
      p_state: { ...state, mutationId },
      p_expected_version: version,
      p_turn_expires_at: turnExpiresAt,
      p_kind: transition.kind,
      p_action: 'action' in transition ? transition.action : null,
    }).abortSignal(AbortSignal.timeout(10000))
    if (!error && (data === version + 1 || (transition.kind === 'finalization_complete' && typeof data === 'number' && data >= version))) {
      snapshotVersions.set(id, data)
      return
    }
    if (knownRejection(error)) {
      if (error?.code === 'PT409' || error?.code === '40001') stopStaleGameWriter(id)
      throw new Error(error?.message ?? 'Écriture de jeu refusée.')
    }
    await this.reconcile(state, version, mutationId, transition)
  }

  private async reconcile(state: GameState, version: number, mutationId: string, transition: Transition): Promise<void> {
    const id = state.roomId
    setGameUncertain(id, true)
    try {
      let delay = 1000
      while (true) {
        const { data, error } = await this.supabase.rpc('reconcile_game_transition', {
          p_game_id: id, p_expected_version: version, p_mutation_id: mutationId,
        }).abortSignal(AbortSignal.timeout(10000))
        if (!error && typeof data?.version === 'number') {
          if (transition.kind === 'finalization_complete' && data.state?.finalizationPending === false
              && data.state.finishReason === state.finishReason) {
            confirmFinalizationVersion(id, data.version)
            return
          }
          if (data.fenced) {
            snapshotVersions.set(id, data.version)
            throw new Error('Écriture de jeu non appliquée.')
          }
          if (data.version !== version + 1 || data.state?.mutationId !== mutationId) {
            stopStaleGameWriter(id)
            throw new Error('Version de jeu modifiée par un autre écrivain.')
          }
          if (transition.kind !== 'score' || await this.scoreMatches(id, transition.action)) {
            snapshotVersions.set(id, data.version)
            return
          }
        }
        console.warn('[GAME] Réconciliation en attente', id, transition.kind)
        await wait(delay, undefined, { ref: false })
        delay = Math.min(delay * 2, 30000)
      }
    } finally {
      setGameUncertain(id, false)
    }
  }

  private async scoreMatches(id: string, action: ScoreActionWrite): Promise<boolean> {
    const { data, error } = await this.supabase.from('game_score_actions')
      .select('score,turn_number,dice_values,total_after,yams_face')
      .eq('game_id', id).eq('game_player_id', action.gamePlayerId).eq('category', action.category)
      .abortSignal(AbortSignal.timeout(10000)).maybeSingle()
    if (error) return false
    if (!data || !isDeepStrictEqual(data, {
      score: action.score, turn_number: action.turnNumber, dice_values: action.diceValues,
      total_after: action.totalAfter, yams_face: action.yamsFace,
    })) {
      stopStaleGameWriter(id)
      throw new Error('Action de score incompatible avec le snapshot confirmé.')
    }
    return true
  }

  async load(gameId: string): Promise<GameState | null> {
    const { data, error } = await this.supabase.from('game_snapshots').select('state,version,turn_expires_at').eq('game_id', gameId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return null
    return (await this.restore(gameId, data as Snapshot)).state
  }

  private async restore(gameId: string, snapshot: Snapshot): Promise<StoredGameSnapshot> {
    const state = { ...snapshot.state }
    delete state.mutationId
    delete state.rejectedMutationId
    delete state.achievementContext
    for (const player of state.players) {
      if (player.gamePlayerId) continue
      if (!player.userId) throw new Error('Snapshot participant identity missing')
      const { data, error } = await this.supabase.rpc('ensure_user_game_player', {
        p_game_id: gameId, p_user_id: player.userId, p_player_name: player.name,
      })
      if (error || typeof data !== 'string') throw new Error(error?.message || 'Snapshot participant missing')
      player.gamePlayerId = data
      player.identityKind = 'USER'
    }
    snapshotVersions.set(gameId, snapshot.version)
    return {
      gameId, state,
      turnExpiresAt: snapshot.turn_expires_at ? new Date(snapshot.turn_expires_at).getTime() : null,
    }
  }

  private async listSnapshots(pending: boolean): Promise<SnapshotRow[]> {
    const rows: SnapshotRow[] = []
    const size = 200
    for (let offset = 0; ; offset += size) {
      const request = this.supabase.from('game_snapshots')
        .select('game_id,state,version,turn_expires_at,games!inner(status)')
      const filtered = pending
        ? request.eq('state->>finalizationPending', 'true')
        : request.in('games.status', ['waiting', 'in_progress'])
      const { data, error } = await filtered.order('game_id').range(offset, offset + size - 1)
        .abortSignal(AbortSignal.timeout(10000))
      if (error) throw new Error(error.message)
      rows.push(...data as SnapshotRow[])
      if (data.length < size) return rows
    }
  }

  async loadActive(): Promise<StoredGameSnapshot[]> {
    const active = await this.listSnapshots(false)
    const pending = await this.listSnapshots(true)
    const snapshots = new Map([...active, ...pending].map(row => [row.game_id, row]))
    return Promise.all([...snapshots].map(([id, snapshot]) => this.restore(id, snapshot)))
  }
}
