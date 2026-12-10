#!/usr/bin/env bash
# Vérifie verify-restore.sh sans aucun compte : stockage principal et copie chiffrée simulés par des dossiers.
# Lancé par GitHub Actions (tests.yml). Il faut rclone et jq.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
mkdir -p "$t/src/o/20240101-120000_aaaaaaaaaaaaaaaa" "$t/src/o/20240102-120000_bbbbbbbbbbbbbbbb" "$t/src/t" "$t/src/state" "$t/backup"
head -c 300000 /dev/urandom > "$t/src/o/20240101-120000_aaaaaaaaaaaaaaaa/IMG_1.HEIC"
head -c 2000000 /dev/urandom > "$t/src/o/20240102-120000_bbbbbbbbbbbbbbbb/VID_2.MOV"
head -c 5000 /dev/urandom > "$t/src/t/20240101-120000_aaaaaaaaaaaaaaaa.jpg"
echo '{}' > "$t/src/state/library.json"
find "$t/src" -type f -exec touch -d '3 days ago' {} +
export RCLONE_CONFIG_SAFE_TYPE=crypt RCLONE_CONFIG_SAFE_REMOTE="$t/backup"
RCLONE_CONFIG_SAFE_PASSWORD=$(rclone obscure 'phrase de test'); export RCLONE_CONFIG_SAFE_PASSWORD
RCLONE_CONFIG_SAFE_PASSWORD2=$(rclone obscure 'sel de test'); export RCLONE_CONFIG_SAFE_PASSWORD2
rclone sync "$t/src" safe: -q
export SRC="$t/src" SAFE="safe:" SAMPLE=5 OUT="$t/out.json"

echo "--- copie intacte : doit réussir"
"$here/verify-restore.sh"
jq -e '.ok == true and .files == 4 and .sample == 2' "$t/out.json"

echo "--- un fichier tout juste ajouté (pas encore copié) : ignoré"
head -c 1000 /dev/urandom > "$t/src/t/20240103-120000_cccccccccccccccc.jpg"
"$here/verify-restore.sh"

echo "--- un octet abîmé dans la copie chiffrée : doit échouer"
f=$(find "$t/backup" -type f -size +1000k | head -1)
cp "$f" "$t/saved"
printf '\x00' | dd of="$f" bs=1 seek=5000 count=1 conv=notrunc status=none
if "$here/verify-restore.sh"; then echo "ÉCHEC : la copie abîmée n'a pas été vue"; exit 1; fi
jq -e '.ok == false' "$t/out.json"
cp "$t/saved" "$f"

echo "--- un original absent de la copie : doit échouer"
rm "$f"
if "$here/verify-restore.sh"; then echo "ÉCHEC : le fichier manquant n'a pas été vu"; exit 1; fi
echo "Test de restauration : OK"
