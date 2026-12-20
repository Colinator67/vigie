# Fonctions partagées par les scripts de Vigie (chargé par « source », ne pas lancer directement).
RACINE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JOURNAL="${VIGIE_JOURNAL:-$HOME/vigie-maj.log}"
PAUSE="$RACINE/.maj-en-pause"
PRECEDENTE="$RACINE/.version-precedente"

journal() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" | tee -a "$JOURNAL"; }

# Lit une valeur du fichier .env sans l'exécuter.
lire_env() {
  local cle="$1" defaut="${2:-}" v=""
  [ -f "$RACINE/.env" ] && v="$(grep -E "^${cle}=" "$RACINE/.env" | tail -n1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//')"
  echo "${v:-$defaut}"
}

dc() { (cd "$RACINE" && docker compose "$@"); }

# Renvoie 0 si on peut redémarrer Vigie sans gêner une impression, 1 sinon (raison dans le journal).
atelier_au_repos() {
  if [ -z "$(dc ps --status running -q vigie 2>/dev/null)" ]; then
    journal "Vigie ne tourne pas : rien à interrompre."; return 0
  fi
  local cle; cle="$(lire_env VIGIE_API_KEY)"
  if [ -z "$cle" ]; then
    journal "Pas de clé API dans .env (VIGIE_API_KEY) : impossible de vérifier les imprimantes, mise à jour reportée."; return 1
  fi
  local rep
  if ! rep="$(curl -fsS -m 15 -H "X-Api-Key: $cle" http://127.0.0.1/api/printers)"; then
    journal "Vigie ne répond pas à /api/printers (clé API refusée ?) : mise à jour reportée."; return 1
  fi
  local occupees
  occupees="$(printf '%s' "$rep" | python3 -c '
import json, sys
d = json.load(sys.stdin)
for p in d.get("printers", []):
    if p.get("status") in ("printing", "paused") or p.get("run"):
        print("%s (%s)" % (p.get("name"), p.get("status") or "lancement"))
')" || { journal "Réponse de Vigie illisible : mise à jour reportée."; return 1; }
  if [ -n "$occupees" ]; then
    journal "Imprimante(s) occupée(s) : $(echo "$occupees" | paste -sd ', ') ; mise à jour reportée à la nuit prochaine."; return 1
  fi
  return 0
}

# Reconstruit et relance les conteneurs (Vigie, caméras, trancheur, assistant).
relancer() {
  dc up -d --build --remove-orphans && docker image prune -f >/dev/null 2>&1 || true
}
