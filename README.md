# Vigie — version 0.6

Gestion locale d'une ferme d'impression 3D, sans cloud ni abonnement. Elle couvre :

- le tableau de bord en temps réel, avec un regroupement par salle, un tri par glisser-déposer, des filtres et une recherche ;
- la console de chaque imprimante : pause, reprise et arrêt, températures, ventilateurs, lumière, déplacements des axes, console G-code, bobines chargées (AMS) ;
- les caméras : X1-C via go2rtc, A1 mini via son flux propriétaire, Klipper via la webcam déclarée dans Fluidd ou Mainsail, et un mur de caméras ;
- les alarmes unifiées (codes HMS Bambu, erreurs Klipper, imprimante hors ligne) avec leur historique ;
- l'historique des impressions de chaque imprimante ;
- la découverte automatique des imprimantes sur le réseau ;
- les comptes, les clés API (documentation sur `/api/docs`), et une sauvegarde automatique chaque nuit plus des exports manuels.

## Nouveautés de la phase 2

- **Fichiers** : bibliothèque de .3mf (toutes les plaques) et de .gcode, avec miniatures, durée, poids, filaments et modèle d'imprimante lus dans le fichier. On peut aussi ranger en dossiers, ajouter des étiquettes, garder plusieurs versions d'un même fichier et importer ceux déjà présents sur une imprimante.
- **Production** : une file d'attente globale avec des quantités (« 20 exemplaires »), un ordre modifiable par glisser-déposer, et une cible au choix : automatique, une imprimante précise ou un groupe (salle ou étiquette).
- **Routage automatique** : un travail part sur une imprimante libre si elle a le bon modèle et si la bonne matière et la bonne couleur sont chargées (AMS des Bambu, têtes de la U1). Sinon, il reste « en attente de bobine ».
- **Plateau vidé** : après chaque impression, l'imprimante attend que tu confirmes que le plateau est libre avant de recevoir le travail suivant.
- **Créneaux de présence** : quand tu indiques tes heures de présence, Vigie choisit le travail qui se terminera pendant que tu es là.
- **Planning sur 48 h** : ce qui tourne, ce qui est prévu, et quand il faudra vider chaque plateau.

À vérifier la première fois : l'envoi vers les Bambu (FTPS puis lancement de la plaque) a été testé avec une imprimante simulée seulement. Lance d'abord un petit fichier.

## Nouveautés de la 0.3

- La file d'attente ne montre plus que ce qui reste à lancer. Les travaux lancés passent dans une section repliée « Lancés, en cours d'impression ».
- Bouton **Modifier** sur chaque travail en attente : quantité, plaque, imprimante ou groupe cible, remplacement de couleur pour chaque filament, et une note.
- **Dossiers** dans la bibliothèque : création (y compris de plusieurs niveaux d'un coup), renommage, déplacement, suppression (les fichiers remontent dans le dossier parent), et glisser-déposer des fichiers et des dossiers.
- **Envoi depuis le trancheur**, de deux façons :
  - Orca peut envoyer directement à Vigie : Vigie se présente comme un serveur OctoPrint.
  - Un dossier partagé sur le réseau est importé automatiquement. Il fonctionne avec Bambu Studio et Orca, y compris avec un profil Bambu.

  Le mode d'emploi est dans Réglages → « Envoi depuis le trancheur ».

## Nouveautés de la 0.4 : le filament

- **Stock de bobines** (onglet Stock) : matière, couleur(s) (bicolore, dégradé…), particularité (thermochromique, transparent…), effet (silk, matte, phosphorescent), fabricant, prix, poids, emplacement (cases du rangement, étagères, logements des imprimantes, hors stockage, réserve). Plan du rangement réglable.
- **Pesée** : restant = poids mesuré − bobine vide. Le poids des bobines vides vient de la base libre SpoolmanDB (téléchargée automatiquement).
- **Décompte** : chaque impression lancée par Vigie retire le filament utilisé des bobines chargées (au prorata si elle est interrompue).
- **Import des achats** : fichier « Retail.OrderHistory » de l'export de données Amazon, ou titres collés.
- **Quoi charger où** : quand aucune imprimante n'a les bons filaments, Vigie affiche un schéma fichier → logements et la bobine du stock à prendre (avec son emplacement). « C'est chargé » met à jour le stock et l'imprimante.

## Nouveautés de la 0.5 : phase 3

- **Photo d'étiquette** (Stock → Photo d'étiquette / scan) : code-barres et texte lus sur le serveur (zbar + Tesseract, rien ne part sur Internet), fiche pré-remplie. Les références vont dans le **catalogue** : une bobine au code-barres connu est reconnue d'un coup.
- **Étiquettes QR Vigie** (50 × 30 mm, 40 × 30, 62 × 29 ou planche A4) : le QR ouvre la fiche de la bobine sur le téléphone (peser, ranger, charger, séchage).
- **RFID Bambu** : une bobine à puce mise dans l'AMS est ajoutée au stock et suivie (logement, restant annoncé par l'AMS).
- **Séchage** : date du dernier séchage, alerte pour les matières qui reprennent l'humidité (PA, PC, PVA, TPU, PETG…).
- **Coûts** : coût matière de chaque impression, consommation et dépense du mois, coût estimé d'une plaque.

