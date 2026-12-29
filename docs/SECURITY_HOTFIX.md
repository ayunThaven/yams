# Accès serveur à Supabase

Base de revue du 13 décembre 2026 • main 4bc5032 • migration 032_server_only.sql

## Décision

Le navigateur utilise les routes Next et Socket.IO. Le serveur lit le JWT Yams dans le cookie HTTP-only. Supabase Auth ne porte pas cette identité. Les clients SSR et navigateur inutilisés ont été retirés. Le client unique dans src/lib/supabase/admin.ts est limité au serveur Node. La CI inspecte les fichiers suivis et les ressources statiques Next. Ce contrôle par motifs ne détecte pas tous les secrets possibles.

Le rôle service_role conserve BYPASSRLS. Il ne faut donc jamais transmettre sa clé, exposer un proxy SQL générique ou accepter une identité déclarée par un joueur. Les procédures prennent leurs identifiants du serveur. L’autorisation métier reste dans les routes et les gestionnaires de socket. Un rôle distinct par service nécessiterait de modifier la connexion et les identités PostgREST. Ce chantier est reporté.

## Matrice et risques

Dans la colonne des droits, L désigne SELECT, I INSERT, M UPDATE, S DELETE et X EXECUTE. Seul service_role reçoit les droits indiqués. Le catalogue des objets et signatures fait foi dans la migration. PUBLIC, anon et authenticated doivent avoir zéro droit métier, y compris au niveau colonne. Les accès HTTP publics ci-dessous sont intentionnels.

