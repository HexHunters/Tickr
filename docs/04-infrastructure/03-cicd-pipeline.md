# Mettre tickr.tn en ligne : du domaine acheté à la première livraison

**Point de départ :** le domaine `tickr.tn` est acheté. Aucun autre service n'est
supposé prêt. Objectif du premier jalon : réussir une réservation gratuite sur
`staging.tickr.tn`, sans toucher au site public ni aux emails existants.
Voir aussi [architecture, budget et critères de recette](01-aws-architecture.md).

| Ordre | Action | Quand passer à la suite |
| --- | --- | --- |
| 1 | Aujourd'hui : vérifier le domaine et les accès | Zone sauvegardée, possibilité d'ajouter un sous-domaine confirmée |
| 2 | Reproduire Tickr localement | API, frontend et parcours de test fonctionnels |
| 3 | Préparer AWS et GitHub | Accès temporaires, alertes et certificat de staging prêts |
| 4 | Préparer le code de livraison | Image, migrations, routage et manifests testés hors production |
| 5 | Commander et tester OVHcloud | Réseau, PostgreSQL, Redis et API de staging validés |
| 6 | Déployer SST sur staging | Authentification, réservation et check-in réussis |
| 7 | Automatiser et répéter la reprise | Même version relivrable, retour arrière chronométré |
| 8 | Ouvrir `tickr.tn` | Recette signée, surveillance et assistance actives |

Les étapes 1 et 2 ne nécessitent aucun achat. Les étapes 3 à 8 peuvent générer
des frais. Les éléments **à implémenter** sont des travaux à réaliser, pas des
commandes déjà disponibles. Ne pas lancer les anciens workflows ECS.

## 1. Aujourd'hui : sécuriser le domaine sans déplacer le DNS

1. Se connecter au bureau d'enregistrement tunisien. Activer la double authentification
   si disponible, vérifier l'adresse de récupération indépendante de `tickr.tn`, la date
   d'expiration, le renouvellement et le moyen de paiement. Conserver les codes de secours
   dans un gestionnaire de mots de passe.
2. Ouvrir **Domaines → tickr.tn → Serveurs de noms / Zone DNS** (libellés variables).
   Relever le fournisseur qui héberge réellement la zone. Exporter celle-ci ou conserver
   une copie de tous les noms, types, valeurs et TTL, notamment MX, TXT, DKIM, DMARC,
   CAA, A et AAAA. Noter si DNSSEC est activé. Ne rien supprimer.
3. Depuis Terminal sur macOS, relever les informations publiques suivantes :

   ```bash
   dig +short NS tickr.tn
   dig +short SOA tickr.tn
   dig +short MX tickr.tn
   dig +short CAA tickr.tn
   dig +short DS tickr.tn
   ```

   Les NS indiquent où gérer les enregistrements. L'absence de MX ou CAA peut être
   normale ; ces commandes ne remplacent pas l'export de zone. Sans NS/SOA valide,
   faire confirmer l'activation et la délégation par le registrar avant de continuer.
4. Confirmer qu'on peut ajouter des **CNAME** et **TXT** et, pour le domaine racine,
   un **ALIAS/ANAME** ou équivalent compatible CloudFront. En cas de doute, envoyer
   au support : « Je garde tickr.tn chez vous. Puis-je ajouter les CNAME de validation
   ACM et de staging, pointer la racine vers un nom CloudFront sans IP fixe et,
   si nécessaire, changer les serveurs de noms sans transférer le domaine ? »
5. Pour vérifier l'accès en écriture, créer uniquement un TXT temporaire sur un nom
   inutilisé `_tickr-check` avec la valeur publique `dns-check-ok`, TTL 300 si possible.
   Vérifier `dig +short TXT _tickr-check.tickr.tn`, puis retirer **ce TXT uniquement**.
   Si le fournisseur ajoute déjà `.tickr.tn`, saisir seulement `_tickr-check`.

**Décision DNS :** garder la zone actuelle pour staging si elle accepte les CNAME.
Pas besoin de transférer le domaine à AWS. Si la racine n'accepte pas d'alias,
préparer une zone publique Route 53 avant la production : recopier tous les enregistrements
utiles sauf les anciens NS/SOA de la zone, comparer les réponses des nouveaux serveurs,
traiter DNSSEC/DS avec le registrar, puis changer la délégation dans une fenêtre dédiée.
Conserver l'ancienne zone pendant la propagation. Suivre la
[procédure AWS de migration DNS](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/migrate-dns-domain-in-use.html).
Ne pas cumuler changement de NS et première mise en ligne le même jour.

