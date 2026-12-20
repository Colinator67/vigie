#!/usr/bin/env bash
# Installation de Vigie sur un PC Ubuntu (22.04 ou 24.04), en une commande :
#   bash installer.sh
# Ce que fait le script (il demande le mot de passe de l'utilisateur pour sudo) :
#   1. installe Docker, git, curl et python3 s'ils manquent ;
#   2. crée une clé de déploiement (lecture seule) pour télécharger Vigie depuis GitHub ;
#   3. télécharge Vigie dans ~/vigie (branche « stable ») et prépare le fichier .env ;
#   4. télécharge OrcaSlicer pour le trancheur ;
#   5. démarre Vigie, et programme la mise à jour automatique chaque nuit à 3 h.
# On peut le relancer sans risque : ce qui est déjà fait est sauté.
set -euo pipefail
DEPOT="${VIGIE_DEPOT:-Colinator67/vigie}"
BRANCHE="${VIGIE_BRANCHE:-stable}"
DOSSIER="${VIGIE_DOSSIER:-$HOME/vigie}"
CLE="$HOME/.ssh/vigie_deploiement"
HOTE="github-vigie"

etape() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
[ "$(id -u)" -ne 0 ] || { echo "Lance ce script avec ton utilisateur habituel, pas en root (sans sudo devant)."; exit 1; }
grep -qi ubuntu /etc/os-release 2>/dev/null || echo "Attention : ce script est prévu pour Ubuntu."

etape "1/5  Logiciels nécessaires"
manque=()
for p in git curl python3; do command -v "$p" >/dev/null || manque+=("$p"); done
command -v docker >/dev/null || manque+=(docker.io)
docker compose version >/dev/null 2>&1 || manque+=(docker-compose-v2)
if [ ${#manque[@]} -gt 0 ]; then
  sudo apt-get update
  sudo apt-get install -y "${manque[@]}" openssh-client
fi
sudo systemctl enable --now docker >/dev/null
SG=""
if ! id -nG | grep -qw docker; then
  sudo usermod -aG docker "$USER"
  SG="sg docker -c"      # le groupe docker n'est actif qu'à la prochaine connexion : on passe par sg en attendant
fi
dkr() { if [ -n "$SG" ]; then sg docker -c "$*"; else bash -c "$*"; fi; }
echo "ok"

etape "2/5  Accès au dépôt GitHub privé"
if [ -d "$DOSSIER/.git" ]; then
  echo "Vigie est déjà téléchargé dans $DOSSIER."
else
  mkdir -p "$HOME/.ssh"; chmod 700 "$HOME/.ssh"
  [ -f "$CLE" ] || ssh-keygen -q -t ed25519 -N "" -C "vigie-$(hostname)" -f "$CLE"
  if ! grep -q "^Host $HOTE\$" "$HOME/.ssh/config" 2>/dev/null; then
    printf '\nHost %s\n  HostName github.com\n  User git\n  IdentityFile %s\n  IdentitiesOnly yes\n' "$HOTE" "$CLE" >> "$HOME/.ssh/config"
    chmod 600 "$HOME/.ssh/config"
  fi
  ssh-keygen -F github.com >/dev/null 2>&1 || ssh-keyscan -t ed25519 github.com 2>/dev/null >> "$HOME/.ssh/known_hosts"
  until git ls-remote "git@$HOTE:$DEPOT.git" >/dev/null 2>&1; do
    echo
    echo "Envoie cette clé à la personne qui gère le dépôt Vigie (elle l'ajoute dans GitHub →"
    echo "Settings → Deploy keys → Add deploy key, SANS cocher « Allow write access ») :"
    echo; cat "$CLE.pub"; echo
    read -r -p "Appuie sur Entrée quand elle te dit que c'est fait (Ctrl+C pour arrêter)… " _
  done
  git clone -b "$BRANCHE" "git@$HOTE:$DEPOT.git" "$DOSSIER"
fi
cd "$DOSSIER"

etape "3/5  Réglages (.env)"
if [ ! -f .env ]; then
  cp .env.example .env
  read -r -p "Ton prénom (l'assistant t'appellera ainsi, Entrée pour passer) : " prenom || true
  [ -n "${prenom:-}" ] && sed -i "s/^VIGIE_PROPRIETAIRE=.*/VIGIE_PROPRIETAIRE=${prenom//\//}/" .env
  tz="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  [ -n "$tz" ] && sed -i "s#^TZ=.*#TZ=$tz#" .env
  chmod 600 .env
  echo "Fichier .env créé (modifiable plus tard : nano $DOSSIER/.env)."
else
  echo ".env existe déjà : gardé tel quel."
fi
mkdir -p data/assistant data/claude trancheur/data

etape "4/5  OrcaSlicer pour le trancheur"
scripts/installer-orca.sh

etape "5/5  Démarrage de Vigie et mises à jour automatiques"
dkr "cd '$DOSSIER' && docker compose up -d --build"
for f in vigie-maj.service vigie-maj.timer; do
  sed -e "s#__UTILISATEUR__#$USER#g" -e "s#__DOSSIER__#$DOSSIER#g" "scripts/systemd/$f" | sudo tee "/etc/systemd/system/$f" >/dev/null
done
sudo systemctl daemon-reload
sudo systemctl enable --now vigie-maj.timer >/dev/null

IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
cat <<FIN

Vigie est installé et démarré.
  • Ouvre http://${IP:-adresse-de-ce-pc} depuis ton téléphone ou ton PC (même réseau Wi-Fi) ;
    la première visite te fait créer le compte administrateur.
  • Ensuite, suis INSTALLATION.md : clé API pour les mises à jour, ajout des Bambu, connexion de l'assistant.
  • Mise à jour automatique : chaque nuit vers 3 h, seulement si rien n'imprime. Journal : ~/vigie-maj.log
FIN
[ -n "$SG" ] && echo "  • Déconnecte-toi puis reconnecte-toi une fois pour pouvoir taper les commandes docker sans sudo."
exit 0
