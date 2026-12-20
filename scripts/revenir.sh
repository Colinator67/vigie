#!/usr/bin/env bash
# Revenir à une version précédente de Vigie, et mettre les mises à jour automatiques en pause.
#   scripts/revenir.sh                 liste les dernières versions
#   scripts/revenir.sh precedente      revient à la version d'avant la dernière mise à jour
#   scripts/revenir.sh <commit>        revient à cette version (ex. 3f2a1bc)
#   scripts/revenir.sh --reprendre     relance les mises à jour automatiques (la nuit suivante)
# Les données (data/, .env) ne sont pas touchées. Attention : une très vieille version peut ne pas
# relire une base modifiée par une version plus récente ; reviens de préférence à la version précédente.
set -uo pipefail
source "$(dirname "$0")/commun.sh"

main() {
  cd "$RACINE"
  case "${1:-}" in
    "")
      echo "Version installée : $(git log -1 --format='%h  %ad  %s' --date=short HEAD)"
      [ -f "$PRECEDENTE" ] && echo "Version précédente : $(git log -1 --format='%h  %ad  %s' --date=short "$(cat "$PRECEDENTE")" 2>/dev/null)"
      [ -f "$PAUSE" ] && echo "Mises à jour automatiques : EN PAUSE ($(cat "$PAUSE"))"
      echo; echo "Dernières versions :"; git log -15 --format='  %h  %ad  %s' --date=short
      exit 0 ;;
    --reprendre)
      rm -f "$PAUSE"; journal "Mises à jour automatiques reprises."; exit 0 ;;
  esac
  local cible="$1"
  [ "$cible" = "precedente" ] && { [ -f "$PRECEDENTE" ] || { echo "Aucune version précédente connue."; exit 1; }; cible="$(cat "$PRECEDENTE")"; }
  git rev-parse -q --verify "$cible^{commit}" >/dev/null || { echo "Version inconnue : $cible"; exit 1; }
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "Des fichiers de Vigie ont été modifiés à la main : rien n'est fait."; exit 1
  fi
  atelier_au_repos || { echo "Une imprimante travaille : réessaie quand elle aura fini."; exit 1; }
  local avant; avant="$(git rev-parse HEAD)"
  echo "$avant" > "$PRECEDENTE"
  git reset -q --hard "$cible"
  echo "retour à ${cible:0:7} le $(date '+%d/%m/%Y %H:%M')" > "$PAUSE"
  if relancer >>"$JOURNAL" 2>&1; then
    journal "Retour à la version $(git log -1 --format='%h %s' HEAD) (avant : ${avant:0:7}). Mises à jour en pause : scripts/revenir.sh --reprendre"
  else
    journal "La version ${cible:0:7} ne redémarre pas : voir « docker compose logs »."; exit 1
  fi
}
main "$@"; exit $?