### Plan des noms à réserver, pas à créer tous aujourd'hui

| Nom | Type et destination | Moment |
| --- | --- | --- |
| Noms fournis par ACM | CNAME vers les valeurs exactes ACM | À la demande du certificat ; conserver pour le renouvellement |
| `origin-staging.tickr.tn` | A vers l'IPv4 fixe de l'ingress de test | Après configuration du filtrage OVH |
| `staging.tickr.tn` | CNAME vers le nom CloudFront de staging | Après rattachement du domaine et restriction d'accès |
| `origin-prod.tickr.tn` | A vers l'ingress de production ou cible du répartiteur selon son type | Après validation de staging |
| `tickr.tn` | Alias vers CloudFront production | À l'ouverture uniquement |
| `www.tickr.tn` | CNAME vers CloudFront production | Après ajout du nom au certificat et à la distribution ; redirection HTTPS vers la racine |

Ne jamais mettre `https://` ni un chemin dans une cible DNS. Ne pas utiliser de CNAME
standard à la racine, ni figer les IP de CloudFront. Ajouter IPv6 uniquement si activé
et testé de bout en bout pour la cible concernée. Aucun DNS public pour Redis ou K3s.

## 2. Obtenir une référence locale

Sur la machine de développement, avec Docker démarré, depuis la racine du dépôt :

```bash
make check-prerequisites
node --version
npm --version
docker compose version
make env
docker compose -f docker-compose.yml -f docker-compose.dev.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d
docker compose -f docker-compose.yml -f docker-compose.dev.yml ps
```

Vérifier que les deux fichiers locaux ont été créés ou conservés par `make env`.
N'utiliser que des données synthétiques et des identifiants locaux. Attendre le démarrage :

```bash
curl -fsS http://localhost:3000/api/health
curl -fsS -o /dev/null -w '%{http_code}\n' http://localhost:3001/
```

Attendu : `status: ok` avec horodatage et une page ou redirection attendue.
En cas d'échec, examiner `docker compose -f docker-compose.yml -f docker-compose.dev.yml logs --tail=80`
localement, sans publier de secrets. Vérifier inscription, email de test, session,
réservation et billet. Documenter tout échec avant d'attribuer un problème à OVH ou AWS.
Arrêter avec `docker compose -f docker-compose.yml -f docker-compose.dev.yml stop`.

Dans une copie de travail propre, exécuter ensuite les contrôles ci-dessous depuis
la racine. `npm ci` réinstalle les dépendances des deux projets depuis leurs lockfiles.

```bash
(cd backend && npm ci && npm run lint:check && npx tsc --noEmit && npm run test:arch && npm run test:unit && npm run build)
(cd frontend && npm ci && npm run lint:check && npm run type-check && npm run test:unit && npm run build)
```

Consigner le SHA (`git rev-parse HEAD`), les versions et les résultats. Ne pas
promouvoir un build en échec. Ces contrôles ne remplacent pas les tests HTTP,
d'intégration et de migration de la [CI](../../.github/workflows/ci.yml).

## 3. Préparer les comptes et le premier certificat

