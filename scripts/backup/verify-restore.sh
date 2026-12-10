#!/usr/bin/env bash
# Test de restauration de la copie de secours chiffrée (voir docs/RESTAURATION.md).
#  1. cryptcheck : CHAQUE fichier du stockage principal existe dans la copie chiffrée, avec la même empreinte
#     (rclone rechiffre le fichier d'origine avec le même « nonce » et compare : rien n'est téléchargé de la copie) ;
#  2. vraie restauration d'un échantillon d'originaux tirés au hasard : déchiffrés depuis la copie, puis
#     comparés octet pour octet au stockage principal.
# Les fichiers modifiés depuis moins de MIN_AGE (pas encore copiés cette nuit) sont ignorés.
#
# Variables : SRC (ex. r2:photos), SAFE (ex. safe:), SAMPLE (25), MIN_AGE (26h), OUT (compte rendu JSON).
# Les « remotes » rclone (r2, safe…) sont décrits par des variables RCLONE_CONFIG_* (comme dans backup.yml).
set -uo pipefail
SRC=${SRC:?SRC manquant} SAFE=${SAFE:?SAFE manquant}
SAMPLE=${SAMPLE:-25} MIN_AGE=${MIN_AGE:-26h} OUT=${OUT:-/tmp/restore.json}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { jq -n --arg error "$1" --argjson files "${files:-0}" --argjson sample "${got:-0}" '{ok:false, error:$error, files:$files, sample:$sample}' > "$OUT"; echo "::error::$1"; exit 1; }

echo "== 1. Empreintes : stockage principal → copie chiffrée"
if ! rclone cryptcheck "$SRC" "$SAFE" --one-way --min-age "$MIN_AGE" --fast-list --checkers 16 \
     --combined "$work/combined.txt" 2> "$work/cryptcheck.log"; then
  tail -20 "$work/cryptcheck.log"
  missing=$(grep -c '^+ ' "$work/combined.txt" || true)
  differ=$(grep -c '^\* ' "$work/combined.txt" || true)
  files=$(grep -c '^= ' "$work/combined.txt" || true)
  fail "copie incomplète ou abîmée : $missing fichier(s) absent(s), $differ différent(s) sur $((files + missing + differ))"
fi
files=$(grep -c '^= ' "$work/combined.txt" || true)
echo "$files fichiers identiques dans la copie"

echo "== 2. Restauration réelle d'un échantillon d'originaux"
rclone lsf "$SRC/o" -R --files-only --min-age "$MIN_AGE" --fast-list > "$work/all.txt" || fail "liste des originaux impossible"
shuf -n "$SAMPLE" "$work/all.txt" > "$work/sample.txt" || true
got=$(wc -l < "$work/sample.txt" | tr -d ' ')
bytes=0
if [ "$got" -gt 0 ]; then
  rclone copy "$SAFE/o" "$work/restored" --files-from "$work/sample.txt" --no-traverse 2> "$work/copy.log" \
    || { tail -20 "$work/copy.log"; fail "déchiffrement / téléchargement depuis la copie impossible"; }
  rclone check "$work/restored" "$SRC/o" --files-from "$work/sample.txt" --one-way --download 2> "$work/check.log" \
    || { tail -20 "$work/check.log"; fail "un original restauré n'est pas identique à celui du stockage"; }
  bytes=$(du -sb "$work/restored" | cut -f1)
fi
echo "$got originaux restaurés et identiques octet pour octet ($bytes octets)"
jq -n --argjson files "$files" --argjson sample "$got" --argjson bytes "$bytes" '{ok:true, files:$files, sample:$sample, bytes:$bytes}' > "$OUT"
