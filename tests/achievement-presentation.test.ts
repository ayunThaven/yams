import assert from 'node:assert/strict'
import { test } from 'node:test'
import { presentAchievement, presentAward, type CatalogueAchievement } from '../src/server/achievementPresentation'

const rubric: CatalogueAchievement = {
  id: 'perfect_game',
  name: 'Titre réservé',
  description: 'Objectif réservé',
  image_path: '/images/achievements/Rubis/Medals_Rubis_PerfectGame.webp',
  rarity: 'Rubis',
}

test('la projection d’un Rubis verrouillé utilise uniquement une référence d’illustration opaque', () => {
  const { achievement, unlocked_at } = presentAchievement(rubric)
  assert.equal(achievement.name, 'Succès secret')
  assert.equal(achievement.secret, true)
  assert.equal(achievement.rarity, 'Rubis')
  assert.equal(unlocked_at, null)
  assert.match(achievement.id, /^secret-[a-f0-9]{20}$/)
  assert.match(achievement.image_path ?? '', /^\/images\/medals\/[a-f0-9]{20}\.webp$/)
  assert.equal(JSON.stringify(achievement).includes(rubric.id), false)
  assert.equal(JSON.stringify(achievement).includes(rubric.description), false)
  assert.equal(JSON.stringify(achievement).includes(rubric.image_path), false)
})

test('après attribution, la même illustration est associée aux informations d’origine', () => {
  const secret = presentAchievement(rubric)
  const owned = presentAchievement(rubric, { id: 'historical-award', unlocked_at: '2024-01-03T00:00:00Z' })
  assert.equal(owned.id, 'historical-award')
  assert.equal(owned.achievement.id, rubric.id)
  assert.equal(owned.achievement.name, rubric.name)
  assert.equal(owned.achievement.description, rubric.description)
  assert.equal(owned.achievement.secret, false)
  assert.deepEqual(owned.achievement.art, secret.achievement.art)
  const notice = presentAward({ ...rubric, category: 'special', created_at: '2024-01-01' })
  assert.equal(notice.name, rubric.name)
  assert.equal(notice.image_path, owned.achievement.art?.dense)
})

test('une autre rareté garde son nom et la projection ne révèle pas le chemin Rubis inconnu', () => {
  const bronze = presentAchievement({ ...rubric, id: 'join_game', rarity: 'Bronze',
    image_path: '/images/achievements/Bronze/Medals_Bronze_JoinGame.webp' })
  assert.equal(bronze.achievement.name, rubric.name)
  assert.equal(bronze.achievement.secret, false)
  const unknown = presentAchievement({ ...rubric, image_path: '/images/unknown-secret.webp' }).achievement
  assert.equal(unknown.secret, true)
  assert.equal(unknown.image_path, null)
  assert.equal(unknown.art, null)
})
