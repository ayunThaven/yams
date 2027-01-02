import { randomUUID } from 'node:crypto'
import type { Achievement, AchievementListingItem, MedalArt } from '@/types/achievement'
import files from './medal-art.json'

export type CatalogueAchievement = Pick<Achievement, 'id' | 'name' | 'description' | 'image_path' | 'rarity'>

const catalogue: Record<string, MedalArt> = files

export function presentAchievement(
  entry: CatalogueAchievement, unlock?: { id: string; unlocked_at: string },
): AchievementListingItem {
  const art = catalogue[entry.image_path] ?? null
  const secret = entry.rarity === 'Rubis' && !unlock
  const id = secret
    ? 'secret-' + (art?.small.split('/').at(-1)?.slice(0, -5) ?? randomUUID())
    : entry.id

  return {
    id: unlock?.id ?? (secret ? id : 'locked-' + id),
    unlocked_at: unlock?.unlocked_at ?? null,
    achievement: {
      id,
      name: secret ? 'Succès secret' : entry.name,
      description: secret ? 'Jouez pour découvrir les conditions de cette médaille.' : entry.description,
      rarity: entry.rarity,
      image_path: art?.small ?? (secret ? null : entry.image_path),
      art,
      secret,
    },
  }
}

export function presentAward(entry: Achievement): Achievement {
  return { ...entry, image_path: catalogue[entry.image_path]?.dense ?? entry.image_path }
}
