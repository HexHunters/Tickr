# Lancement de Tickr en Tunisie : AWS et OVHcloud

**Commencer ici : [guide pas à pas, du domaine tickr.tn à la première livraison](03-cicd-pipeline.md).**

**Proposition v3, 20 décembre 2026 — à valider avant commande.** Périmètre initial :
billetterie gratuite, sans paiements réels. Ce plan remplace le [scénario à trois VPS](archive-architecture-v2.md).
Il ne décrit pas une production existante. Le dépôt ne fournit encore ni configuration
SST, ni provisionnement K3s, ni manifests de production. Aucun test de charge ou de reprise
n'est réputé réussi.

## Décision et compromis

Garder Next.js sur AWS et rapprocher NestJS, Redis et PostgreSQL chez OVHcloud.
La base managée retire à l'équipe la maintenance du serveur PostgreSQL, mais
pas la responsabilité de tester les restaurations. Le coût fixe comprend **deux VPS
de production et un service PostgreSQL**, pas un troisième VPS permanent.

**Choisir K3s si l'équipe peut reconstruire le cluster et accepte une interruption.**
Deux machines permettent de séparer les charges et de préparer la réplication ;
elles ne garantissent pas la continuité des ventes ou du contrôle à l'entrée.
Si la priorité est uniquement de réduire l'exploitation en solo, comparer avant achat
avec Docker Compose sur un hôte applicatif et une machine de secours, à base managée identique.
Si le check-in doit survivre sans interruption à la perte d'un VPS, ne pas lancer
avec la topologie minimale ci-dessous.

```mermaid
flowchart LR
  U[Visiteur en Tunisie] --> CF[CloudFront - tickr.tn]
  CF -->|Assets| S3[S3 privé]
  CF -->|Pages, session et proxy| N[Next.js - Lambda OpenNext]
  CF -->|GET /api/health| O[Origine HTTPS OVHcloud]
  N -->|HTTPS serveur à serveur| O
  subgraph K[K3s - deux VPS]
    O --> I[Ingress]
    I --> A[NestJS]
    A --> R[Redis - Service interne et volume]
  end
  A -->|TLS| D[PostgreSQL managé OVHcloud]
```

## Routage CloudFront et Next.js

