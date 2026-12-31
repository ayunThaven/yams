
# Migrations actives Club & Guest

Empreintes SHA-256 du contenu Git, avec fins de ligne LF.

| Version | Fichier | SHA-256 |
| --- | --- | --- |
| 20261229121906 | `20261229121906_post_hotfix_baseline.sql` | `3720e9c14f86ae8567989e355bf40644463f6e924c3a2dac4d440dbee9e3b017` |
| 20261229121911 | `20261229121911_club_guest.sql` | `cc44a2a908b92ee99020cdc1721581adb120052062de55a6b304c5e3e180bc6c` |
| 20261230140000 | `20261230140000_game_transaction_integrity.sql` | `75962fe5f61716cf8931160e82c8ca301ed8bc3534b24c86f7787c297437d0c4` |
| 20261231120000 | `20261231120000_game_drain.sql` | `b2c4d5179d184f67aa758fc35821e9b191e3dd5b2f1d34a21c6db835aec327b1` |

Les versions 001–035 sont archivées hors chemin CLI. Leur provenance et leurs empreintes Git figurent dans [le manifeste historique](archive/pre_club_guest/MANIFEST.txt).

Sur base vierge, appliquer les quatre versions avec la CLI 3.8.0 et le [profil de transition](transition.config.toml). Pour un départ en post-035, prouver l’équivalence du catalogue et immobiliser les écrivains avant d’enregistrer le socle appliqué. Le dry-run doit alors lister `20261229121911`, `20261230140000`, puis `20261231120000`. Si 005A est déjà appliquée et attestée, seule la dernière version doit rester. Contrôler le registre après COMMIT, recharger PostgREST et confirmer les droits avant de démarrer le candidat.

La version 20261231120000 initialise le contrôle opérationnel en MAINTENANCE. Vérifier la révision zéro et la sonde, puis exiger une ouverture signée sur le processus cible. Aucun démarrage métier sans configuration opérateur.

La version 20261230140000 ajoute trois RPC serveur pour engager une transition de jeu, résoudre une réponse de transaction perdue et figer les données des succès au moment de la finalisation. Elle réutilise les colonnes et contraintes existantes. Elle conserve les signatures de 032–035, les droits clients et les anciens blobs. Aucun backfill des parties V1 actives, aucune exécution distante dans CLUB-GUEST-005A.
