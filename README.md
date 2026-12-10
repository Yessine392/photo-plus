# Photo +

Mon site personnel pour garder mes photos et vidéos **en qualité originale** (octet pour octet) et les consulter sur n'importe quel appareil avec un lien secret.

- Stockage : **Cloudflare R2** (10 Go gratuits, pas de frais de téléchargement).
- Site : **Vercel** (gratuit), aucune base de données.
- Les fichiers vont **directement** du téléphone vers R2 : aucune recompression, aucune limite de taille côté Vercel (jusqu'à 5 Go par fichier).
- Vignettes et aperçus JPEG créés par le navigateur (HEIC, RAW et vidéos compris) pour un affichage rapide partout.
- Classement par **date de prise de vue** (EXIF des photos, métadonnées des vidéos, export Snapchat), lieu GPS conservé quand il existe.

## Comme l'app Photos de l'iPhone

- **Photothèque** : vues Années / Mois / Tout, regroupement par jour, défilement rapide, zoom de la grille (pincer, Ctrl + molette, touches + / −).
- **Visionneuse** : glisser pour passer d'une photo à l'autre, pincer ou toucher deux fois pour zoomer (l'original est chargé quand on zoome), glisser vers le bas pour fermer, vers le haut pour les infos (date, lieu, carte, appareil, ISO, ouverture…), diaporama, vidéos.
- **Pour toi** : « Ce jour-là », voyages, rétrospectives par année, ajouts récents.
- **Albums** : Favoris, albums personnels, carte des lieux, albums automatiques (vidéos, selfies, captures d'écran, panoramas, RAW, Snapchat).
- **Recherche** : lieux, mois, saisons, années, appareils, types, albums.
- **Commentaires** sur chaque photo (bouton bulle dans la visionneuse, ou touche `c`) : visibles sur tous les appareils, recherchables, album automatique « Avec commentaires ». Avec le lien consultation (`VIEW_KEY`), on peut commenter en donnant son prénom ; seul le propriétaire peut supprimer un commentaire.
- **Réactions** ❤️ 😂 😮 👍 😢 🔥 sous chaque photo, et **commentaires/réactions de la famille** sur les liens « album famille » (prénom demandé une fois). Menu ⋯ → *Activité de ta famille* liste ce qui a été laissé par les invités.
- **Notifications** (menu ⋯ → *Notifications*) : Web Push standard, sans service tiers. Clés VAPID créées toutes seules dans `state/vapid.json`, appareils dans `state/push.json`. Sur iPhone, il faut l'app installée sur l'écran d'accueil (iOS 16.4+).
- **Retouche** (crayon dans la visionneuse) : pivoter, recadrer, luminosité, contraste, saturation. L'original n'est jamais touché : seuls l'aperçu et la vignette sont recalculés (copies d'origine gardées dans `e/<base>/`, réglages dans `state/edits.json`), avec « Revenir à l'original ».
- **Live Photos** : une photo iPhone et sa vidéo (même nom, à 3 s près) sont réunies, bouton LIVE pour la lire. Photos animées Android (Motion Photo) : la vidéo collée au JPEG est recopiée à l'envoi dans `v/<base>.mp4`, l'original reste identique.
- **Espace utilisé et coût** (menu ⋯) : répartition, ajouts des 12 derniers mois, années, et coût estimé R2 + Backblaze.
- **Sélection multiple** (toucher ou glisser) : partager, télécharger les originaux, favoris, album, supprimer.

Favoris et albums sont dans `state/library.json`, les commentaires dans `state/comments.json` (écrit uniquement par le serveur, route `/api/comments`), les noms de lieux dans `state/places.json` (écriture protégée contre les modifications simultanées).

## Sécurité

- Accès uniquement par lien secret (jamais envoyé au serveur dans l'adresse : il est dans le « # »), bucket privé, liens signés courts (1 h originaux, 48 h vignettes), HTTPS forcé (HSTS), chiffrement au repos par R2.
- En-têtes stricts (`vercel.json`) : CSP sans script en ligne ni externe, pas d'intégration dans un autre site, `nosniff`, `Permissions-Policy`, COOP/CORP.
- Le décodeur HEIC (qui a besoin d'`eval`) tourne isolé dans `/heic.html`, avec sa propre CSP.
- Liens de transfert : mot de passe haché (scrypt), blocage 15 min après 10 essais ratés. Clés d'accès invalides : réponse ralentie.
- Abonnés : « Changer mon lien secret » invalide l'ancien partout.

## Corbeille, doublons, verrou Face ID, album famille

- **Supprimés récemment** : supprimer pose un marqueur `x/<base>` ; l'élément est récupérable 30 jours, puis effacé pour de bon au chargement suivant de la photothèque (`lib/trash.js`).
- **Doublons** (Albums → Utilitaires) : même MD5 (ETag) et même taille, ou à défaut même taille et même seconde de prise de vue. « Fusionner » garde un exemplaire (favori / dans un album / premier envoyé), lui transfère favoris et albums, et met les copies à la corbeille.
- **Verrouillage Face ID** (⋯) : passkey de l'appareil (`public/lock.js`). Avec l'extension PRF (iOS 18+, Chrome récent), le lien secret est chiffré en AES-256-GCM sur l'appareil ; sinon verrou d'écran. Reverrouillage après 3 min en arrière-plan.
- **Album partagé en famille** : bouton dans un album ; lien en lecture seule sans date de fin, dont le contenu suit l'album (`share/<id>.json` avec `album`).
- **Sauvegarde automatique de l'iPhone** : automatisation Raccourcis quotidienne (⋯ → Sauvegarde automatique), les fichiers déjà envoyés sont ignorés (`exists`).

## Analyse sur l'appareil, ménage, masqués, hors ligne, films

Tout tourne **dans le navigateur** : aucune photo n'est envoyée à un service d'IA, coût 0 €.

- **Analyse sur cet appareil** (Albums → Utilitaires, ou menu ⋯) : chaque vignette est regardée une fois. Résultats (petits) dans `state/ai.json` et `state/people.json`, partagés entre tous tes appareils. Option « analyser les nouvelles photos à chaque ouverture ».
  - **Recherche par contenu** : modèle CLIP (`Xenova/clip-vit-base-patch32`, ~150 Mo téléchargés une fois depuis Hugging Face puis gardés par le navigateur) ; chaque photo reçoit jusqu'à 3 mots-clés parmi ~150 (`public/labels.js` : plage, chien, gâteau, neige…), cherchables partout, même sur téléphone.
  - **Personnes** : visages repérés et regroupés avec face-api (modèles servis par le site, `public/vendor/ai/face-model/`). Donner le même prénom à deux groupes les fusionne ; « Ce n'est pas … » retire une photo.
  - Moteurs construits par `node scripts/build-ai.mjs` (voir l'en-tête du script) dans `public/vendor/ai/`.
- **Grand ménage** : rafales et photos presque identiques (la meilleure est gardée), photos floues, très sombres, vieilles captures d'écran, plus grosses vidéos. Rien n'est supprimé sans validation (corbeille 30 jours) ; favoris, albums et photos commentées ne sont jamais proposés.
- **Corriger la date ou le lieu** (sélection → ⋯, ou « Corriger » dans les infos d'une photo) : date précise, décalage (fuseau horaire), lieu choisi sur la carte. Les originaux ne sont pas touchés : corrections dans `state/library.json` (`fix`), annulables.
- **Masqués** (sélection → ⋯ → Masquer) : retirés de la photothèque, des souvenirs, de la recherche, du lien consultation et des liens famille ; l'album s'ouvre après Face ID (`state/library.json` → `hidden`).
- **Envois qui reprennent** : au-delà de 48 Mo, envoi en morceaux de 16 Mo (`/api/multipart`, état dans IndexedDB). Coupure réseau : seuls les morceaux manquants repartent ; page fermée : ajouter à nouveau le même fichier reprend où il en était. Le CORS du stockage doit exposer `ETag` (déjà le cas, voir plus bas).
- **Hors ligne** : l'app et la dernière liste restent disponibles sans réseau ; dans Favoris ou un album, « ⬇︎ Hors ligne » garde les aperçus sur l'appareil (`sw.js`, cache `photoplus-offline-v1`). « Oublier le lien sur cet appareil » efface ces copies.
- **Films souvenirs** (🎬 dans un souvenir, un album, une sélection, ou sur un lien famille) : fondus, zoom lent, titre, musique composée en direct par le navigateur (ou ta musique), et « Enregistrer la vidéo » (MP4 ou WebM) pour la partager.
- **« Ce jour-là » chaque matin** : tâche Vercel Cron quotidienne (`/api/daily`, 8 h Paris, voir `vercel.json`) qui envoie une notification s'il y a des photos du même jour les années passées (désactivable par appareil dans ⋯ → Notifications). Variable facultative `CRON_SECRET` pour que seul Vercel puisse l'appeler.
- **Santé de la copie de secours** (⋯ → Copie de secours) : le workflow GitHub envoie un compte rendu à `/api/backup` après chaque nuit (secret GitHub `BACKUP_REPORT_TOKEN`, valeur affichée sur le site ; il ne donne accès à aucune photo). Voyant vert/rouge, historique, et notification si une copie échoue ou n'a pas eu lieu depuis 2 jours.

## Imports, famille, vérification, anglais (décembre 2026)

- **Google Photos** (⋯ → Importer depuis Google Photos) : fichiers `takeout-….zip` ou dossier décompressé (`public/takeout.js`). Dates et lieux lus dans les `.json` de Google quand la photo n'a pas d'EXIF, albums Google recréés, favoris gardés.
- **Dossier entier** (⋯ → Envoyer un dossier entier, ordinateur) : sous-dossiers compris ; un export Google ou Snapchat déposé est reconnu tout seul.
- **Live Photos par le Raccourci** : étapes « Encoder le média » dans le mode d'emploi du Raccourci ; la vidéo est rattachée à la photo (même nom, même heure).
- **Photos animées Android déjà envoyées** : ⋯ → Récupérer les photos animées Android (lit les 256 premiers Ko de chaque photo, extrait la vidéo si elle existe).
- **Album famille ouvert aux ajouts** : case « Ma famille peut aussi ajouter ses photos » sur un album partagé ; 1 Go par fichier, 30 Go par lien (`GUEST_MAX_BYTES`).
- **Vérifier mon installation** (⋯) : stockage, CORS, notifications, Raccourci, variables Vercel, tâche du matin, copie de secours (`routes/check.js`).
- **Galerie plus rapide** : copie locale de la liste (affichage immédiat), réponse 304 si rien n'a changé, liste du bucket gardée 2 min dans `state/list-cache.json` (`lib/listcache.js`, effacée à chaque écriture).
- **Fin d'abonnement** : lecture seule 30 jours, rappels à J-7 et J-1 (notification + bandeau), puis effacement de `u/<uid>/` par la tâche du matin (`lib/retention.js`).
- **Amis sur Backblaze** : jauge des 10 Go gratuits, alerte à 8 Go, envois bloqués au-delà de 10 Go sauf si l'ami autorise le dépassement.
- **English version** : ⋯ → English version (sinon la langue du navigateur). Traductions dans `scripts/i18n/en.json`, puis `python3 scripts/i18n/build.py` régénère `public/i18n.js`. Les pages légales restent en français.

## Vidéos fluides partout (décembre 2026)

Tout est calculé **par le navigateur** (WebCodecs + [Mediabunny](https://mediabunny.dev), MPL-2.0, dans `public/vendor/video/`, chargé seulement quand il sert) : aucun serveur de conversion, aucun coût de calcul. Les originaux ne sont jamais modifiés. Code : `public/video.js`, `routes/video.js`, état partagé `state/video.json`.

- **Version de lecture légère** (`s/<base>.mp4`) : H.264 ≈ 720p, 2,5 Mbit/s (≈ 19 Mo par minute), MP4 « démarrage rapide ». Les HEVC/4K de l'iPhone se lisent alors partout et démarrent tout de suite en 4G ; le bouton Télécharger donne toujours l'original. Fabriquée juste après un envoi depuis le site (à partir du fichier local), ou pour les vidéos déjà en ligne (envoyées par le Raccourci…) : ⋯ → Vidéos fluides partout, ou le bouton « Préparer » sur la vidéo. Une vidéo déjà légère (MP4 H.264 ≤ 1080p) est lue telle quelle (rien n'est ajouté). Si un navigateur ne sait pas décoder un format (HEVC sur certains Chrome), la préparation se fait depuis un autre appareil (Safari sur iPhone/Mac).
- **Affiche et aperçu** : vignette créée si la vidéo n'en avait pas ; planche de 8 à 60 images (`k/<base>.jpg`) pour la bande d'images du lecteur (aperçu en glissant) et le survol des vignettes à la souris.
- **Découpe sans toucher l'original** : ✂︎ dans la visionneuse, début/fin gardés dans `state/video.json` et respectés à la lecture (aussi sur les liens famille). « ⬇︎ Extrait » et « ＋ Copie » recopient la partie choisie de l'original **sans réencodage** (coupure à l'image clé la plus proche), seuls les morceaux utiles sont lus.
- **Films souvenirs en MP4** : « Enregistrer la vidéo » calcule le film image par image (1080p, H.264 + AAC), bien plus vite que la lecture, lisible sur iPhone et WhatsApp. Repli sur l'ancien enregistrement en direct si WebCodecs manque.
- Mettre à jour la bibliothèque : `npm i --no-save esbuild mediabunny@1.66.6 @mediabunny/aac-encoder@1.66.6 && node scripts/build-video.mjs`.

## Copie de secours chez un autre hébergeur

`.github/workflows/backup.yml` copie chaque nuit tout le bucket R2 vers **Backblaze B2**, chiffré par rclone crypt (contenu et noms). Secrets GitHub à créer : `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `B2_KEY_ID`, `B2_APP_KEY`, `B2_BUCKET`, `BACKUP_PASSWORD`, `BACKUP_SALT`. Sur le bucket B2 (région EU), régler le cycle de vie sur « garder les versions précédentes 30 jours ».

Restauration : configurer rclone avec les mêmes remotes (voir le workflow), puis `rclone copy safe: r2:<bucket>` (ou `rclone copy safe: ./dossier-local`). **Sans `BACKUP_PASSWORD` et `BACKUP_SALT`, la copie est illisible** : garde-les dans un gestionnaire de mots de passe.

## Export complet

⋯ → *Exporter toute ma photothèque* : copie des originaux octet pour octet, rangés `Photo+/AAAA/MM-mois/`, avec vérification de la taille et de l'empreinte MD5 (ETag R2) de chaque fichier, plus `Photo+ export.json` (dates, albums, favoris, GPS). Chrome/Edge sur ordinateur : écriture directe dans un dossier, reprise possible. Ailleurs : archives zip d'environ 500 Mo.

## Envoyer par lien (façon SwissTransfer)

Sélectionne des photos → icône 🔗 : titre, message, durée (1 à 30 jours), mot de passe facultatif. Le destinataire ouvre `/t.html#<id>` sans compte : aperçus, visionneuse, et « Tout télécharger » en un zip des originaux (écrit directement sur le disque quand le navigateur le permet). Les liens pointent vers les fichiers existants (aucune copie, aucun espace consommé) ; ⋯ → *Mes liens de transfert* affiche visites et téléchargements et permet de les supprimer. Stockage : `share/<id>.json` (+ `<espace>shares/<id>.json`).

## Comment déposer des fichiers

| D'où | Comment | Qualité |
| --- | --- | --- |
| iPhone | Raccourci « Photo + » dans Photos → Partager (menu ⋯ → *Envoyer depuis l'iPhone* sur le site) | Originaux (HEIC, ProRAW, vidéos 4K) |
| iPhone | Bouton « Ajouter » → *Choisir un fichier* (app Fichiers) | Originaux |
| iPhone | Bouton « Ajouter » → *Photothèque* | ⚠️ iOS convertit en JPEG et compresse les vidéos |
| Android | Installer le site (menu ⋮ → Installer), puis Google Photos / Galerie → Partager → Photo + | Originaux |
| Android / ordinateur | Bouton « Ajouter », ou glisser-déposer des fichiers ou dossiers | Originaux |
| iCloud | Sur ordinateur, icloud.com/photos → sélection → Télécharger → *Originaux non modifiés*, puis glisser-déposer | Originaux |
| Snapchat | Menu ⋯ → *Importer mes Souvenirs Snapchat*, puis choisir les fichiers `mydata~….zip` de l'export « Mes données » | Fichiers tels que fournis par Snapchat, datés à la seconde |

Limites honnêtes : Apple ne propose aucune API publique pour iCloud Photos, et Snapchat aucune API pour les Souvenirs. On ne peut donc pas « connecter » ces comptes : on passe par le partage du téléphone, le Raccourci et l'export officiel Snapchat.

## Organisation du bucket

```
o/<base>/<nom d'origine>   original, intact
t/<base>.jpg               vignette ~480 px
p/<base>.jpg               aperçu ~2048 px
m/<base>.json              métadonnées (EXIF, lieu, source…)
s/<base>.mp4               vidéo : version de lecture légère (H.264 ≈ 720p), fabriquée par le navigateur
k/<base>.jpg               vidéo : planche de petites images (aperçu quand on glisse)
<base> = AAAAMMJJ-HHMMSS_<identifiant>   (date de prise de vue, heure locale)
```

Renvoyer deux fois le même fichier ne crée pas de doublon.

## Variables d'environnement (Vercel → Settings → Environment Variables)

| Nom | Valeur |
| --- | --- |
| `R2_ACCOUNT_ID` | Identifiant de compte Cloudflare |
| `R2_BUCKET` | Nom du bucket, ex. `photos` |
| `R2_ACCESS_KEY_ID` | Clé d'accès du jeton R2 |
| `R2_SECRET_ACCESS_KEY` | Clé secrète du jeton R2 |
| `ADMIN_KEY` | Clé du lien secret principal (voir, ajouter, supprimer) |
| `VIEW_KEY` | Facultatif : clé d'un 2ᵉ lien en lecture seule, à partager avec des proches |

Le lien secret est `https://<ton-site>.vercel.app/#k=<ADMIN_KEY>`. La clé est après le `#` : elle n'est jamais envoyée dans les journaux du serveur. Une fois ouverte, elle est mémorisée sur l'appareil.

## CORS du bucket R2 (obligatoire)

Cloudflare → R2 → ton bucket → Settings → CORS Policy → Add CORS policy :

```json
[
  {
    "AllowedOrigins": ["https://TON-SITE.vercel.app"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

## Développement local

```bash
cp .env.example .env   # puis remplir
npm run dev            # http://localhost:3000/#k=<ADMIN_KEY>
```

Pour le dev local, ajoute `http://localhost:3000` aux `AllowedOrigins` du CORS.

## Abonnements (100 Go pour 1,99 €/mois)

Le site peut accueillir des abonnés, chacun avec son espace séparé (`u/<uid>/…` dans le bucket), son lien secret et un quota de 100 Go. L'espace du propriétaire (ADMIN_KEY) ne change pas.

- Page publique : `/offre.html` → paiement Stripe Checkout → `/bienvenue.html` affiche le lien secret de l'abonné.
- Comptes : `acct/<sha256(clé)>.json` et `uid/<uid>.json`. La clé n'est jamais stockée : elle est dérivée de la session de paiement (HMAC avec `ACCOUNT_SECRET`).
- Webhook `/api/stripe-webhook` (événements `checkout.session.completed`, `customer.subscription.created|updated|deleted`) : impayé ou résilié → espace en lecture seule.
- « Mon abonnement » (menu ⋯) : espace utilisé, lien vers l'espace client Stripe (carte, factures, résiliation).
- Pages légales à compléter : `mentions.html`, `cgv.html`, `confidentialite.html` (zones surlignées).

Variables Vercel à ajouter : `STRIPE_SECRET_KEY`, `STRIPE_PRICE_MONTH` (et `STRIPE_PRICE_YEAR` pour l'annuel), `STRIPE_WEBHOOK_SECRET`, `ACCOUNT_SECRET` (longue chaîne aléatoire, à ne jamais changer). Sans elles, la page d'offre affiche « bientôt disponible ». Dans Stripe : activer l'espace client (Billing → Customer portal) avec la résiliation autorisée.

## Structure du code

Le plan gratuit de Vercel limite le nombre de fonctions : toute l'API passe par une seule fonction `api/[name].js`, qui charge `routes/<nom>.js` (`/api/list` → `routes/list.js`, etc.).
