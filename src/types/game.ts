// Types pour le jeu de Yams

export type GameVariant = 'classic' | 'descending' | 'ascending'

export type GameVisibility = 'PRIVATE' | 'PUBLIC'
export type MatchType = 'CASUAL' | 'RANKED'

/** A persisted participant always has exactly one server-owned identity. */
export type PlayerIdentity =
  | { kind: 'USER'; userId: string; guestSessionId?: never }
  | { kind: 'GUEST'; guestSessionId: string; userId?: never }

export type GameParticipant = PlayerIdentity & {
  id: string
  gameId: string
  playerName: string
}

export type GameEndReason = 'completed' | 'abandon' | 'timeout' | 'server_interrupted'

export type ScoreCategory = 
  | 'ones' | 'twos' | 'threes' | 'fours' | 'fives' | 'sixes'
  | 'threeOfKind' | 'fourOfKind' | 'fullHouse' 
  | 'smallStraight' | 'largeStraight' | 'yams' | 'chance'

export interface ScoreSheet {
  // Section supérieure
  ones: number | null
  twos: number | null
  threes: number | null
  fours: number | null
  fives: number | null
  sixes: number | null
  
  // Section inférieure
  threeOfKind: number | null
  fourOfKind: number | null
  fullHouse: number | null
  smallStraight: number | null
  largeStraight: number | null
  yams: number | null
  chance: number | null
}

export interface Die {
  value: number // 1-6
  locked: boolean // Si le dé est verrouillé (gardé pour le prochain lancer)
}

export interface PlayerGameState {
  id: string
  name: string
  gamePlayerId?: string
  guestSessionId?: string
  identityKind?: PlayerIdentity['kind']
  userId?: string  // UUID de l'utilisateur (optionnel pour compatibilité)
  avatar?: string
  scoreSheet: ScoreSheet
  totalScore: number
  abandoned: boolean
  /** Faces obtained when all five dice matched during this game. */
  yamsFaces?: number[]
}

export interface GameState {
  roomId: string
  players: PlayerGameState[]
  currentPlayerIndex: number
  dice: Die[]
  rollsLeft: number // 3, 2, 1, ou 0
  turnNumber: number // 1-13 (13 tours au total)
  gameStatus: 'waiting' | 'playing' | 'finished' | 'server_interrupted'
  winner: string | null
  variant: GameVariant // Type de partie : classique, montante ou descendante
  turnTimeLeft?: number // Temps restant pour le tour actuel en secondes
  turnStartTime?: number // Timestamp de début du tour
  finishReason?: GameEndReason
  finalizationPending?: boolean
}

export interface RollDiceAction {
  roomId: string
  lockedDice: boolean[] // Array de 5 booléens indiquant quels dés garder
}

export interface ChooseScoreAction {
  roomId: string
  category: ScoreCategory
}

export type PlayerResult = PlayerIdentity & {
  gamePlayerId?: string
  gameId: string
  playerName: string
  score: number
  won: boolean
  abandoned: boolean
  yamsCount: number
  xpGained: number
  reason: GameEndReason
  scoreSheet?: ScoreSheet
  yamsFaces?: number[]
}

export interface PersistedGameResult {
  gameId: string
  winner: string | null
  reason: GameEndReason
  players: PlayerResult[]
}

