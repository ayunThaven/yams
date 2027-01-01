import HomeActions from '@/components/HomeActions'
import ClubBoardPreview from '@/components/game/ClubBoardPreview'

export default function HomePage() {
  return <div className="club-home">
    <section className="club-hero">
      <div className="club-hero-copy">
        <p className="club-eyebrow">Yams en ligne</p>
        <h1>Les dés sont jetés.<br/><em>À vous de jouer.</em></h1>
        <p className="club-hero-lead">Jouez au Yams avec vos proches, en ligne et en temps réel.</p>
        <HomeActions />
        <dl className="club-hero-facts"><div><dt>3</dt><dd>variantes</dd></div><div><dt>8</dt><dd>joueurs</dd></div><div><dt>13</dt><dd>tours décisifs</dd></div></dl>
      </div>
      <ClubBoardPreview />
    </section>
    <section className="club-home-steps">
      <header><p className="club-eyebrow">Simple et rapide</p><h2>Jouez sans installation.</h2></header>
      <ol><li><span>01</span><h3>Créez une partie</h3><p>Choisissez un mode et invitez jusqu’à sept amis.</p></li><li><span>02</span><h3>Partagez le code</h3><p>Chaque tour est synchronisé en temps réel.</p></li><li><span>03</span><h3>Suivez votre progression</h3><p>Retrouvez vos scores, vos séries et vos succès.</p></li></ol>
    </section>
  </div>
}
