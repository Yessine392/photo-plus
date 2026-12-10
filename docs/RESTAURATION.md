# Restaurer ses photos depuis la copie de secours

Chaque nuit, `.github/workflows/backup.yml` copie **tout** le stockage Cloudflare R2 chez **Backblaze B2**, chiffré
(contenu et noms de fichiers illisibles chez Backblaze). Backblaze garde en plus les versions effacées ou remplacées
pendant 30 jours.

## Ce qui est vérifié tout seul

| Quand | Quoi | Où voir le résultat |
| --- | --- | --- |
| Chaque nuit | La copie part chez Backblaze | Menu ⋯ → Copie de secours (voyant vert/rouge) |
| Chaque dimanche | **Test de restauration** (`restore-check.yml`) : chaque fichier de R2 est dans la copie avec la même empreinte, et 25 originaux tirés au hasard sont vraiment restaurés, déchiffrés et comparés octet pour octet | Même écran, ligne « Test de restauration » |
| Chaque lundi | **Contrôle d'intégrité** : chaque original a sa vignette et ses métadonnées, sa taille et son empreinte MD5 sont celles prises par le téléphone à l'envoi | Menu ⋯ → Vérifier mon installation → Intégrité des fichiers |

En cas d'échec, une notification arrive sur le téléphone (si les notifications sont activées).

## Restaurer pour de vrai

### Avec GitHub (le plus simple, rien à installer)

1. Dans Cloudflare → R2, crée un **nouveau** bucket vide (ex. `photos-restaure`). Ne restaure pas par-dessus le bucket abîmé : on garde ainsi les deux.
2. Toujours dans R2 → *Manage API tokens*, crée un jeton **Object Read & Write** limité à ce nouveau bucket.
3. Dans GitHub → dépôt `photo-plus` → Settings → Secrets and variables → Actions, ajoute `RESTORE_R2_ACCESS_KEY_ID` et `RESTORE_R2_SECRET_ACCESS_KEY` (valeurs du jeton).
4. GitHub → Actions → **Restaurer la copie de secours** → *Run workflow* :
   - `cible` : `photos-restaure`
   - `dossier` : vide pour tout, `o/` pour seulement les originaux
   - `date` : vide pour la dernière copie, ou `AAAA-MM-JJ` pour retrouver la photothèque telle qu'elle était ce jour-là (30 derniers jours, utile après une suppression par erreur)
   - `confirmation` : `RESTAURER`
5. À la fin, le résumé du workflow indique le nombre de fichiers restaurés ; chacun a été comparé à la copie.
6. Dans Vercel → Settings → Environment Variables, remplace `R2_BUCKET` par `photos-restaure`, redéploie, et ajoute l'adresse du site dans les règles CORS du nouveau bucket (voir le README).
7. Supprime ensuite le jeton d'écriture de l'étape 2 et les deux secrets `RESTORE_*`.

### Sur son ordinateur (sans GitHub)

Installe [rclone](https://rclone.org/downloads/), puis dans un terminal :

```bash
export RCLONE_CONFIG_B2_TYPE=b2 RCLONE_CONFIG_B2_ACCOUNT='<keyID Backblaze>' RCLONE_CONFIG_B2_KEY='<applicationKey>'
export RCLONE_CONFIG_SAFE_TYPE=crypt RCLONE_CONFIG_SAFE_REMOTE='b2:<bucket Backblaze>/photo-plus'
export RCLONE_CONFIG_SAFE_PASSWORD="$(rclone obscure '<BACKUP_PASSWORD>')"
export RCLONE_CONFIG_SAFE_PASSWORD2="$(rclone obscure '<BACKUP_SALT>')"
rclone copy safe:o ./mes-photos --progress        # tous les originaux, rangés par élément
rclone check safe:o ./mes-photos --one-way --download   # vérifie chaque fichier
```

Ajoute `--b2-version-at 2026-12-01T23:59:59Z` pour l'état d'un jour donné.

**Sans `BACKUP_PASSWORD` et `BACKUP_SALT`, la copie est illisible, pour toujours.** Garde-les dans un gestionnaire de mots de passe, en dehors de GitHub.
