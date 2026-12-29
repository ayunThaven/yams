# Mission 3A · Récupération des comptes et préparation opérationnelle

## Verdict

**PARTIAL.** Le correctif et les tests isolés passent. La délivrabilité Brevo et la séquence réelle de bascule Render restent à qualifier dans une fenêtre distinctement autorisée.

### Correctifs

- La demande de réinitialisation retourne 429 quand le limiteur refuse et 503 s’il est indisponible. Dans les deux cas, aucun jeton ni e-mail n’est créé. La réponse publique est identique pour une adresse connue ou inconnue et en cas d’échec après traitement de la demande. Le temps de réponse peut encore varier selon que le traitement appelle Brevo.
- La migration 034 crée la fonction consume_password_reset(uuid,text), avec SECURITY INVOKER, un chemin SQL fixe et EXECUTE réservé au rôle applicatif service_role. Elle verrouille le jeton avant de vérifier l’expiration, réserve le jeton et change le hash dans la même transaction. Une erreur annule la consommation. Un jeton sans expiration est refusé. Aucun compte, lien ou historique n’est supprimé.
- Le serveur transmet seulement le hash bcrypt à PostgreSQL. Les erreurs applicatives de récupération ne journalisent ni jeton ni mot de passe. Les nouveaux liens utilisent un fragment, envoyé à la page dans le navigateur sans figurer dans l’URL reçue par le serveur. Les anciens liens avec paramètre restent compatibles pendant leur durée de validité.
- Le processus Node peut être démarré avec YAMS_MAINTENANCE_MODE=true. Il répond 503 à HTTP sans démarrer Next.js, Socket.IO et les tâches de jeu. Le port reste ouvert pour la sonde TCP. Le réglage est désactivé par défaut.

## Vérifications isolées

Couvert dans les fixtures PostgreSQL 17 et PostgREST et dans les tests de l’application.

- Demande autorisée, e-mail simulé, origine HTTPS issue de la configuration, réponse identique pour une adresse inconnue, refus 429 et refus 503 sans émission.
- Jeton valide, expiré, sans date d’expiration, inexistant et déjà consommé. Deux consommations concurrentes d’un même jeton donnent un seul succès. Seul le mot de passe de la requête gagnante fonctionne. Le profil, l’identifiant du compte et son succès préexistant sont conservés.
- Échec du changement de hash provoqué par un trigger de fixture. Le hash antérieur subsiste et le jeton reste utilisable. Les rôles anon et authenticated sont refusés dans PostgREST. PostgreSQL vérifie aussi un rôle sans grant direct représentant les droits de PUBLIC.
- Refus HTTP, long polling et WebSocket avec un vrai processus applicatif local en maintenance. Une clé JWT fictive neuve refuse la signature de l’ancienne et accepte ses propres jetons. Aucun changement de secret hébergé.
- Exécution locale de npm run check (20 tests) et node scripts/test-server-only.mjs sur les deux schémas synthétiques.

## Qualification Brevo à préparer

Avant un envoi, vérifier en lecture seule le statut authentifié du domaine et de l’expéditeur dans Brevo, et la présence des variables BREVO_API_KEY, BREVO_FROM_EMAIL et NEXT_PUBLIC_BASE_URL dans l’hébergement. Les valeurs sont masquées. Elles ne suffisent pas à confirmer l’identité de l’expéditeur ou l’authentification DNS.

Sur une cible v1 isolée exécutant le code corrigé, demander l’accord séparé pour le destinataire de test et l’écriture associée. Vérifier la réception et l’événement Delivered dans Brevo. Contrôler l’expéditeur, le statut d’authentification visible côté réception et l’arrivée à l’origine HTTPS configurée avec le fragment conservé, y compris si un intermédiaire réécrit le lien. Vérifier qu’aucun suivi de clic ou aperçu n’expose le lien au-delà du canal autorisé. Si la réécriture ou les journaux exposent le jeton, arrêter et qualifier une configuration de livraison sans suivi pour ce parcours avant mise en service. Ne consigner que le statut de livraison, l’heure et le domaine public. Expirer un jeton de fixture par une écriture autorisée en test, vérifier son refus, puis vérifier consommation unique et connexion avec le mot de passe d’un autre jeton délivré. Un HTTP 200 ne vaut pas preuve de livraison. [Authentification des domaines Brevo](https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC) · [Journaux transactionnels Brevo](https://help.brevo.com/hc/en-us/articles/360021533839-Manage-your-transactional-logs-and-email-previews)

## Prérequis mission 4

1. Utiliser une cible v1 isolée. Confirmer le schéma par inventaire en lecture seule, dont la clé primaire UUID de password_reset_tokens, la FK vers auth_local_users, used, expires_at et les droits SELECT et UPDATE de service_role sur les deux tables. Le v1 de production inventorié possède ces objets. Les deux schémas synthétiques, socle et main, ont passé la séquence en local.
2. Appliquer dans cet ordre sur la cible autorisée **032 → 033 → 034**, puis vérifier le catalogue, les droits effectifs et le cache PostgREST avant de déployer le code qui appelle la nouvelle RPC. Ne pas rejouer 032 après 034 sans mettre à jour et requalifier son inventaire des routines. V2 et les migrations déjà réservées jusqu’à 031 restent distincts.
3. Vérifier les flux existants y compris le rôle serveur, les ACL clients, les modes de maintenance et normal, puis le parcours Brevo avec adresse approuvée. Observer les logs de finalisation. Les deux réponses HTTP 400 historiques sur game_results restent suivies par 033 et doivent être comparées au relevé de référence. Aucun changement de règles de jeu.
4. Si l’application v1 doit être remise à une version précédente après 034, conserver le confinement et la fonction. Si cette version rétablit l’ancien reset non atomique, maintenir le parcours concerné hors trafic jusqu’à une version sûre. Aucune migration distante n’est autorisée par la mission 3A.

[Procédure de la mission 3B](MISSION-3B.md)
