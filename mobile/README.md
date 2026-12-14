# Appli mobile Photo + (iPhone et Android)

Une vraie appli qui **sauvegarde toute seule la pellicule** vers ton espace Photo +, en **qualité originale** :

- **iPhone** : HEIC/JPEG/RAW d’origine (octet pour octet, lieu GPS compris), vidéos HEVC/4K d’origine, **Live Photos** (la photo + sa vidéo .MOV, réunies par le site avec le bouton LIVE), originaux restés sur iCloud téléchargés au passage.
- **Android** : JPEG/HEIC d’origine (lieu GPS gardé grâce à l’autorisation « position des médias »), vidéos, **photos animées** Google/Samsung (la vidéo collée au JPEG est aussi extraite pour la lecture, l’original n’est pas modifié).
- **Jamais deux fois** : l’appli retient ce qu’elle a envoyé, et le site répond « déjà là » pour un fichier déjà présent (même nom, même date, même taille), y compris s’il a été envoyé par le site ou le Raccourci.
- **Wi-Fi uniquement** (activé par défaut), vidéos oui/non, « toute la pellicule » ou « à partir d’une date », seulement l’appareil photo (Android).
- **Progression** : anneau « x sur y », fichier en cours, erreurs, et notification pendant l’envoi sur Android.
- Vignette, aperçu et informations (appareil, objectif, ISO, lieu…) sont préparés par le téléphone : les photos apparaissent tout de suite sur le site, sans « Préparation des aperçus ».
- « Ouvrir ma photothèque » affiche le site dans l’appli (menu ⋯ → *Sauvegarde de l’appli* pour revenir).

## Import rapide de toute la photothèque

Pour le premier import (des milliers de photos) :

- **Vérification par lots** : l’appli demande au site, 24 (Android) ou 40 (iPhone) éléments à la fois, ce qui est déjà en ligne. Ce qui y est déjà (envoyé par le site, le Raccourci ou une autre appli) est coché en une seconde, sans rien relire ni renvoyer.
- **Plusieurs envois à la fois** : 3 en parallèle sur Android (2 en données mobiles) ; sur iPhone, 3 éléments préparés en même temps et jusqu’à 8 confiés à iOS, qui les envoie en parallèle.
- **Reprise après coupure** : au-delà de 48 Mo (vidéos), envoi en morceaux de 16 Mo, comme sur le site. Réseau coupé, appli fermée, téléphone redémarré : seuls les morceaux manquants repartent (l’envoi inachevé reste valable ~7 jours).
- **Progression claire** : x sur y, vitesse (Mo/s), temps restant, Go restants, fichiers en cours ; sur Android la notification affiche aussi « x sur y · Mo/s ».
- **Écran allumé pendant l’import** (activé par défaut) : appli au premier plan = aucune limite du système, c’est le plus rapide, surtout sur iPhone. Conseil : téléphone branché, en Wi-Fi.

## Comment ça marche

`www/` est l’écran de l’appli (HTML/JS sans outil de build). Le travail est fait en natif par le plugin local `plugins/photo-backup/` :

| | iPhone (Swift) | Android (Java) |
|---|---|---|
| Lecture des originaux | `PHAssetResourceManager` (avec téléchargement iCloud) | `MediaStore` + `setRequireOriginal` |
| Envoi | liens signés de `/api/upload`, originaux par une **session d’envoi en arrière-plan** iOS (continue après avoir quitté l’appli) | liens signés de `/api/upload`, envoi en flux |
| Arrière-plan | à l’ouverture, nouvelles photos pendant que l’appli est ouverte, `BGProcessingTask` (souvent la nuit en charge), `BGAppRefreshTask` | WorkManager : dès qu’une photo est prise (déclencheur sur la pellicule), toutes les heures, Wi-Fi seulement si choisi, batterie pas faible |

Aucune modification du serveur n’est nécessaire : l’appli utilise les mêmes routes que le site (`/api/upload`) et le même lien secret. Ça marche aussi pour les espaces des amis (Backblaze) et des abonnés.

**Limite d’iOS** : Apple ne laisse aucune appli tourner en permanence en arrière-plan (Google Photos et iCloud mis à part pour ce dernier). Les envois commencés continuent seuls ; les nouvelles photos partent à l’ouverture de l’appli, et quand iOS accorde du temps (souvent la nuit, iPhone en charge et en Wi-Fi). Laisser *Réglages → Général → Actualisation en arrière-plan* activé pour Photo +.

## Installer pour tester