## Nouveautés de la 0.6 : imprimantes virtuelles Bambu

Vigie peut se présenter à Orca / Bambu Studio comme une imprimante Bambu (onglet Appareil). « Envoyer » range le fichier et le met en file ; « Imprimer » garde la plaque et la correspondance AMS choisie, pour l'imprimante cible. Réglages → Imprimantes virtuelles Bambu (mode d'emploi : une adresse IP par imprimante virtuelle, certificat Vigie à ajouter au fichier printer.cer du trancheur).

## Vigie 2.0

- **Nouvelle interface** (`app/static/v2/`), l'ancienne reste sur `/static/v1.html`.
- **Trancheur intégré** : OrcaSlicer 2.4.2 en ligne de commande (service `trancheur`, port 8792). On envoie un STL,
  un 3MF ou un STEP, on choisit quelques réglages, on voit le plateau tranché en 3D, et le résultat va dans la
  bibliothèque.
- **Assistant** : discussion avec Claude sur l'état de l'atelier, et vérification par la caméra que le plateau est libre
  (service `assistant`, port 8791). Il passe par le compte Claude de l'utilisateur, voir `assistant/LISEZMOI.md`.
- **Notifications** sur le téléphone avec ntfy (Réglages → Notifications).

## Installation

Voir **[INSTALLATION.md](INSTALLATION.md)** (PC Ubuntu, en une commande : `bash installer.sh`).
Pour publier une nouvelle version : **[PUBLIER-UNE-MAJ.md](PUBLIER-UNE-MAJ.md)**.

## Imprimantes prises en charge

| Imprimante | Type dans Vigie | Ce qu'il faut |
|---|---|---|
| Bambu Lab (toutes : X1, X1E, P1, P2S, A1, A1 mini, H2D, H2S, X2D…) | Bambu Lab | adresse IP, n° de série et code d'accès (écran de l'imprimante). Pour la caméra de la X1-C : **LAN Only Liveview** |
| Klipper (Snapmaker U1, Voron, …) | Klipper (Moonraker), port 7125 | rien d'autre si Moonraker répond |
| Démonstration | Démonstration | rien : imprimante simulée pour essayer l'interface |

Pour les Bambu, sur l'écran de l'imprimante : Paramètres → Réseau, active **LAN Only Mode**, puis **Developer Mode**.
Sans le Developer Mode, l'imprimante refuse les commandes envoyées par un logiciel tiers.

## Commandes utiles (sur le serveur, dans le dossier `vigie`)

```bash
docker compose ps                 # état des services
docker compose logs -f vigie      # journal en direct (Ctrl+C pour quitter)
docker compose restart vigie      # redémarrer
scripts/mise-a-jour.sh            # mettre à jour maintenant (si rien n'imprime)
scripts/revenir.sh                # versions installées / revenir en arrière
```

Tes données (imprimantes, comptes, historique, fichiers) sont dans `vigie/data/`, et les copies nocturnes de la base
dans `vigie/data/backups/`. Elles ne sont jamais dans le dépôt GitHub ni touchées par une mise à jour.

## Bon à savoir

- Les caméras ne tournent que quand quelqu'un les regarde.
- La caméra de la X1-C passe par go2rtc sur le port 1984. Ce port est accessible sans mot de passe sur ton réseau local : ne l'ouvre pas sur Internet. L'accès à distance se fera avec Tailscale lors d'une phase suivante.
- Pour tester l'interface sans matériel, ajoute une imprimante de type « Démonstration ».