| Priorité | Ressource et constat avant correction | Appelants et contrôle | Droits après 032 |
|---|---|---|---|
| P0 | auth_local_users, email_verification_tokens, password_reset_tokens, auth_rate_limits. Identifiants, empreintes, jetons et compteurs potentiellement lisibles ou modifiables | src/lib/authServer.ts, authRateLimit.ts et src/app/api/auth/*/route.ts. Mot de passe, confirmation, expiration, usage unique et limiteur | LIM et X consume_auth_rate_limit |
| P0 | users. Profils et statistiques, anciennes policies Supabase Auth | authServer.ts crée le profil et annule une inscription incomplète. src/server/authMiddleware.ts et roomSecurityHelpers.ts lisent le profil. Statistiques calculées par le serveur | LIMS |
| P0 | games, game_players, game_results, game_snapshots. Risque de modification des parties et de TRUNCATE | api/games crée pour le JWT, api/games/[id]/meta lit les métadonnées publiques, api/history utilise le JWT. src/server/socketRoomHandlers.ts vérifie propriétaire et membres. socketGameHandlers.ts contrôle le tour. gameDbUtils.ts, gameRepository.ts et gameFinalization.ts persistent | LIM et X finalize_game, save_game_snapshot |
| P0 | game_score_actions. Preuves de jeu | gameRepository.ts et API back-office. Écriture couplée à la version du snapshot | LI et X record_score_action_and_snapshot |
| P0 | update_user_stats à cinq paramètres, autorité du propriétaire | Aucun appel direct trouvé. La résolution est ambiguë avec les paramètres par défaut. Conservation pour les dépendances historiques | Aucun X direct, y compris service_role. Version six arguments accessible au serveur pour record_canonical_game_result et src/lib/userStats.ts |
| P1 | game_player_results et RPC de compatibilité selon version du schéma | src/server/playerResultsService.ts appelle record_canonical_game_result. record_game_player_result délègue à cette fonction dans main | LIM et X des deux signatures si présentes |
| P1 | achievements et user_achievements, anciennes lectures sans filtre | src/lib/achievements.ts, src/server/achievementService.ts et gameFinalization.ts. Succès calculés côté serveur. Révocation par opérateur avec motif | L catalogue, LIMS attributions, X unlock_achievement |
| P1 | leaderboard et achievements_with_rarity_rank, droits du propriétaire | api/leaderboard, api/users/[id]/{profile,achievements} et gameFinalization.ts. Stats publiques et raretés, aucune donnée de connexion | L, security_invoker, règles de classement inchangées |
| P0 | backoffice_users, invitations, access_links, devices, recovery_codes. Risque de prise de contrôle | src/lib/backofficeAuth.ts, scripts/bootstrap-backoffice.ts, api/private-access, api/backoffice/{auth,team}. Appareil, défi MFA, version de session et rôle admin pour l’équipe | LIM et X consume_backoffice_access_link, consume_backoffice_recovery_code, complete_backoffice_activation |
| P0 | backoffice_audit_logs et opérations sensibles | api/backoffice/players/[id]/{stats,achievements} et tickets/[id]/resolve-with-reward. Session opérateur, origine, motif et journalisation | LI des journaux, X backoffice_update_player_stats, backoffice_grant_achievement, backoffice_revoke_achievement, backoffice_resolve_ticket_with_reward |
| P1 | bug_tickets, bug_ticket_attachments, captures privées | api/tickets et api/backoffice/tickets. Filtrage par déclarant ou accès opérateur. Upload et nettoyage serveur, URL signée 300 s | LIM tickets, LI pièces, bucket privé bug-report-attachments si installé. Aucun changement de storage |
| P2 | Fonctions de calcul et triggers | xp_for_level et level_from_xp appelées par les statistiques. handle_updated_at et prevent_backoffice_audit_mutation appelées par triggers | X calculs, aucun appel direct aux triggers |
| P2 | Privilèges implicites à la création | Migrations avec postgres exclusivement. Revérifier les autres créateurs séparément | Aucun octroi client par défaut dans public pour ce créateur |
| P3 | Clients et paramètres historiques | Providers.tsx utilisait un client sans consommateur métier. Pas de canal Supabase Realtime ou de connexion SQL directe dans le runtime. Avatars DiceBear | Clients retirés, aucune clé requise dans le navigateur |

Toutes les tables métier ont la RLS sans policy. Aucune fonction du périmètre ne reste SECURITY DEFINER. Les références aux tables et fonctions Yams sont qualifiées et le chemin est pg_catalog, pg_temp. Le script refuse les objets inconnus, séquences comprises, les propriétaires inattendus, une signature absente du socle et les droits clients hérités résiduels. Le contrôle ne compare pas automatiquement les corps SQL ni les contraintes. Toute divergence demande une revue avant application.

Le retrait du droit EXECUTE implicite de PUBLIC sur les futures fonctions créées par postgres concerne **tous les schémas de ce créateur**. Un REVOKE limité au schéma ne peut annuler le défaut global PostgreSQL. Vérifier les futures installations d’extensions et attribuer explicitement leurs droits. Aucun objet interne existant ni défaut de supabase_admin n’est modifié. Interdire ce dernier comme créateur applicatif. Voir [ALTER DEFAULT PRIVILEGES](https://www.postgresql.org/docs/17/sql-alterdefaultprivileges.html) et [protection de la Data API](https://supabase.com/docs/guides/api/securing-your-api).

## Reproduction isolée

Utiliser Node 24.22.0, npm 11 et Docker local. Exécuter depuis la racine.

```sh
npm ci
npm run check
node scripts/test-server-only.mjs
npm run build
node scripts/check-client-boundary.mjs
npm run build:server
```

Le script crée deux PostgreSQL 17 jetables, le socle et main avec back-office. Il émule auth et storage, utilise les deux fichiers de chaque préfixe 017, 018 et 022 dans l’ordre lexical, extrait les objets de score de 022 pour le socle, applique 032 deux fois, puis teste un héritage indésirable. PostgREST 12 utilise des JWT synthétiques sur loopback. Aucun secret distant requis. Ne jamais lancer les fixtures SQL sur une base partagée.

Le rejeu historique brut échoue. Pour la base vide uniquement, le script recrée la vue avant 005 et 010, retire la FK games.owner vers auth.users au découplage 014 et ajoute achievements.is_active avant 021. Ce ne sont pas des correctifs de production. En particulier 009 réinitialise des statistiques. Ne jamais rejouer cette chaîne sur des données existantes.

## Précontrôles historiques de mise en service

La séquence de production est définie exclusivement dans [Publication v1 et mission 3B](MISSION-3B.md).

1. Confirmer le projet réellement référencé par le service, le commit déployé, les schémas Data API et les autres consommateurs. Exécuter supabase/audit_server_only.sql en lecture seule. Comparer les signatures, propriétaires, grants, dépendances, colonnes, triggers, policies et corps aux migrations Git. Examiner séparément les schémas supplémentaires, publications et buckets. Stop si l’état ne correspond pas au périmètre audité.
2. Traiter les incidents de clés avant ouverture du service. Vérifier SUPABASE_URL ou NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY côté serveur uniquement, AUTH_JWT_SECRET, AUTH_COOKIE_SECURE, BASE_URL, NEXT_PUBLIC_BASE_URL, BREVO_API_KEY, BREVO_FROM_EMAIL et, pour l’administration, BACKOFFICE_JWT_SECRET, BACKOFFICE_TOTP_ENCRYPTION_KEY et BACKOFFICE_COOKIE_SECURE. Utiliser des secrets distincts par usage et environnement. La clé anon historique est inutile pour le runtime. Vérifier l’origine HTTPS fixe et la livraison des e-mails de récupération.
3. Vérifier le plan, la rétention et le dernier point restaurable. Si nécessaire réaliser une sauvegarde chiffrée hors dépôt des données, schémas, rôles et ACL. Sauvegarder les objets Storage séparément. Prouver la restauration isolée, comparer les comptages et tester les rôles. Sans restauration validée, arrêter.
4. Qualifier la version exacte sur une copie isolée sans données réelles. Comparer l’Advisor avant et après. Faire valider les écarts de schéma, en particulier les chemins de fin de partie et le back-office. Ne pas installer les migrations manquantes en bloc.
5. Pour le gel, le drainage, l’ordre des migrations et le remplacement Render, suivre la procédure 3B.
6. Refaire le relevé de métadonnées, vérifier zéro ACL client, BYPASSRLS serveur, vues, RPC et Advisor. Les tests de refus et scénarios synthétiques restent sur environnement isolé. En production, surveiller uniquement le trafic légitime, erreurs 401/403/5xx, échecs de snapshot ou de finalisation et délivrabilité. Toute écriture de contrôle exige un accord séparé.
7. Arrêter en cas de fuite, refus serveur, verrou prolongé, incohérence de scores ou impossibilité de reprise. Avant COMMIT fermer la session en échec. Après COMMIT garder le confinement, suspendre les écritures concernées avec accord, corriger par migration ciblée pour service_role ou revenir à un serveur compatible. Restaurer à part si nécessaire, réconcilier les écritures et réappliquer les protections avant bascule. Ne pas restaurer les anciens grants clients.

## Intégration future

origin/v2 797c3b3 contient 026–029. La branche de travail casual ajoute 030 et le chantier local de classement réserve 031. Le numéro 032 évite ces collisions. Ne pas modifier les versions appliquées. Sur une branche d’intégration V2 distincte, adapter le manifeste avant rejeu sur base neuve. Pour une base déjà corrigée, ajouter une nouvelle migration après les changements V2 puis tester les deux ordres de mise à niveau.

Inclure guest_sessions, user_ratings, rating_history, les tables de référence des statistiques et les nouvelles vues. Vérifier les identités exclusives joueur/invité dans game_players, game_results et game_score_actions, les triggers et chaque surcharge de finalize_game, record_score_action_and_snapshot, record_canonical_game_result, ensure_user_game_player et join_casual_game. Réexaminer les droits après chaque CREATE OR REPLACE. Tester ACL, RLS, defaults, nouveaux rôles, identité serveur et refus HTTP avant intégration.

## Résultats locaux et limites au 13 décembre

- PASS pour npm ci, npm run check (18 tests), npm run build, npm run build:server et le contrôle du bundle. Les alertes npm sur la chaîne de dépendances nécessitent une qualification séparée.
- PASS pour node scripts/test-server-only.mjs sur les deux schémas synthétiques. Le relevé de métadonnées s’exécute avant et après. Les tests exercent les ACL, y compris les deux surcharges isolées, l’héritage, les défauts, les vues, le refus de TRUNCATE et les droits serveur. Aucun accès client métier résiduel constaté sur les objets testés.
- PASS sur la reconstruction main pour inscription, confirmation, connexion, profil, reset, refus de réutilisation, déconnexion, limitation, ticket d’un tiers, appareil, session, rôle, correction de statistiques et audit des succès. Les clients Socket.IO sur loopback exercent les trois variantes, salon, autorisation hôte, état prêt, démarrage, lancer, verrouillage, score, reconnexion, abandon et historique. La répétition de finalize_game est testée en SQL.
- SKIPPED pour envoi réel des e-mails, parcours MFA complet, Storage distant, expiration du délai de reconnexion et partie complète de treize tours dans le navigateur.
- BLOCKED pour la comparaison Advisor après correction sur le projet test. Le test PostgREST local ne couvre pas la passerelle hébergée. La validation opérationnelle, la restauration et la revue des écarts restent obligatoires avant toute mise en service. Les éléments d’incident et les relevés d’environnement sont conservés hors dépôt public.
## Reprise du 14 décembre 2026

### Ordre des interventions

1. **Confinement immédiat et indépendant.** Après approbation et sauvegarde, vérifier avec audit_server_only.sql que la cible est le schéma v1 et que le runtime déployé utilise seulement le serveur pour les opérations métier. Exécuter supabase/confine_public_access.sql dans une session postgres dédiée. La transaction conserve les accès effectifs du serveur, active la RLS et retire les ACL et EXECUTE clients. Elle abandonne sur rôle, objet ou privilège hérité inattendu. Les corps de fonctions, les policies, les vues et les droits par défaut restent à traiter via 032. Vérifier les droits effectifs et les erreurs applicatives après chaque étape. Un résultat Advisor intermédiaire peut donc encore signaler vues et fonctions.
2. **Comptes hérités.** Après confinement et qualification du canal e-mail, utiliser supabase/retire_legacy_passwords.sql après approbation explicite. La transaction cible l’empreinte de 013, remplace le hash par un marqueur que bcrypt refuse, consomme les anciens liens de réinitialisation de ces comptes et ne retourne que des comptages. Relancer le parcours normal de réinitialisation, depuis une origine HTTPS configurée et vers les adresses vérifiées. Garder les comptes et leurs relations. Drainer les requêtes de reset pendant l’opération. Les cookies Yams sont des JWT stateless valables quatre heures. Le changement de hash ne les invalide pas et le délai ne coupe pas un socket déjà authentifié. En cas de risque de session active, planifier avec le propriétaire la fermeture des connexions existantes et, si nécessaire, la rotation de AUTH_JWT_SECRET qui déconnecterait tous les joueurs. La rotation Supabase est indépendante.
3. **Réconciliation v1.** Exécuter 032, puis 033_game_result_compatibility.sql. 033 ajoute reason et yams_faces avec les défauts de main et rétablit record_canonical_game_result en SECURITY INVOKER pour le serveur. Les mises à jour de la fin de partie et le chemin de déconnexion prolongée du serveur utilisent ces champs et cette RPC. Les anciennes lignes conservent leurs scores, XP et statistiques. Le défaut completed ne constitue pas une reconstitution des motifs historiques. L’ordre complet de mise en service et les conditions de reprise relèvent de la procédure 3B.
4. **Back-office du projet v1.** Les portions back-office de 022 et 025 n’apparaissent pas dans les catalogues de production. Les objets de score de 022 existent. L’historique Supabase est absent et la présence des effets n’établit pas quelle migration historique a été appliquée. game_player_results et le shim de 018 sont aussi absents. Préserver cet état tant qu’un back-office v1 n’a pas été explicitement qualifié. Les écarts statistiques historiques font l’objet d’une investigation distincte.
5. **Sauvegarde.** L’organisation Supabase est en offre Free. Préparer un export logique chiffré hors dépôt via Supabase CLI et une connexion autorisée. Exporter séparément les rôles nécessaires, le schéma et les données, puis tester la restauration sur une cible isolée. Vérifier la rétention, les ACL, les volumes et l’identité des rôles après restauration. Les objets binaires Storage nécessitent un export séparé. Reconfigurer manuellement réglages du projet, secrets, clés, mots de passe des rôles et paramètres des fournisseurs. Le test automatisé pg_dump/pg_restore vérifie la procédure PostgreSQL avec des données fictives et des rôles déjà présents. Il ne valide pas un export réel du projet. [Sauvegardes Supabase](https://supabase.com/docs/guides/platform/backups)

### Dépendances

Le lockfile passe Next.js et son intégration ESLint de 15.5.9 à 15.5.29 et force cross-spawn 7.1.2 sur la même majeure. Production Render est Linux. L’avis Next Windows et les avis cross-spawn Windows concernent surtout les exécutions Windows. cross-spawn vient de mjml → mjml-cli → glob → foreground-child. Le runtime utilise la bibliothèque MJML. Les avis Next relatifs à la route d’optimisation d’images concernent la surface du serveur HTTP. L’exposition aux formats exacts dépend des limites de configuration, dont remotePatterns. Aucun test d’exploitation. Audit npm de production après mise à jour, 0 critique, 45 élevées et 11 modérées. [Next Windows](https://github.com/advisories/GHSA-p293-qw3h-jr36), [Next AVIF](https://github.com/advisories/GHSA-2xp9-vwfh-vxw4), [Next SVG](https://github.com/advisories/GHSA-2464-fhr4-w9xw), [cross-spawn](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), [correctif complémentaire cross-spawn](https://github.com/advisories/GHSA-w3gc-668g-rf8f)

### Test et intégration V2

Le projet partagé de test est actif et contient un schéma V2 avec des joueurs et des parties. Utiliser une cible v1 isolée dédiée pour la qualification hébergée. Les scripts v1 refusent les objets V2. Le numéro 033 suit 032 et reste libre dans les branches examinées lors de la mission. Quand V2 est intégré, adapter le manifeste de 032 et réexaminer 033, dont la signature de compatibilité interagit avec les RPC participant de V2. Rejouer les tests des deux ordres d’intégration.

### Checklist

- [x] Confinement P0 indépendant, retrait du mot de passe provisoire, réconciliation des résultats et correctifs npm développés.
- [x] PostgreSQL 17 et PostgREST synthétiques, restauration logique et tests de l’application.
- [x] Opérations de clés Supabase en production et bon fonctionnement attestés par le propriétaire. JWKS public ES256 observé.
- [ ] Confinement PostgreSQL et intervention sur les comptes encore soumis à validation explicite.
- [ ] Qualification sur un projet hébergé représentatif, Advisor après correction, Storage et e-mail réel sur destinataire autorisé.
- [ ] Sauvegarde de production et preuve de restauration des données et réglages du projet.
- [ ] Décision sur les sessions actives, les alertes npm résiduelles et le traitement de l’historique Git.

## Qualification v1 de la récupération

La mission 4 a qualifié 032 à 034 et la récupération du commit historique. La mission 5 ajoute 035 pour la prévalidation et prévoit les contrôles différentiels avant publication. Les instructions de récupération Brevo et les critères de passage se trouvent dans [le résultat de la mission 3A](MISSION-3A-RESULTAT.md). La fenêtre de rotation JWT et de neutralisation est détaillée dans [la procédure de la mission 3B](MISSION-3B.md).
