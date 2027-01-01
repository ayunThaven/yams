import type { ScoreCategory } from '@/types/game'

export const UPPER_CATEGORIES: Array<{ key: ScoreCategory; label: string }> = [
  { key: 'ones', label: 'As' },
  { key: 'twos', label: 'Deux' },
  { key: 'threes', label: 'Trois' },
  { key: 'fours', label: 'Quatre' },
  { key: 'fives', label: 'Cinq' },
  { key: 'sixes', label: 'Six' },
]

export const LOWER_CATEGORIES: Array<{ key: ScoreCategory; label: string }> = [
  { key: 'threeOfKind', label: 'Brelan' },
  { key: 'fourOfKind', label: 'Carré' },
  { key: 'fullHouse', label: 'Full' },
  { key: 'smallStraight', label: 'P. suite' },
  { key: 'largeStraight', label: 'G. suite' },
  { key: 'yams', label: 'Yams' },
  { key: 'chance', label: 'Chance' },
]
