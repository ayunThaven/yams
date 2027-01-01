import { DiceMonogram } from '@/components/BrandMark'
import DieDotsDisplay from './DieDotsDisplay'
import { LOWER_CATEGORIES, UPPER_CATEGORIES } from './scoreSheetCategories'
import type { ScoreCategory } from '@/types/game'

const players: Array<{ name: string; scores: Partial<Record<ScoreCategory, number>> }> = [
  { name: 'Camille', scores: { ones: 3, threes: 9, fullHouse: 25 } },
  { name: 'Jules', scores: { twos: 6, sixes: 18, smallStraight: 30 } },
]
const totals = players.map(player => Object.values(player.scores).reduce((sum, score) => sum + score, 0))
const categories = [...UPPER_CATEGORIES, ...LOWER_CATEGORIES].filter(({ key }) =>
  players.some(player => player.scores[key] !== undefined) || key === 'yams'
)
const dice = [5, 2, 6, 6, 5]
const held = [false, false, true, true, false]

export default function ClubBoardPreview() {
  return (
    <figure className="club-table-preview" aria-labelledby="club-board-preview-caption">
      <figcaption className="club-preview-top" id="club-board-preview-caption">
        <span>Aperçu de la table</span><span className="club-preview-demo">Démonstration</span>
      </figcaption>
      <div className="club-preview-turn">
        <span className="club-game-identity"><DiceMonogram /><strong>Tour 4 <i>/ 13</i></strong></span>
        <span className="club-turn-state is-mine"><span aria-hidden="true" />Au tour de Camille</span>
      </div>
      <ul className="club-preview-players" aria-label="Participants et scores">
        {players.map((player, index) => (
          <li key={player.name} className={index === 0 ? 'club-player-chip is-active' : 'club-player-chip'}>
            <span aria-hidden="true">{player.name[0]}</span>
            <p><strong>{player.name}</strong><small>{index === 0 ? 'Lance les dés' : 'À la table'}</small></p>
            <b>{totals[index]}</b>
          </li>
        ))}
      </ul>
      <div className="club-felt-table club-preview-felt">
        <header><div><p className="club-eyebrow">La table</p><p className="club-preview-title">Votre lancer</p></div><span><b>2</b> lancers restants</span></header>
        <div className="club-dice-active club-preview-active">
          <header><span>Dés à relancer</span><small>3 disponibles</small></header>
          <div className="club-preview-dice" aria-label="Dés à relancer : 5, 2 et 5" role="img">
            {dice.map((value, index) => held[index] ? <span className="club-preview-empty-die" key={index} aria-hidden="true" /> : (
              <span className="club-preview-die" key={index} aria-hidden="true"><DieDotsDisplay value={value} /></span>
            ))}
          </div>
        </div>
        <div className="club-preview-held">
          <span>Gardés</span>
          <div className="club-preview-held-dice" role="img" aria-label="Deux dés gardés : 6 et 6">
            {dice.map((value, index) => held[index] && (
              <span className="club-preview-die" key={index} aria-hidden="true"><DieDotsDisplay value={value} /></span>
            ))}
          </div>
        </div>
        <span className="club-roll-button club-preview-roll"><DiceMonogram />Lancer les dés</span>
      </div>
      <table className="club-score-table club-preview-sheet">
        <caption>Feuille partagée <small>Extrait</small></caption>
        <thead><tr><th scope="col">Score</th>{players.map(({ name }, i) => <th key={name} scope="col" className={i === 0 ? 'club-preview-active-score' : ''}>{name}</th>)}</tr></thead>
        <tbody>
          {categories.map(({ key, label }) => (
            <tr key={key}>
              <th scope="row">{label}</th>
              {players.map(({ name, scores }, i) => <td key={name} className={i === 0 ? 'club-preview-active-score' : ''}>{scores[key] ?? <span className="club-score-empty">–</span>}</td>)}
            </tr>
          ))}
        </tbody>
        <tfoot><tr><th scope="row">Total</th>{players.map(({ name }, i) => <td key={name} className={i === 0 ? 'club-preview-active-score' : ''}>{totals[i]}</td>)}</tr></tfoot>
      </table>
    </figure>
  )
}