Chaque modification du dossier `mobile/` lance le workflow GitHub **« Appli mobile »** (onglet Actions, ou « Run workflow » à la main). Les fichiers sont joints à la pré-version **[appli-test](https://github.com/Yessine392/photo-plus/releases/tag/appli-test)** :

### Android : `photo-plus.apk`
1. Sur le téléphone, ouvre la page *appli-test* (connecté à GitHub) et télécharge `photo-plus.apk`.
2. Ouvre le fichier ; Android demande d’autoriser l’installation depuis le navigateur : accepte.
3. Ouvre Photo +, colle ton lien secret (sur le site : ⋯ → *Copier le lien secret*) ou, depuis le site ouvert sur ce téléphone, ⋯ → *Appli mobile* → *Connecter l’appli*.
4. Autorise l’accès à **toutes** les photos et vidéos, puis la notification.

Les APK de test sont signés avec la clé de test du dépôt (`android/app/test-signing.keystore`, mot de passe public `android`) : chaque nouvelle version s’installe par-dessus la précédente.

### iPhone : `photo-plus-non-signe.ipa`
Apple n’autorise l’installation que d’applis signées. Trois façons :
- **Gratuit, sans Mac** : [Sideloadly](https://sideloadly.io) ou [AltStore](https://altstore.io) sur un ordinateur, avec ton identifiant Apple : ils signent le `.ipa` et l’installent par câble. Avec un compte gratuit, l’appli doit être re-signée tous les 7 jours (AltStore le fait tout seul en Wi-Fi). Activer le *Mode développeur* de l’iPhone (Réglages → Confidentialité et sécurité). Les tâches de fond peuvent être limitées avec un compte gratuit.
- **Avec un Mac** : `cd mobile && npm install && npm run ios`, puis dans Xcode : cible *App* → *Signing & Capabilities* → ton équipe → ▶︎ sur l’iPhone branché.
- **TestFlight** (recommandé dès qu’il y a un compte développeur, voir plus bas) : installation en un clic, mises à jour automatiques, valable 90 jours par build.

## Publier dans les stores (ce que toi seul peux faire)

### Google Play
1. Créer un compte **Google Play Console** (25 $ une fois, pièce d’identité ; pour un compte personnel récent, Google impose un test fermé avec 12 testeurs pendant 14 jours avant la mise en production).
2. Créer une **clé d’envoi** (jamais la clé de test) :
   `keytool -genkeypair -keystore photoplus-upload.keystore -alias photoplus -keyalg RSA -keysize 4096 -validity 36500`
   et la garder précieusement (gestionnaire de mots de passe).
3. Dans GitHub → Settings → Secrets → Actions : `ANDROID_KEYSTORE_B64` (= `base64 -w0 photoplus-upload.keystore`) et `ANDROID_KEYSTORE_PASSWORD`. Le workflow signe alors avec cette clé.
4. Pour le Play Store il faut un **AAB** : `cd mobile/android && ./gradlew bundleRelease`. Activer *Play App Signing*.
5. Fiche : description, captures, **politique de confidentialité** (`https://photo-plus-livid.vercel.app/confidentialite.html`), formulaire *Sécurité des données* (photos envoyées vers le stockage de l’utilisateur, chiffrées en transit), et justification de l’accès complet aux photos (appli de sauvegarde : c’est un cas accepté par Google).

### App Store
1. S’inscrire au **Apple Developer Program** (99 $/an, vérification d’identité ; en entreprise il faut un numéro D-U-N-S).
2. Sur un Mac avec Xcode : ouvrir `mobile/ios/App/App.xcodeproj`, choisir l’équipe, garder l’identifiant `app.photoplus.mobile` (ou le changer s’il est pris), *Product → Archive → Distribute → App Store Connect*.
3. Dans App Store Connect : fiche, captures, politique de confidentialité, « Données collectées : photos (non liées à l’identité, pour le fonctionnement de l’appli) ». Pas de chiffrement propriétaire (`ITSAppUsesNonExemptEncryption = NO` déjà réglé).
4. TestFlight pour essayer, puis soumission. Sans Mac, on peut faire signer et envoyer par GitHub Actions avec une clé API App Store Connect (à ajouter plus tard si besoin).

## Développer

```sh
cd mobile
npm install
npm run build        # copie le moteur Capacitor dans www/ puis cap sync
npm run android      # ouvre Android Studio
npm run ios          # ouvre Xcode (Mac)
```

Node 24 ou plus. Capacitor 9, Android 10 (API 29) minimum, iOS 16 minimum. L’adresse du site autorisée dans l’appli est dans `capacitor.config.json` (`server.allowNavigation`) : à changer si le site change d’adresse.
