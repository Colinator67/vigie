# Trancheur de Vigie : contrat entre le service et la page

Service : conteneur `vigie-trancheur` (service `trancheur` de docker-compose.yml, réseau host), port **8792**,
source dans `trancheur/app/service.py`, OrcaSlicer 2.4.2 dans `trancheur/orca` (téléchargé par `scripts/installer-orca.sh`).
Côté page : `const TR = \`${location.protocol}//${location.hostname}:8792\`` ; toutes les requêtes avec
`credentials: "include"` (le service vérifie le cookie de session auprès de Vigie, comme le pont 8791).
Erreurs : statut HTTP ≠ 2xx et `{"detail": "message en français"}`.

Imprimantes : toutes les Bambu Lab des profils « BBL » d'Orca (modèle Vigie → « Bambu Lab <modèle> <buse> nozzle »,
buse lue sur l'imprimante ou forcée par `data/machines.json` : `{"<id>": {"buse": 0.6, "plateau": "Cool Plate"}}`),
plus la Snapmaker U1 et la WonderMaker ZR Ultra. Plateau par défaut : `VIGIE_PLAQUE_DEFAUT` ou `{"defaut": {"plateau": …}}`.

## GET /trancheur
```json
{ "dispo": true, "version_orca": "2.4.2",
  "imprimantes": [ { "id": 3, "nom": "Snapmaker U1", "machine": "Snapmaker U1 (0.4 nozzle)", "tetes": 4,
                     "plateau": {"x0":0,"y0":0,"x1":270,"y1":270,"hauteur":270},
                     "chargees": [ {"tete": 1, "type": "PLA", "couleur": "#1B5E20", "nom": "Snapmaker Matte"} ] } ],
  "matieres": ["PLA", "PLA Matte", "PLA Silk", "PETG", "ABS", "ASA", "TPU"],
  "hauteurs": [0.12, 0.16, 0.20, 0.24, 0.28],
  "resistances": [ {"cle": "legere", "label": "Légère", "detail": "2 parois, 10 %"},
                   {"cle": "standard", "label": "Standard", "detail": "3 parois, 15 %"},
                   {"cle": "solide", "label": "Solide", "detail": "4 parois, 30 %"},
                   {"cle": "tres_solide", "label": "Très solide", "detail": "6 parois, 50 % gyroïde"} ] }
```
`chargees` = ce que Vigie voit dans les têtes / l'AMS ; sert à proposer les couleurs et à choisir la tête.

## POST /trancheur/modeles  (multipart, champ `file` : .stl .3mf .step .stp .obj)
```json
{ "id": "m_ab12cd", "nom": "support-casque", "format": "stl",
  "dimensions": {"x": 82.1, "y": 40.0, "z": 120.5}, "objets": 1,
  "couleurs_fichier": 1 }
```
`couleurs_fichier` > 1 : 3MF déjà peint/multi-pièces → une ligne de couleur par couleur du fichier.

Autres champs : `couleurs_origine` (couleurs du fichier), `volume_cm3`, `manifold`. STEP converti en STL à l'envoi
(OpenCascade) ; .3mf récents nettoyés (valeurs hors limites ramenées). Authentification : cookie Vigie ou `X-Api-Key`.

## GET /trancheur/modeles/{id}/stl
Le modèle en STL binaire (pour un aperçu avant tranchage ; un STEP est converti).

## POST /trancheur/tranches  (JSON)
```json
{ "modele_id": "m_ab12cd", "imprimante_id": 3,
  "supports": false, "hauteur": 0.20, "resistance": "standard", "orienter": true, "quantite": 1,
  "filaments": [ {"matiere": "PLA Matte", "couleur": "#FFFFFF", "tete": 2} ] }
```
Réponse immédiate : `{"job": "t_9f8e7d"}`. Une entrée de `filaments` par couleur du fichier (dans l'ordre) ;
`tete` = tête / emplacement AMS (1…n) visé. Multicolore par défaut : une couleur par tête, un seul plateau.
Plusieurs couleurs du fichier sur la même `tete` = couleurs regroupées (refusé si le 3MF est peint au pinceau).
Les têtes choisies sont tassées dans le G-code (T0, T1…) : Vigie réaffecte les vraies têtes au lancement
d'après les couleurs chargées (vérifié : « PLA blanc → Tête 2 » sur la U1).

## GET /trancheur/tranches/{job}
```json
{ "etat": "en_cours" | "ok" | "erreur", "message": "…", "etape": "Orientation…",
  "temps_s": 5420, "masse_g": 41.3, "supports": false,
  "plateau": {"x0":0,"y0":0,"x1":270,"y1":270,"hauteur":270},
  "plateaux": [ {"index": 1, "temps_s": 5420, "masse_g": 41.3, "couches": 602, "hauteur_max_mm": 120.4,
                 "filaments": [{"tete": 2, "type": "PLA", "couleur": "#FFFFFF", "grammes": 41.3, "metres": 13.8}],
                 "avertissements": []} ] }
```

## GET /trancheur/tranches/{job}/gcode?plateau=1
Le G-code du plateau (texte). Repères Orca utiles à l'aperçu : `;LAYER_CHANGE`, `;Z:`, `;TYPE:` (Outer wall,
Inner wall, Sparse infill, Internal solid infill, Top surface, Bottom surface, Support, Support interface,
Skirt, Brim, Prime tower, Bridge, Gap infill), changements de tête `T0`…`T3`, G0/G1/G2/G3 en absolu (G90)
avec extrusion relative (M83) le plus souvent ; un mouvement est une extrusion si E > 0.

## POST /trancheur/tranches/{job}/bibliotheque  (JSON, facultatif `{"dossier": ""}`)
Envoie le `.gcode.3mf` tranché dans la bibliothèque de Vigie (POST /api/files avec le cookie de la personne).
Réponse : `{"file": {...ligne de la bibliothèque, dont "id"...}, "fichiers": [...]}`. Bambu : un `.gcode.3mf` ;
U1 / ZR (Moonraker) : un `.gcode` par plateau (Vigie n'envoie que du G-code à Klipper). Aucune impression n'est lancée :
la page enchaîne sur le parcours existant `analyse(A, file.id, null)` (choix de la machine, validation).
