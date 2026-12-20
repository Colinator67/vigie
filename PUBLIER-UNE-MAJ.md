# Publier une mise à jour de Vigie (pour Colin)

Deux branches :

| Branche | Rôle |
|---|---|
| `main` | le travail en cours : on y commite librement |
| `stable` | ce que reçoivent les Vigie installés : **chaque nuit à 3 h**, ils prennent la dernière version de `stable`, seulement si rien n'imprime |

Rien ne part chez les autres tant que tu n'as pas poussé sur `stable`.

## Le cycle normal

```bash
git switch main
# … modifications …
git add -A && git commit -m "Ce que ça change, en une phrase"
git push origin main            # sauvegarde sur GitHub, ne déclenche aucune mise à jour
```

Avant de publier :

1. **Teste** sur ton Vigie, ou sur un Vigie d'essai : `docker compose up -d --build`, puis vérifie l'écran
   modifié, les imprimantes et la file. Lance les tests : `python -m pytest tests`.
2. Vérifie qu'aucun secret n'est entré dans le dépôt :

   ```bash
   git grep -nE '192\.168\.|ntfy\.sh/|cle-api|jeton"\s*:' -- ':!*.md'
   ```

   Ne commite jamais `data/`, `.env`, `assistant/cleudes.json` ni les clés : le `.gitignore` les bloque déjà.
3. **Base de données** : si tu ajoutes une colonne ou une table, fais-le de façon compatible (`ALTER TABLE … ADD COLUMN`
   avec une valeur par défaut, `CREATE TABLE IF NOT EXISTS`). Les Vigie installés gardent leur base, et un retour
   arrière (`revenir.sh`) doit pouvoir relire une base déjà migrée.

Puis **publie** :

```bash
git push origin main:stable
git tag v2.0.1 && git push origin v2.0.1      # facultatif : repère la version
```

Les Vigie installés se mettent à jour la nuit suivante. Ton ami peut aussi lancer `scripts/mise-a-jour.sh` pour
l'avoir tout de suite.

## Si une version publiée pose problème

- **Ne réécris pas** `stable` (pas de `push --force`). Les Vigie installés refusent une branche qui recule, et
  leurs mises à jour automatiques s'arrêteraient.
- Corrige, ou annule le commit fautif sur `main` (`git revert <commit>`), puis republie avec
  `git push origin main:stable`.
- En attendant, ton ami peut revenir en arrière tout de suite : `scripts/revenir.sh precedente`. Cela met ses mises à
  jour en pause. Il les relance avec `scripts/revenir.sh --reprendre` quand ta correction est publiée.

## Donner accès à une nouvelle personne

`scripts/installer.sh` lui affiche une clé `ssh-ed25519 …`. Ajoute-la sur GitHub dans le dépôt :
**Settings → Deploy keys → Add deploy key**, avec un titre (par ex. son prénom), **sans** cocher « Allow write access ».
Elle peut alors télécharger Vigie, mais rien modifier. Pour lui retirer l'accès, supprime la clé.

Le script se donne seul : envoie-lui le fichier `scripts/installer.sh` (par message ou sur une clé USB).

## Ce qui est propre à chaque installation (jamais dans le dépôt)

`.env` (voir `.env.example`), `data/` (base, fichiers, certificats des imprimantes virtuelles, connexion Claude de
l'assistant, historique), `trancheur/orca` (téléchargé par `scripts/installer-orca.sh`) et `trancheur/data`.
