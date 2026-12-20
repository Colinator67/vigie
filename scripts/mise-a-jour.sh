#!/usr/bin/env bash
# Mise à jour automatique de Vigie (lancée chaque nuit à 3 h par vigie-maj.timer, ou à la main).
#  1. regarde s'il y a une nouvelle version sur la branche « stable » ; sinon, s'arrête ;
#  2. vérifie qu'aucune imprimante n'imprime ni n'est en pause ; sinon, s'arrête (nouvel essai la nuit suivante) ;
#  3. installe la nouvelle version et relance Vigie. En cas d'échec, remet la version d'avant.
# Les données (dossier data/, fichier .env) ne sont jamais touchées. Journal : ~/vigie-maj.log
#   scripts/mise-a-jour.sh             mise à jour si possible
#   scripts/mise-a-jour.sh --verifier  dit seulement s'il y a une nouvelle version
set -uo pipefail
source "$(dirname "$0")/commun.sh"

main() {
  exec 9>"$RACINE/.maj.lock"
  flock -n 9 || { journal "Une mise à jour est déjà en cours."; exit 0; }
  cd "$RACINE"
  if [ -f "$PAUSE" ]; then
    journal "Mises à jour en pause ($(cat "$PAUSE")). Pour reprendre : scripts/revenir.sh --reprendre"; exit 0
  fi
  local branche; branche="$(lire_env VIGIE_BRANCHE stable)"
  if ! git fetch -q origin "$branche"; then
    journal "Impossible de joindre GitHub (réseau ou clé de déploiement) : rien n'est changé."; exit 1
  fi
  local avant apres
  avant="$(git rev-parse HEAD)"; apres="$(git rev-parse "origin/$branche")"
  if [ "$avant" = "$apres" ]; then
    journal "Déjà à jour ($(git log -1 --format='%h %s' HEAD))."; exit 0
  fi
  if ! git merge-base --is-ancestor "$avant" "$apres"; then
    journal "La version installée n'est pas une version antérieure de « $branche » (retour arrière ou modification locale) : mise à jour automatique arrêtée."; exit 1
  fi
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    journal "Des fichiers de Vigie ont été modifiés à la main ($(git status --porcelain --untracked-files=no | wc -l)) : mise à jour arrêtée pour ne rien écraser."; exit 1
  fi
  journal "Nouvelle version disponible : $(git log -1 --format='%h %s' "$apres") ($(git rev-list --count "$avant..$apres") changement(s))."
  [ "${1:-}" = "--verifier" ] && exit 0
  atelier_au_repos || exit 0

  echo "$avant" > "$PRECEDENTE"
  git merge -q --ff-only "$apres" || { journal "Échec de git merge : rien n'est changé."; exit 1; }
  if relancer >>"$JOURNAL" 2>&1; then
    journal "Vigie mise à jour : $(git log -1 --format='%h %s' HEAD). Version précédente : ${avant:0:7}."
  else
    journal "ÉCHEC de la reconstruction : retour à la version ${avant:0:7}."
    git reset -q --hard "$avant"
    relancer >>"$JOURNAL" 2>&1 || journal "La version précédente ne redémarre pas non plus : voir « docker compose logs »."
    exit 1
  fi
}
main "$@"; exit $?
