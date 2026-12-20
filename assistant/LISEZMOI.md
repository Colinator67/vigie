# Assistant de Vigie 2.0

L'assistant passe par ton compte Claude (abonnement), sans clé API :
un petit service, `pont.mjs`, lance la CLI Claude Code (`claude -p`) sur le serveur. Il ne reçoit
que l'état de l'atelier (machines, file) et n'a aucun outil : il ne peut rien lancer ni modifier.

## Mise en route avec Docker (installation par `scripts/installer.sh`)

Le pont tourne dans le conteneur `vigie-assistant` (port 8791), lancé par `docker compose` avec le reste de Vigie.
Ses données sont dans `data/assistant/` et la connexion Claude dans `data/claude/` (jamais dans le dépôt).

Connecter **ton** compte Claude (abonnement Pro ou Max), une seule fois :

```bash
cd ~/vigie
docker compose exec -it assistant claude
```

puis tape `/login`, choisis « Claude account with subscription », ouvre le lien affiché sur ton PC ou ton téléphone,
connecte-toi et colle le code. Quitte avec `/exit`, puis `docker compose restart assistant`.

Variables (fichier `.env`) : `VIGIE_PROPRIETAIRE` (ton prénom), `CLAUDE_MODEL`, `VIGIE_API_KEY`.
Si l'assistant répond « pas connecté », refais le `/login`.

## Mise en route sans Docker (ancienne méthode)

`npm install -g --prefix ~/.local @anthropic-ai/claude-code`, `~/.local/bin/claude` puis `/login`, et
`nohup node pont.mjs > pont.log 2>&1 &` dans ce dossier. Les données restent alors à côté de `pont.mjs`.

## Vérification du plateau par la caméra

Le pont prend aussi une photo de la caméra et la fait regarder par Claude, pour dire si le plateau
est libre. Le verdict s'affiche sur la ligne « Vider le plateau » dans À faire, avec la photo.

- Quand : sur le bouton « Vérifier le plateau », et tout seul quand une impression se termine alors
  qu'une autre attend dans la file (si une page Vigie est ouverte).
- Jamais pendant une impression : la photo n'aurait pas de sens.
- Un « libre » avec une confiance sous 0,7 est affiché comme « la caméra ne permet pas de conclure ».
- Si la pièce est encore là ou si la caméra ne permet pas de conclure, Vigie demande une confirmation
  de plus avant de valider. La vérification ne lance jamais une impression d'elle-même.
- Les photos sont rangées dans `photos-plateau/<date>/` et effacées au bout de 7 jours.

### Facultatif : vérification sans page ouverte, et « Lancer seul »

Pour que le pont vérifie aussi quand aucune page Vigie n'est ouverte, il lui faut une clé API Vigie :
crée-la dans Vigie (Réglages → Clés API) et mets-la dans `.env` (`VIGIE_API_KEY=`), puis `docker compose up -d assistant`
(sans Docker : colle-la seule dans `cle-api.txt` à côté de `pont.mjs`).

Le réglage « Lancer seul quand Claude voit le plateau libre » (menu d'affichage) est désactivé par
défaut. Il n'agit que s'il est coché, avec une clé API, et pour un verdict « libre » sûr à 85 % ou plus.

## Pièces jointes dans l'assistant

- On peut joindre des images (PNG, JPG), des modèles (STL, 3MF, STEP) et des G-code : trombone, glisser-déposer
  sur la fenêtre quand l'assistant est ouvert, ou coller une image. 200 Mo au plus par fichier, six par message.
- Claude reçoit les images telles quelles et un résumé lu par le pont pour les autres : dimensions et nombre de triangles
  d'un STL, réglages, durée, poids et miniature d'un 3MF, réglages d'un G-code, nom et solides d'un STEP.
  Il n'a toujours aucun outil : il ne lit rien d'autre sur le serveur.
- L'assistant peut joindre à sa réponse une photo prise à l'instant par une caméra, un fichier de la bibliothèque de
  Vigie (miniature et téléchargement) ou renvoyer une pièce jointe de la discussion. Il écrit une balise
  ([[photo:2]], [[fichier:113]], [[joint:…]]) que le pont résout lui-même, avec la session de la personne.
- Les fichiers échangés sont rangés dans `echanges/<date>/` et effacés au bout de 30 jours.

## Modélisation dans ClEudes depuis l'assistant

- Quand on demande de modéliser une pièce, l'assistant (qui n'a toujours aucun outil) écrit une proposition :
  nom, description complète pour la CAO, image jointe facultative. Vigie l'affiche comme une carte
  « Modélisation ClEudes » avec le bouton « Envoyer à ClEudes ». Rien ne part sans ce clic.
- Après le clic, le pont envoie la demande à la boîte de réception de ClEudes sur le PC, suit l'avancement toutes
  les 5 s, puis récupère l'aperçu et les fichiers (STL, 3MF, STEP) dans `echanges/`. La carte propose alors
  « Ajouter à la file », qui ouvre le panneau d'ajout habituel (la validation reste obligatoire).
- Pour relier ClEudes : activer la boîte de réception Vigie dans ClEudes (port 8767), autoriser ce port dans le
  pare-feu Windows du PC pour le réseau local, puis créer `data/assistant/cleudes.json` (sans Docker : `assistant/cleudes.json`) :
  `{"url": "http://<IP du PC>:8767", "jeton": "<jeton affiché par ClEudes>"}` et relancer le pont.
  Sans ce fichier, la carte répond « ClEudes n'est pas encore relié à Vigie ».