1. **AWS** : sécuriser le compte racine avec MFA et récupération hors domaine.
   Ne pas créer de clé root. Configurer un accès quotidien temporaire via
   [IAM Identity Center](https://sst.dev/docs/aws-accounts/). Dans Billing → Budgets,
   créer un budget mensuel hors crédits avec notifications à 50, 80 et 100 % et
   une alerte de prévision. Ce n'est pas un plafond automatique.
2. Installer AWS CLI v2. Après attribution des accès, vérifier le compte cible :

   ```bash
   aws configure sso --profile tickr-staging
   aws sso login --profile tickr-staging
   aws sts get-caller-identity --profile tickr-staging
   ```

   Comparer le compte et le rôle avec la console. Arrêter si ce n'est pas le bon
   environnement. Ne pas partager la sortie comme preuve publique.
3. **ACM → région Virginie du Nord (`us-east-1`) → Demander un certificat public** :
   saisir uniquement `staging.tickr.tn`, validation DNS. Recopier le nom et la valeur
   CNAME dans la zone active. Attendre `Issued` et conserver le CNAME. Si bloqué,
   vérifier le suffixe DNS ajouté en double et les restrictions CAA. Réutiliser cet
   ARN dans SST avec DNS externe ; ne pas créer un deuxième certificat automatique.
   Le [certificat CloudFront](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html)
   ne remplace pas le certificat d'ingress OVH.
4. **GitHub → Settings → Environments** : préparer `staging` et `production`.
   Limiter les branches et les approbations selon le plan GitHub disponible.
   Si l'approbation indépendante est impossible en solo, exiger un déclenchement
   manuel protégé et la vérification explicite du SHA. Ne pas stocker de clé AWS
   longue durée ni de kubeconfig administrateur dans GitHub.
5. **OVHcloud** : sécuriser le compte, demander un devis sans commander. Comparer
   deux VPS dans la même région que PostgreSQL, IP fixes, réseau, volume Redis,
   limites de connexions, restauration à un instant donné, frais de test et résiliation.
   Confirmer le coût TTC en TND et le délai de reprise. Ne pas supposer qu'un VPS
   arrêté cesse d'être facturé.

## 4. Premier chantier de code, avant de louer les machines

Livrer les changements suivants en petites PR, dans l'ordre. Les fichiers SST et
Kubernetes ci-dessous sont des **livrables à créer**, pas des ressources déjà installées.

| PR | À réaliser | Preuve requise |
| --- | --- | --- |
| 1. Backend déployable | Partager les options TLS PostgreSQL entre runtime et CLI, désactiver la synchronisation hors local, ajouter `/api/health/ready`, vérifier le démarrage de l'image | CA invalide refusée ; panne DB ou Redis → readiness 503, vie toujours 200 |
| 2. Migrations | Construire une cible de migration exécutable en CI et dans un Job, avec migrations et dépendances nécessaires | Base vide puis mise à niveau d'une copie synthétique ; deuxième lancement sans migration en attente |
| 3. Accès à l'origine | Centraliser les appels serveur Next.js, transmettre le secret d'origine côté serveur, limiter la réécriture de secours au local | Session, renouvellement, SSR et proxy fonctionnels ; aucune fuite du secret |
| 4. OVH/K3s | Automatiser les hôtes, réseau, ingress TLS, Redis, Job, Deployment et sondes ; séparer les valeurs par environnement | Déploiement reproductible sur cluster de test ; redémarrage et restauration vérifiés |
| 5. SST v3 | Ajouter à la racine la configuration SST, version épinglée et lockfile, `Router` et `Nextjs` avec `path: "frontend"`, DNS externe et certificat fourni | Build OpenNext compatible, routage et permissions vérifiés en staging |
| 6. Livraison | Remplacer les workflows ECS par les étapes de la section 7 | Un SHA approuvé déployé puis retour à la version précédente |

**Piège concret :** `npm run migration:run` dans le [package backend](../../backend/package.json)
vise une source TypeScript. Le [Dockerfile](../../backend/Dockerfile) final copie `dist`
et installe les dépendances de production. Ne pas supposer que cette commande fonctionne
dans l'image finale. Tester l'artefact de migration réel et ses chemins dans un conteneur propre.

## 5. Installer l'environnement OVH de test

**Point de décision avant paiement :** devis accepté, compatibilité réseau confirmée,
image et Job prêts. Pour éviter une troisième machine permanente, utiliser les deux VPS
encore vides pour une répétition avec données fictives, puis les reconstruire avant production.
Après ouverture, utiliser un staging séparé temporaire ; ne jamais recycler les hôtes actifs.

1. Commander les deux VPS et une base de test isolée. Noter région, adresses fixes,
   version OS, version PostgreSQL, CA, port réel, sauvegardes et dates de facturation.
   Créer les rôles de migration et d'application séparément.
2. Appliquer les mises à jour, configurer les accès administratifs par clés et les
   pare-feu. Relier A et B par réseau privé ou WireGuard. Vérifier les
   [prérequis réseau K3s](https://docs.k3s.io/installation/requirements) pour le CNI choisi.
   N'exposer publiquement que l'entrée HTTPS nécessaire ; réserver SSH et l'API
   Kubernetes aux accès d'administration autorisés.
3. Depuis l'automatisation préparée, installer une version épinglée de
   [K3s](https://docs.k3s.io/quick-start) : A serveur SQLite, B agent rejoint via
   l'adresse privée de A et un token protégé. Utiliser les interfaces privées pour
   le trafic du cluster. Sauvegarder token et état serveur hors des VPS.
4. Dans le contexte de test, vérifier avant chaque opération :

   ```bash
   kubectl config current-context
   kubectl get nodes -o wide
   kubectl get pods -n kube-system
   ```

   Attendu : le bon contexte, deux nœuds `Ready`, DNS et ingress opérationnels.
   Stopper si l'un manque. Créer `tickr-staging` via les manifests, puis les politiques
   réseau, secrets, accès GHCR et Redis avec volume sur B. Vérifier la persistance
   après redémarrage, sans exposer le port Redis.
5. Autoriser les IP sortantes des nœuds auprès du service DB si le réseau privé
   n'est pas disponible. Valider TLS avec la CA fournie depuis le cluster.
   Injecter séparément paramètres DB, Redis, clés applicatives et secret d'origine.
   Aucune valeur confidentielle dans Git, les images ou `NEXT_PUBLIC_*`.
6. Exécuter le Job de migration **une seule fois**, puis NestJS avec un replica
   et stratégie `Recreate`. Vérifier les états :

   ```bash
   kubectl -n tickr-staging get jobs,pods,svc,pvc
   kubectl -n tickr-staging get deployments,ingress
   ```

   Exiger Job terminé avec succès, volume `Bound`, pod API prêt. Bloquer les
   écritures payantes côté backend ; le flag de gratuité ne suffit pas.
7. Créer le nom `origin-staging`, obtenir un certificat d'origine par validation
   DNS et installer le filtre `X-Tickr-Origin-Verify` sur les deux ingress.
   Sans secret, `curl -sS -o /dev/null -w '%{http_code}\n' https://origin-staging.tickr.tn/api/health`
   doit renvoyer le refus configuré (403), pas une réponse applicative. Contrôler
   l'accès autorisé via le canal serveur, jamais en collant un secret dans l'historique.

## 6. Connecter le frontend SST à staging

1. Choisir la région Lambda après mesure avec OVH ; Paris est un candidat, pas une
   obligation. Configurer `staging.tickr.tn`, l'ARN ACM, le bucket privé et
   `API_INTERNAL_URL=https://origin-staging.tickr.tn`. Charger le secret d'origine
   depuis le gestionnaire de secrets côté serveur uniquement.
2. Dans [SST Router](https://sst.dev/docs/component/aws/router/), conserver Next.js
   par défaut, y compris `/api/auth/*` et `/api/backend/*`. Ne router directement
   vers OVH que `/api/health` en GET/HEAD, sans cache, avec le secret injecté.
   Vérifier que le chemin exact est respecté. Restreindre staging à l'équipe avant
   publication et empêcher l'accès direct aux fonctions.
3. **Une fois SST installé et configuré au dépôt**, depuis la racine :

   ```bash
   aws sso login --profile tickr-staging
   AWS_PROFILE=tickr-staging npx sst diff --stage staging
   AWS_PROFILE=tickr-staging npx sst deploy --stage staging
   ```

   Relire les ressources et coûts avant `deploy`. Annuler si le plan touche la
   production. Relever le domaine de distribution CloudFront, pas l'URL d'une Lambda.
4. Créer le CNAME `staging` vers cette distribution. Attendre la fin du déploiement
   CloudFront puis vérifier depuis un réseau autorisé :

   ```bash
   dig +short CNAME staging.tickr.tn
   curl -fsS https://staging.tickr.tn/api/health
   curl -fsS -o /dev/null -w '%{http_code}\n' https://staging.tickr.tn/
   ```

5. Ouvrir deux sessions distinctes. Tester inscription, connexion, renouvellement,
   réservation, affichage du billet, contrôle QR et déconnexion. Vérifier qu'aucune
   session ne voit les données de l'autre. Tester depuis mobile et fixe en Tunisie.
   Si la santé passe mais pas la connexion, vérifier d'abord le routage Next.js,
   les cookies et le secret sur les appels serveur.

## 7. Automatiser seulement après la première livraison de test

Les workflows [staging](../../.github/workflows/cd-staging.yml) et
[production](../../.github/workflows/cd-production.yml) actuels ciblent ECS et appellent
une CI qui ne déclare pas `workflow_call`. Ne pas les activer tels quels.

1. Rendre la CI réutilisable ou vérifier les résultats CI du SHA exact avant promotion.
   Refuser les déploiements concurrents sur un même environnement. Ne pas interrompre
   une migration en cours au profit d'une nouvelle livraison.
2. Construire et publier les images backend et migration sur GHCR. Enregistrer
   leurs digests et le SHA. Utiliser `GITHUB_TOKEN` pour publier, droit de lecture
   seul pour les nœuds. Conserver les artefacts de la version précédente.
3. Configurer [OIDC GitHub vers AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)
   avec un rôle par environnement, audience `sts.amazonaws.com` et sujet limité à
   `repo:HexHunters/Tickr:environment:staging` ou son équivalent `production`.
   Donner `id-token: write` uniquement au job concerné. Pour K3s, utiliser un agent
   de déploiement privé isolé, limité au namespace et aux workflows de confiance ;
   aucun code de PR non approuvé sur ce runner.
4. Enchaîner : sauvegarde vérifiée → Job de migration → attente de succès →
   rollout API → readiness → SST → smoke tests. Arrêter au premier échec.
   Promouvoir les mêmes digests et le même commit frontend, avec les paramètres
   propres à la production. Ne pas copier les secrets de staging.
5. Répéter un retour arrière en staging. Restaurer la version compatible de l'API
   et du frontend ; ne pas lancer automatiquement une migration inverse.
   Conserver un journal des durées, du SHA, des digests et des résultats.

## 8. Ouvrir tickr.tn

### Avant la fenêtre de lancement

- [ ] Valider les [critères chiffrés de recette](01-aws-architecture.md#recette-et-surveillance),
      dont concurrence, perte d'un VPS, saturation Redis et restauration DB isolée.
      Accepter explicitement les interruptions possibles de cette architecture.
- [ ] Confirmer les obligations tunisiennes relatives aux données hébergées à l'étranger.
      Configurer SES dans la région choisie, identité de domaine et DKIM, SPF/DMARC
      compatibles avec la messagerie existante, gestion des rebonds et sortie de sandbox.
      Ne pas remplacer les MX existants pour envoyer des emails.
- [ ] Créer un certificat ACM de production couvrant `tickr.tn` **et** `www.tickr.tn`
      en `us-east-1`. Préparer séparément `origin-prod.tickr.tn` et son certificat.
- [ ] Reconstruire la production proprement, avec DB, cache, secrets, rôles et
      ressources AWS dédiés. Refaire les contrôles sans données réelles.
      Enregistrer la configuration DNS précédente et le dernier artefact fonctionnel.
- [ ] Si un site existe, abaisser les TTL modifiables suffisamment tôt pour laisser
      expirer l'ancien TTL. Préparer une page de maintenance, un responsable joignable
      et une alerte indépendante de SES. Éviter une mise en ligne le jour d'un événement.

### Pendant et après la bascule

1. Approuver le SHA testé, livrer la production via le pipeline et vérifier que
   CloudFront indique `Deployed` avec les deux noms publics et le certificat attendu.
2. Activer l'alias racine et le CNAME `www`. Vérifier `curl -I https://tickr.tn/`,
   `curl -I https://www.tickr.tn/` et `curl -fsS https://tickr.tn/api/health`.
   Vérifier la redirection de `www` sans boucle et refaire un parcours gratuit complet.
3. Inviter d'abord un petit groupe. Pendant la première heure, suivre erreurs,
   latence, emails, réservations, mémoire Redis et connexions DB. Revoir les coûts
   et les sauvegardes le lendemain. Ne pas ouvrir plus largement si une alerte persiste.
4. Si les sessions, billets ou écritures sont incohérents, arrêter les écritures
   et les tâches planifiées, servir la maintenance puis restaurer la version compatible.
   Au premier lancement sans version antérieure, rester en maintenance. Une bascule DNS
   ne répare pas la base ; ne pas créer deux systèmes acceptant des réservations.
5. Après validation, retirer les enregistrements temporaires de staging avant de libérer
   leurs cibles. Supprimer les ressources de test devenues inutiles après vérification
   de leur propriétaire et de leurs dépendances. Conserver les validations ACM actives.

L'[ancien exemple ECS](archive-cicd-ecs.md) reste disponible uniquement comme archive.
