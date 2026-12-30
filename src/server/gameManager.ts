// Gestionnaire de l'état des parties côté serveur



import { GameState, ScoreCategory, GameVariant, ScoreSheet } from '../types/game'
import { calculateScore, calculateTotalScore, createEmptyScoreSheet, isScoreSheetComplete } from '../lib/yamsLogic'
import { canChooseCategory } from '../lib/variantLogic'
import { createDice, rollUnlockedDice } from './diceManager'
import { getGameState, deleteGameState, clearAllGames as clearAllGameStates, restoreGameState } from './gameStateManager'
import { clearTurnTimer, clearAllTimers } from './timerManager'

/**
 * Nettoie tous les gestionnaires de jeu (utilisé au redémarrage du serveur)
 */
export function clearAllGames(): void {
  clearAllGameStates()
  clearAllTimers()
}

// Ré-exporter pour compatibilité
export { getGameState }
export { restoreGameState }

/**
 * Initialise une nouvelle partie
 */
export function createGameState(
  roomId: string, 
  players: { id: string; name: string; userId?: string; guestSessionId?: string; gamePlayerId?: string; avatar?: string }[],
  variant: GameVariant = 'classic'
): GameState {
  // Mode développement : pré-remplir les scores pour des tests rapides
  
  const gameState: GameState = {
    roomId,
    players: [...players].sort(() => Math.random() - 0.5).map(p => ({
      id: p.id,
      name: p.name,
      userId: p.userId,
      guestSessionId: p.guestSessionId,
      gamePlayerId: p.gamePlayerId,
      identityKind: p.userId ? 'USER' : 'GUEST',
      avatar: p.avatar,
      scoreSheet: createEmptyScoreSheet(),
      totalScore: 0,
      abandoned: false,
      yamsFaces: [],
    })),
    currentPlayerIndex: 0,
    dice: createDice(),
    rollsLeft: 3,
    turnNumber: 1,
    gameStatus: 'playing',
    winner: null,
    variant,
  }
  
  return gameState
}

/**
 * Lance les dés (sauf ceux qui sont verrouillés)
 */
export function rollDice(game: GameState, playerId: string): GameState | null {
  
  // Vérifier que c'est le tour du joueur
  if (game.gameStatus !== 'playing') return null
  const currentPlayer = game.players[game.currentPlayerIndex]
  if (currentPlayer.id !== playerId) {
    return null
  }
  
  // Vérifier que le joueur n'a pas abandonné
  if (currentPlayer.abandoned) {
    return null
  }
  
  if (game.rollsLeft <= 0) {
    return null
  }
  
  // Lancer uniquement les dés non verrouillés
  game.dice = rollUnlockedDice(game.dice)
  game.rollsLeft--
  
  return game
}

/**
 * Verrouille/déverrouille un dé
 */
export function toggleDieLock(game: GameState, playerId: string, dieIndex: number): GameState | null {
  if (dieIndex < 0 || dieIndex >= 5) return null
  
  // Vérifier que c'est le tour du joueur
  if (game.gameStatus !== 'playing') return null
  const currentPlayer = game.players[game.currentPlayerIndex]
  if (currentPlayer.id !== playerId) {
    return null
  }
  
  // Vérifier que le joueur n'a pas abandonné
  if (currentPlayer.abandoned) {
    return null
  }
  
  game.dice[dieIndex].locked = !game.dice[dieIndex].locked
  
  return game
}

/**
 * Choisit une catégorie de score et passe au joueur suivant
 */
export function chooseScore(
  game: GameState,
  playerId: string, 
  category: ScoreCategory
): GameState | null {
  
  if (game.gameStatus !== 'playing') return null
  const currentPlayer = game.players[game.currentPlayerIndex]
  if (currentPlayer.id !== playerId) {
    return null
  }
  
  // Vérifier que le joueur n'a pas abandonné
  if (currentPlayer.abandoned) {
    return null
  }
  
  // Vérifier que la catégorie peut être choisie selon la variante
  if (!canChooseCategory(game.variant, category, currentPlayer.scoreSheet)) {
    return null
  }
  
  // Calculer et enregistrer le score
  const diceValues = game.dice.map(d => d.value)
  const score = calculateScore(category, diceValues)
  currentPlayer.scoreSheet[category] = score
  currentPlayer.totalScore = calculateTotalScore(currentPlayer.scoreSheet)

  const yamsFace = diceValues.every((value) => value === diceValues[0]) ? diceValues[0] : null
  if (yamsFace !== null && yamsFace >= 1 && yamsFace <= 6) {
    currentPlayer.yamsFaces ??= []
    if (!currentPlayer.yamsFaces.includes(yamsFace)) {
      currentPlayer.yamsFaces.push(yamsFace)
    }
  }
  
  
  // Passer au joueur suivant actif (non-abandonné)
  const oldIndex = game.currentPlayerIndex
  game.currentPlayerIndex = getNextActivePlayerIndex(game)
  
  // Si on revient au premier joueur, on passe au tour suivant
  if (game.currentPlayerIndex <= oldIndex) {
    game.turnNumber++
  }
  
  // Réinitialiser pour le prochain tour
  game.dice = createDice()
  game.rollsLeft = 3
  
  // Vérifier si la partie est terminée (13 tours OU tous les joueurs actifs ont fini)
  const activePlayers = game.players.filter(p => !p.abandoned)
  const allActivePlayersFinished = activePlayers.every(p => isScoreSheetComplete(p.scoreSheet))
  
  if (game.turnNumber > 13 || allActivePlayersFinished) {
    game.gameStatus = 'finished'
    // Les ex æquo partagent la victoire : conserver tous les noms pour
    // les messages et l'historique, l'interface finale se base sur les scores.
    const topScore = Math.max(...activePlayers.map((player) => player.totalScore))
    const winners = activePlayers.filter((player) => player.totalScore === topScore)
    game.winner = winners.map((player) => player.name).join(' et ')
  }
  
  return game
}