Une distribution par environnement. Utiliser [SST v3 Router](https://sst.dev/docs/component/aws/router/)
avec [Nextjs](https://sst.dev/docs/component/aws/nextjs/) et une origine HTTPS externe.
Il s'agit d'un **proxy**, pas d'un `301/302` : le navigateur conserve `tickr.tn`.
Épingler les versions compatibles de Next.js, OpenNext et SST. Vérifier le résultat
déployé, notamment la correspondance exacte des chemins et les politiques de cache ;
ne pas supposer qu'une règle de préfixe du Router équivaut à un comportement CloudFront exact.

| Chemin public | Destination | Contrat |
| --- | --- | --- |
| `/_next/static/*` | S3 via CloudFront | Cache long pour les fichiers versionnés, bucket non public |
| `/api/auth/*` | [Route de session Next.js](../../frontend/src/app/api/auth/%5Baction%5D/route.ts) | Conserver les cookies et `Set-Cookie`, y compris connexion et déconnexion |
| `/api/backend/*` | [Proxy Next.js](../../frontend/src/app/api/backend/%5B...path%5D/route.ts) | Next.js traduit la session en Bearer et appelle `/api/<chemin>` avec la query string |
| `/api/health` uniquement | `https://origin-prod.tickr.tn/api/health` | Comportement personnalisé exact, GET/HEAD, sans cache ni cookies ; conserver `/api` |
| Pages, RSC, images et autres routes Next.js | OpenNext | Respecter les politiques du framework ; aucun cache partagé pour les données privées |

**Pas de règle globale `/api/*` vers OVHcloud.** Elle court-circuiterait les deux
handlers utilisés par le navigateur. Pour exposer ultérieurement des lectures publiques
directes, établir une liste explicite de chemins et méthodes, sans court-circuiter la session.
Pour les appels dynamiques, désactiver le cache CDN (TTL minimum, défaut et maximum à zéro,
pas de mise en cache des erreurs), transmettre corps, paramètres, cookies et en-têtes requis,
autoriser les méthodes utilisées et tester les mutations. Ne pas appliquer cette politique aux assets.

Avant livraison :

- Régler `API_INTERNAL_URL=https://origin-prod.tickr.tn` pour le rendu serveur et les handlers.
  [backendUrl](../../frontend/src/lib/api/server.ts) ajoute `/api`. Ne pas utiliser le domaine
  public comme amont de son propre proxy. Limiter la [réécriture de secours](../../frontend/next.config.ts)
  au développement ou la remplacer par une liste explicite ; refuser les routes API inconnues en production.
- CloudFront doit remplacer tout `X-Tickr-Origin-Verify` entrant par une valeur par environnement
  sur la route OVH. Ajouter aussi l'injection serveur à **tous** les appels Next.js vers cette origine
  (SSR, auth, renouvellement, proxy). Ce n'est pas implémenté par la construction de l'URL.
  Vérifier le secret à l'ingress avant NestJS, ne jamais le journaliser ni le passer via `NEXT_PUBLIC_*`.
  Ce contrôle ne remplace pas les droits utilisateur.
- Certificat ACM CloudFront en `us-east-1`, certificat valide pour le nom d'origine côté OVH,
  HTTPS uniquement. Conserver le SNI de l'origine et les URLs publiques pour les cookies et redirections.
  Restreindre les accès directs aux fonctions et à S3. Tester les POST et Server Actions après protection.

## Deux VPS : disponibilité et évolution

| Ressource | Démarrage proposé | Conséquence d'une panne |
| --- | --- | --- |
| VPS A | Serveur K3s avec SQLite, schedulable, ingress et point DNS d'origine initial | Plus d'entrée ni de pilotage ; bascule DNS manuelle seulement si le chemin de secours fonctionne |
| VPS B | Agent K3s, ingress et Redis avec volume local persistant | Redis indisponible jusqu'à récupération du disque ou restauration |
| NestJS | Un Deployment, un replica, stratégie `Recreate` au départ | Interruption pendant le remplacement ; pas de promesse de zéro coupure |
| PostgreSQL | Service managé hors cluster dans une région proche des deux VPS | Disponibilité, bascule et rétention selon le contrat acheté |

Configurer l'ingress et le certificat sur les deux nœuds. Tester chacun avec le nom
d'origine avant de changer le DNS. Si A tombe, les pods existants sur B peuvent continuer
mais le cluster ne peut plus les replanifier. Si l'API n'y tourne pas, restaurer le serveur
avant de basculer. Sauvegarder hors cluster la base SQLite selon la
[procédure K3s](https://docs.k3s.io/datastore/backup-restore), le token serveur et la configuration,
chiffrés. Un enregistrement DNS multiple n'est pas un répartiteur avec contrôle de santé.

Pour augmenter la disponibilité, traiter **ensemble** les dépendances suivantes :

1. Ajouter un troisième serveur pour [etcd embarqué](https://docs.k3s.io/datastore/ha-embedded)
   (deux votes sur trois ; deux sur deux ne tolèrent aucune perte), ou utiliser
   [deux serveurs et un datastore externe hautement disponible](https://docs.k3s.io/datastore/ha).
   Dans ce dernier cas, valider compatibilité et droits K3s, isoler identifiants et base de contrôle,
   et chiffrer une panne commune si le service PostgreSQL applicatif est partagé.
2. Séparer les tâches planifiées ou prouver leur exclusion mutuelle et leur idempotence avant
   deux replicas NestJS, y compris pendant un déploiement. Vérifier notamment
   [expirations](../../backend/src/modules/tickets/infrastructure/services/ticket-expiration.service.ts)
   et [notifications](../../backend/src/modules/notifications/infrastructure/services/notification-scheduler.service.ts).
   Répartir les replicas sur les deux nœuds et tester la capacité sur un seul.
3. Ajouter un répartiteur compatible avec les VPS, sondant les deux ingress, et une solution
   Redis avec bascule testée. Valider aussi la redondance de l'offre PostgreSQL.
   Les groupes d'origines CloudFront ne basculent pas les POST de réservation
   ([limites AWS](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/high_availability_origin_failover.html)).

## Réseau, base et Redis

- Ne pas présumer que le VPS et la base Public Cloud partagent un vRack.
  Vérifier les offres exactes avant achat. Entre nœuds, utiliser un réseau privé compatible
  ou un tunnel WireGuard avec interfaces K3s configurées sur le tunnel. Filtrer les ports
  inter-nœuds ; ni API Kubernetes, ni overlay, ni Redis, ni métriques en accès public.
  Administration via accès restreint, clés SSH, correctifs et secrets K3s chiffrés au repos.
- Pour [PostgreSQL OVHcloud](https://www.ovhcloud.com/en/public-cloud/postgresql/),
  préférer la connectivité privée. Sinon, n'accepter qu'un endpoint TLS filtré sur les IP
  sortantes fixes vérifiées des deux VPS. Utiliser le port fourni, la CA fournisseur et la
  validation du nom. Vérifier extensions, version, limites de connexions et droits de migration.
  Réserver de la capacité pour l'administration et les Jobs en plus des pools de tous les pods.
- Harmoniser [runtime](../../backend/src/shared/infrastructure/database/database.module.ts)
  et [CLI](../../backend/src/shared/infrastructure/database/data-source.ts) avant livraison :
  `NODE_ENV=production` même en staging, mêmes `DB_*`, pas de `DATABASE_URL` concurrente,
  synchronisation désactivée, TLS vérifié dans les deux chemins. Tester le refus d'une CA invalide.
  Séparer rôle applicatif et rôle de migration.
- Redis : StatefulSet mono-instance, `ClusterIP`, NetworkPolicy limitée aux clients autorisés,
  authentification, PVC attaché à B, AOF `everysec`, `noeviction` et `maxmemory` inférieur
  à la limite du pod avec marge mesurée pendant la réécriture AOF. Sauvegarder hors nœud
  et tester la restauration. Un PVC local ne suit pas le pod sur A.
  Distinguer caches reconstruisibles, compteurs et protections anti-abus ; en cas de perte,
  suspendre les opérations dépendantes jusqu'à reconstitution ou protection équivalente.
  Vérifier le comportement du [service antifraude](../../backend/src/modules/payments/infrastructure/services/fraud-detection.service.ts)
  en panne et saturation. PostgreSQL reste la référence pour les billets.

## Budget et choix de région avant commande

Comparer des devis datés dans une même devise, taxes et conversion en TND incluses :

| Poste | À comptabiliser par mois, hors crédits temporaires |
| --- | --- |
| OVHcloud | Deux VPS (CPU, RAM, SSD, IPv4, trafic, sauvegardes), PostgreSQL au tarif du plan et nombre de nœuds choisis, stockage, restauration, éventuel répartiteur |
| AWS | CloudFront, requêtes et durée Lambda, S3, logs, DNS, SES, fonctions edge et éventuels SQS/DynamoDB de revalidation OpenNext |
| Exploitation | Transferts entre fournisseurs, sauvegardes indépendantes, monitoring, registre, staging temporaire, domaine annualisé |

Additionner ces trois lignes pour un mois normal et un mois avec ouverture d'une billetterie.
Compter les appels Lambda du proxy même si les assets sont servis en cache. Configurer alertes
AWS à 50/80/100 % du budget approuvé et suivre la consommation OVH séparément.
Ne pas reprendre les estimations du plan précédent.

Comparer des régions réellement disponibles pour **les deux produits OVH** et une région
Lambda proche (Paris comme candidat). Depuis des réseaux fixes et mobiles tunisiens,
mesurer p50/p95 à froid et à chaud pour page, session, réservation et check-in.
Isoler le temps Lambda → OVH et API → PostgreSQL : le CDN n'efface pas ces allers-retours.
Avant données réelles, faire valider les obligations tunisiennes de protection et de transfert
international des données, y compris journaux, emails et sauvegardes.

## Livraison et retour arrière

1. Conserver Compose en local. Préparer un staging isolé temporaire avec données synthétiques,
   origine, secrets, base, Redis et ressources AWS distincts. Restreindre l'accès en amont du cache.
   Reproduire les deux nœuds pour les essais de panne ; supprimer les ressources temporaires après recette.
2. Remplacer le [CD ECS historique](archive-cicd-ecs.md) : CI obligatoire, image OCI backend
   construite une fois, publiée sur GHCR privé et promue par digest. Enregistrer commit,
   manifests, migrations et versions SST/OpenNext. Utiliser GitHub OIDC pour AWS, permissions
   limitées par environnement pour K3s, approbation production et une seule livraison à la fois.
3. Provisionner les hôtes et K3s de manière reproductible. Préparer Redis, accès DB,
   certificats, secrets, S3 privé et SES (domaine, DKIM/SPF/DMARC, quotas et sortie sandbox).
   MFA sur les comptes fournisseurs et accès de récupération vérifié.
4. Vérifier le point de restauration. Exécuter les migrations compatibles avec la version
   précédente dans un seul Job Kubernetes, jamais au démarrage de chaque pod. Bloquer la
   suite sur échec. Déployer NestJS, attendre la disponibilité, puis déployer SST depuis
   le commit approuvé. Tester les routes sur le domaine public avant ouverture progressive.
5. Si régression, suspendre les écritures affectées, redéployer le frontend précédent et
   le digest backend compatible. Ne pas annuler automatiquement les migrations. Si le schéma
   est incompatible, garder la maintenance et corriger en avant ou déclencher une reprise contrôlée.

## Recette et surveillance

**Pas d'ouverture publique sans preuves** sur environnement isolé représentatif. Conserver
rapports, horodatages et résultats de contrôle sans données personnelles.

| Test | Critère proposé |
| --- | --- |
| Routage | Origine sans secret refusée ; connexion, renouvellement, déconnexion, requête avec paramètres et POST réussis ; aucune donnée privée partagée entre deux sessions |
| Santé | [GET /api/health](../../backend/src/app.controller.ts) indique la vie du processus uniquement. Ajouter `/api/health/ready` interne : DB et Redis disponibles en 2 s maximum, sinon 503 ; ne pas redémarrer les pods pour une panne DB |
| Gratuité | Inscription, email, réservation, expiration, PDF/QR et check-in de bout en bout. `FREE_TICKETS_ENABLED=true` ne bloque pas les paiements : vérifier leur refus serveur, sans clés live |
| Stock | 50 demandes concurrentes pour 5 places : au plus 5 allouées, aucun doublon après réessai |
| Charge initiale | 5 min de chauffe puis 15 min à 16 lectures et 4 réservations/s avec stock suffisant ; p95 lectures < 500 ms, réservations < 1 500 ms, 5xx < 1 % |
| Pannes | Couper séparément A, B puis Redis, saturer Redis, vérifier alertes, reprise et absence de double émission ; chronométrer le rétablissement et répéter le rollback |
| Données | Exiger une restauration à un instant donné compatible avec **RPO ≤ 15 min, RTO ≤ 4 h**. Restaurer vers une base isolée, vérifier billets témoins, séquences et réconciliation. Si l'offre ne le permet pas, changer de plan ou revoir explicitement les objectifs avant achat |

Confirmer rétention et granularité des sauvegardes OVH. Garder un export logique chiffré
indépendant et en tester la restauration avant lancement puis trimestriellement ; un export
quotidien seul ne satisfait pas le RPO. En incident, arrêter aussi les crons, contrôler
les données restaurées et ne rouvrir qu'un seul environnement en écriture.

Sonder depuis l'extérieur chaque minute, alerter après trois échecs. Suivre 5xx et p95
CloudFront/Lambda/API, throttling, état des nœuds, redémarrages, connexions DB, fraîcheur
des sauvegardes et certificats. Alerter à 80 % disque ou mémoire Redis, immédiatement sur
échec d'écriture Redis. Tester un canal d'alerte indépendant de SES et désigner un responsable
de reprise joignable pendant chaque événement.
