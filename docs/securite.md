# Sécurité de Photo + (décembre 2026)

## 1. Connexion : passkeys, sessions, appareils

**Avant** : chaque appareil gardait le lien secret lui-même (`ADMIN_KEY`, `VIEW_KEY` ou la clé `pp_…` d'un ami/abonné) et l'envoyait à chaque appel. Un appareil perdu ou un lien copié donnait un accès complet et durable, sans moyen de couper un seul appareil.

**Maintenant** :

- **Sessions par appareil** (`lib/auth.js`). Ouvrir son lien secret, une passkey ou un code de secours donne un jeton `ps_<sujet>_<secret>` propre à l'appareil. Le serveur ne garde que le SHA-256 du secret (`sess/<sujet>/<id>.json`), avec le nom de l'appareil, la ville approximative (en-têtes Vercel), la date de connexion et de dernière activité. Durée : 180 jours au plus, 60 jours sans ouverture = déconnecté. Une révocation s'applique partout en 15 secondes au plus (cache par instance).
- **Migration sans coupure** : un appareil qui a encore l'ancienne clé l'échange automatiquement contre une session au prochain chargement, puis ne garde plus que la session (chiffrée par le verrou Face ID s'il est actif). Les anciens liens (`#k=…`), les pages de bienvenue et d'inscription, et les Raccourcis iPhone existants continuent de marcher.
- **Passkeys** (WebAuthn, `lib/webauthn.js`, sans dépendance) : Face ID, Touch ID, empreinte Android, Windows Hello, clé physique. Passkeys « découvrables » : rien à taper, l'appareil propose « Photo + ». Algorithmes ES256, EdDSA, RS256. Vérifié côté serveur : origine, identifiant du site, présence et vérification de l'utilisateur, signature, compteur, défi signé (HMAC, 5 min, usage unique par instance).
- **Codes de secours** : 10 codes à usage unique (100 bits chacun), stockés hachés, montrés une seule fois.
- **Désactiver le lien secret** (par espace) une fois au moins une passkey et des codes de secours en place. Le propriétaire garde une porte de secours : variable Vercel `LINK_LOGIN_FORCE=1`.
- **Connecter un autre appareil** : lien `#k=pa_…` à usage unique valable 10 minutes, au lieu de recopier le lien secret.
- **Raccourci iPhone** : jeton dédié, sans expiration, visible et révocable dans la liste des appareils (le Raccourci ne contient plus la clé principale).
- **Changer de lien** (ami/abonné, ou le propriétaire pour un ami) : autres appareils déconnectés, passkeys et codes de secours annulés (quelqu'un qui avait le lien a pu ajouter sa propre passkey). Changer `ADMIN_KEY` dans Vercel ferme toutes les sessions ouvertes avec l'ancienne clé (empreinte de la clé dans la session).
- Le lien consultation (`VIEW_KEY`) a ses propres sessions, que le propriétaire voit et peut révoquer ; il ne peut gérer aucun appareil.

Fichiers dans le bucket du site : `sess/`, `pk/`, `auth/`, `pair/`, `rl/`. Ménage quotidien par `/api/daily`.

## 2. Limitation de débit (`lib/ratelimit.js`)

- En mémoire, par instance : 600 appels/min et par connexion sur toute l'API, 300/min sur les liens de transfert, 60/min pour les connexions par passkey.
- Persistant (compteurs horaires dans `rl/`, adresse IP hachée avec le secret du site, jamais en clair) : 30 mauvais liens/jetons par heure, 10 codes de secours ratés, 60 mots de passe de transfert ratés (tous liens confondus, en plus du blocage existant de 15 min par lien), 5 inscriptions, 20 pages de paiement. Une bonne clé n'est jamais bloquée par les essais d'autrui sur les routes ordinaires.

## 3. Audit des routes

| Route | Constat | Correction |
| --- | --- | --- |
| `/api/file` | Avec le lien consultation, on pouvait ouvrir l'original d'une photo **masquée** ou dans la corbeille en connaissant son identifiant. | Refusé (404) pour le lien consultation. |
| `/api/meta` | L'index renvoyait le lieu GPS, l'appareil, etc. des photos masquées au lien consultation. | Filtré. |
| `/api/state?s=library` | Le lien consultation recevait la liste `hidden` (identifiants des photos masquées) et les albums complets. | Version filtrée sans les masqués. |
| `/api/export` | Le lien consultation pouvait exporter les originaux masqués. | Filtré. |
| `/api/comments` | Commentaires des photos masquées visibles, et commentaires possibles dessus. | Filtré / refusé. |
| `/api/share` (GET) | Le lien consultation listait les liens de transfert et d'albums famille **avec leurs URL**, dont ceux qui permettent d'**ajouter** des photos : élévation de privilège. | Réservé au titulaire. |
| `/api/shortcut` | Ami/abonné sur le stockage du site : URL d'envoi sans taille imposée, quota contournable. | Taille obligatoire et signée dans l'URL (les amis sur leur propre Backblaze ne sont pas concernés). |
| `/api/account` rotate, `/api/friends` link | L'ancien lien était coupé, mais pas les appareils déjà ouverts ni d'éventuelles passkeys. | Remise à zéro complète (voir §1). |
| `/api/signup`, `/api/checkout`, `/api/t` | Aucune limite par connexion. | Limites §2. |
| Toutes les routes protégées | Passent par `handler()` → `authOf()` : rôle admin/consultation vérifié, préfixe d'espace imposé côté serveur (`u/<uid>/`), identifiants validés par expressions régulières. | — |
| `/api/stripe-webhook` | Signature Stripe vérifiée sur le corps brut, tolérance de temps. | — |
| `/api/daily` | Sans `CRON_SECRET`, n'importe qui peut la lancer (au plus une fois par jour, sans effet nuisible). | Recommandé : définir `CRON_SECRET`. |
| `/api/upload`, `/api/t` (ajouts famille) | Les URL d'envoi des vignettes, aperçus et métadonnées n'imposent pas de taille (S3/R2 n'a pas de « taille maximale » dans une URL signée PUT). Un abonné pourrait dépasser son quota **une fois** pendant 12 h ; le quota est recalculé sur tout son espace à l'envoi suivant. | Risque résiduel accepté, à surveiller dans « Espace utilisé ». |
| Erreurs 500 | Le message d'erreur interne est renvoyé tel quel (utile au diagnostic, peut révéler un nom de bucket). | Inchangé (pas de secret dedans). |

**En-têtes** (`vercel.json`) : la CSP était déjà stricte (`script-src 'self'`, pas de script en ligne). Ajouts : `frame-src 'self'`, `script-src-attr 'none'`, `X-Permitted-Cross-Domain-Policies: none`, passkeys autorisées seulement sur le site lui-même (`Permissions-Policy publickey-credentials-*=(self)`) et interdites dans le décodeur HEIC isolé. `style-src 'unsafe-inline'` reste nécessaire (styles calculés en ligne) ; il ne permet pas d'exécuter de script.

## 4. Chiffrement de bout en bout des originaux : évaluation

**Idée** : l'appareil chiffre l'original (AES-256-GCM, par morceaux) avant l'envoi, avec une clé maîtresse que le serveur ne voit jamais (déverrouillée par passkey PRF ou phrase secrète). Ni Cloudflare, ni Backblaze, ni le propriétaire du site ne pourraient lire les originaux.

**Ce qui resterait compatible** : les vignettes et l'analyse IA sont déjà faites **sur l'appareil**, à partir du fichier avant envoi ; la copie de secours (rclone) copie des octets, chiffrés ou non.

**Ce qui casse ou se dégrade** :

1. **Raccourci iPhone** : il envoie le HEIC/ProRAW tel quel avec un simple PUT ; l'app Raccourcis ne sait pas chiffrer en AES-GCM. C'est pourtant le seul chemin qui garde les originaux iPhone (le sélecteur web convertit en JPEG). Les originaux iPhone resteraient donc **en clair**, ou il faudrait renoncer au Raccourci.
2. **Aperçus et métadonnées** : pour que la galerie reste rapide, vignettes (480 px), aperçus (2048 px) et `m/*.json` (dont la position GPS) restent lisibles. Chiffrer seulement l'original protège le fichier pleine résolution, mais l'essentiel de la photo et son lieu restent visibles par l'hébergeur : gain réel faible. Tout chiffrer oblige à déchiffrer chaque vignette dans le navigateur (plus de liens signés directs, plus de cache navigateur), sur ~3 000 lignes de code d'affichage.
3. **Vidéos** : la lecture en streaming (`<video src>` avec Range) ne marche plus ; il faut télécharger et déchiffrer toute la vidéo avant lecture, ou écrire un service worker de déchiffrement par plage.
4. **Liens de transfert et albums famille** : le destinataire doit recevoir la clé (dans le `#` du lien) ; les **ajouts de la famille** devraient être chiffrés pour le propriétaire (chiffrement à clé publique).
5. **Export intégral, doublons, vérification** : ils comparent l'empreinte MD5 (ETag) des originaux ; il faudrait stocker une empreinte du clair à part.
6. **Perte de la clé = perte des photos** : aucune récupération possible par le propriétaire du site. Pour un service grand public, c'est le premier motif de perte de données.

**Décision proposée** : ne pas l'activer dans cette version. Une version honnête doit tout chiffrer (originaux, aperçus, vignettes, métadonnées, vidéos), sans le Raccourci iPhone, avec une gestion de clé à toute épreuve : c'est un chantier à part (estimé à plusieurs jours, avec des tests sur iPhone réels). En attendant, la protection actuelle : bucket privé chiffré au repos (AES-256 chez Cloudflare/Backblaze), liens signés courts, et, pour les amis, leurs photos dans **leur propre** compte Backblaze.