/**
 * Marque un joueur comme ayant abandonné
 */
export function removePlayer(game: GameState, playerId: string): GameState | null {
  if (game.gameStatus !== 'playing') return null
  
  const playerIndex = game.players.findIndex(p => p.id === playerId)
  if (playerIndex === -1 || game.players[playerIndex].abandoned) return null
  
  const player = game.players[playerIndex]
  
  // Marquer le joueur comme ayant abandonné
  player.abandoned = true
  
  // Compter les joueurs actifs (non-abandonnés)
  const activePlayers = game.players.filter(p => !p.abandoned)
  
  if (activePlayers.length === 0) {
    // Plus personne, partie annulée
    game.gameStatus = 'finished'
    game.winner = null
    return game
  } else if (activePlayers.length === 1) {
    // Un seul joueur reste, il gagne
    game.gameStatus = 'finished'
    game.winner = activePlayers[0].name
    return game
  } else {
    // 2+ joueurs restent, passer au prochain joueur actif
    if (playerIndex === game.currentPlayerIndex) {
      // Si c'était le tour du joueur qui abandonne, passer au suivant
      game.currentPlayerIndex = getNextActivePlayerIndex(game)
      // Réinitialiser les dés pour le prochain joueur
      game.dice = createDice()
      game.rollsLeft = 3
    }
    
    return game
  }
}

/**
 * Trouve l'index du prochain joueur actif (non-abandonné)
 */
function getNextActivePlayerIndex(game: GameState): number {
  let nextIndex = (game.currentPlayerIndex + 1) % game.players.length
  let attempts = 0
  
  // Chercher le prochain joueur non-abandonné
  while (game.players[nextIndex].abandoned && attempts < game.players.length) {
    nextIndex = (nextIndex + 1) % game.players.length
    attempts++
  }
  
  return nextIndex
}

/**
 * Trouve la meilleure catégorie disponible pour les dés actuels
 */
function findBestAvailableCategory(diceValues: number[], scoreSheet: ScoreSheet, variant: GameVariant): ScoreCategory | null {
  const categories: ScoreCategory[] = [
    'ones', 'twos', 'threes', 'fours', 'fives', 'sixes',
    'threeOfKind', 'fourOfKind', 'fullHouse', 
    'smallStraight', 'largeStraight', 'yams', 'chance'
  ]
  
  let bestCategory: ScoreCategory | null = null
  let bestScore = -1
  
  for (const category of categories) {
    // Vérifier si la catégorie est disponible
    if (scoreSheet[category] !== null) continue
    
    // Vérifier si la catégorie peut être choisie selon la variante
    if (!canChooseCategory(variant, category, scoreSheet)) continue
    
    const score = calculateScore(category, diceValues)
    
    if (score > bestScore) {
      bestScore = score
      bestCategory = category
    }
  }
  
  return bestCategory
}

/**
 * Gère l'expiration du timer : choisit automatiquement le meilleur score
 * Retourne l'état du jeu mis à jour ainsi que la catégorie et le score choisis
 */
export function handleTimerExpired(game: GameState): {
  gameState: GameState
  category: ScoreCategory
  score: number
  playerName: string
  userId: string | null
  gamePlayerId?: string
  diceValues: number[]
  turnNumber: number
  totalAfter: number
  yamsFace: number | null
} | null {
  
  if (game.gameStatus !== 'playing') return null
  const currentPlayer = game.players[game.currentPlayerIndex]
  const playerName = currentPlayer.name
  const turnNumber = game.turnNumber
  
  // Si aucun lancer n'a été fait, simuler un lancer
  if (game.rollsLeft === 3) {
    game.dice = createDice()
    game.rollsLeft = 2
  }
  
  // Trouver le meilleur score possible
  const diceValues = game.dice.map(d => d.value)
  const bestCategory = findBestAvailableCategory(diceValues, currentPlayer.scoreSheet, game.variant)
  
  if (!bestCategory) {
    return null
  }
  
  // Calculer le score avant de le choisir
  const scoreValue = calculateScore(bestCategory, diceValues)

  // Choisir automatiquement le meilleur score
  const updatedGameState = chooseScore(game, currentPlayer.id, bestCategory)
  
  if (!updatedGameState) return null
  
  return {
    gameState: updatedGameState,
    category: bestCategory,
    score: scoreValue,
    playerName,
    userId: currentPlayer.userId ?? null,
    gamePlayerId: currentPlayer.gamePlayerId,
    diceValues,
    turnNumber,
    totalAfter: updatedGameState.players.find((player) => player.id === currentPlayer.id)?.totalScore ?? currentPlayer.totalScore,
    yamsFace: bestCategory === 'yams' && diceValues.every((value) => value === diceValues[0]) ? diceValues[0] : null,
  }
}

/**
 * Supprime une partie et nettoie ses timers
 */
export function deleteGameAndTimers(roomId: string): void {
  clearTurnTimer(roomId)
  deleteGameState(roomId)
}
