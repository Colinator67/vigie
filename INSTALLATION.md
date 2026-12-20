# Installer Vigie chez toi

Vigie pilote tes imprimantes 3D depuis un navigateur : tableau de bord, caméras, file d'attente, stock de bobines,
trancheur intégré et assistant. Tout tourne **chez toi**, sur ton réseau, sans cloud.
Tu l'utilises ensuite depuis ton téléphone ou ton PC Windows, avec un simple navigateur.

## Ce qu'il te faut

- Un PC sous **Ubuntu 22.04 ou 24.04**, allumé en permanence et branché sur le même réseau que les imprimantes
  (un câble Ethernet, c'est mieux). 4 Go de mémoire au minimum, 20 Go d'espace libre.
- Tes imprimantes **Bambu Lab** sur ce réseau. Pour chacune, tu auras besoin de son adresse IP, de son numéro de série
  et de son code d'accès : tout s'affiche sur l'écran de l'imprimante.
- Pour l'assistant (facultatif) : un abonnement **Claude Pro ou Max** à ton nom.

## 1. Installation (une seule fois, environ 15 minutes)

1. Récupère le fichier `installer.sh` (Colin te l'envoie) et mets-le dans ton dossier personnel sur le PC Ubuntu.
2. Ouvre un terminal (Ctrl + Alt + T) et tape :

   ```bash
   bash installer.sh
   ```

3. Le script demande ton mot de passe (pour installer Docker). Il affiche ensuite une **clé** qui commence par
   `ssh-ed25519`. Envoie-la à Colin : elle te donne le droit de **télécharger** Vigie, et rien d'autre.
   Quand il te dit que c'est fait, appuie sur Entrée.
4. Le script télécharge Vigie et OrcaSlicer, démarre le tout, puis affiche l'adresse à ouvrir, par exemple
   `http://192.168.1.10`.

## 2. Premier lancement

1. Ouvre cette adresse dans un navigateur : sur le PC, ton téléphone ou ton PC Windows.
2. Crée le **compte administrateur** : un nom et un mot de passe, à garder.
3. Crée la **clé API** dont les mises à jour automatiques ont besoin :
   - va dans **Réglages → Clés API → Créer** et copie la clé ;
   - sur le PC Ubuntu, ouvre le fichier de réglages :

     ```bash
     nano ~/vigie/.env
     ```

   - colle la clé après `VIGIE_API_KEY=`, puis enregistre avec Ctrl + O, Entrée, et quitte avec Ctrl + X ;
   - applique le changement :

     ```bash
     cd ~/vigie && docker compose up -d
     ```

   Sans cette clé, Vigie ne peut pas vérifier que rien n'imprime : par prudence, il ne se met alors **jamais** à jour.

## 3. Ajouter tes Bambu Lab

1. Sur l'**écran de chaque imprimante** : Paramètres → Réseau, active **LAN Only Mode**, puis **Developer Mode**.
   Note le **code d'accès** affiché.
   Sans le Developer Mode, l'imprimante refuse les ordres de Vigie. Le LAN Only Mode coupe le cloud Bambu :
   l'appli Bambu Handy ne voit plus l'imprimante hors de chez toi.
2. Dans Vigie : **Réglages → Rechercher sur le réseau** ; tes imprimantes apparaissent. Sinon, clique **Ajouter**.
   - type : **Bambu Lab** ;
   - le modèle (X1 Carbon, P1S, A1, A1 mini…) ;
   - l'adresse IP, le **numéro de série** et le **code d'accès**.
3. Caméra de la X1-C ou de la P1 : active aussi **LAN Only Liveview** sur l'écran de l'imprimante.
4. Lance d'abord un **petit fichier** pour vérifier que tout marche.

### Le trancheur intégré

Le trancheur reconnaît **toutes les imprimantes Bambu Lab** connues d'OrcaSlicer : X1 Carbon, X1, X1E, P1S, P1P, P2S,
A1, A1 mini, H2D, H2D Pro, H2S et X2D, avec des buses de 0,2, 0,4, 0,6 ou 0,8 mm. Il suffit de choisir le bon
**modèle** en ajoutant l'imprimante dans Vigie. Le diamètre de la buse est lu sur l'imprimante (0,4 si elle ne le
donne pas). Les modèles que publiera une future version d'Orca apparaîtront d'eux-mêmes.

Il suppose une plaque **PEI texturée** sur chaque imprimante, car c'est elle qui fixe la température du lit.
- Si toutes tes imprimantes ont une autre plaque, change `VIGIE_PLAQUE_DEFAUT` dans `~/vigie/.env`
  (`High Temp Plate`, `Cool Plate`, `Engineering Plate` ou `Supertack Plate`), puis tape `docker compose up -d`.
- Si une seule imprimante est différente, crée le fichier `~/vigie/trancheur/data/machines.json`. La clé est le
  numéro de l'imprimante dans Vigie (visible dans l'adresse de sa page) :

  ```json
  { "3": { "plateau": "Cool Plate" }, "5": { "buse": 0.6 } }
  ```

  Ce fichier est relu à chaque tranchage : pas besoin de redémarrer.

Conseil : dans ta box, réserve une adresse IP fixe à chaque imprimante et au PC Vigie (on dit « bail DHCP statique »).
Sinon, une adresse peut changer et Vigie perd la machine.

Pour aller plus loin : envoyer depuis Bambu Studio ou Orca, les imprimantes virtuelles Bambu, le stock et les étiquettes
QR. Tout est expliqué dans Vigie (**Réglages → Envoi depuis le trancheur**) et dans `README.md`.

## 4. Connecter l'assistant à TON compte Claude (facultatif)

L'assistant répond à tes questions sur l'atelier et vérifie par la caméra que le plateau est libre.
Il utilise ton abonnement Claude, pas celui de Colin. Une seule fois, sur le PC Ubuntu :

1. Lance Claude dans le conteneur de l'assistant :

   ```bash
   cd ~/vigie
   docker compose exec -it assistant claude
   ```

2. Tape `/login` et choisis le compte Claude avec abonnement.
3. Ouvre le lien affiché, sur ton PC ou ton téléphone, connecte-toi, puis recopie le code dans le terminal.
4. Tape `/exit`, puis relance l'assistant :

   ```bash
   docker compose restart assistant
   ```

Dans Vigie, ouvre **Assistant** : la discussion marche. L'assistant ne peut rien lancer ni modifier, il conseille seulement.

## 5. Utiliser Vigie depuis ton téléphone et ton PC Windows

- Ouvre l'adresse de Vigie (par exemple `http://192.168.1.10`) dans Chrome, Edge ou Safari.
  Il faut être sur le **même réseau** que le PC Ubuntu : ton Wi-Fi de la maison.
- Sur le téléphone : menu du navigateur → **Ajouter à l'écran d'accueil**. Vigie s'ouvre alors comme une appli.
- Si une page affiche « ne répond pas » pour le trancheur, l'assistant ou une caméra, c'est le pare-feu d'Ubuntu.
  Il est désactivé par défaut. Si tu l'as activé, ouvre les ports 80, 1984, 8555, 8791 et 8792 :

  ```bash
  sudo ufw allow 80,1984,8555,8791,8792/tcp
  sudo ufw allow 8555/udp
  ```

- Hors de chez toi, Vigie n'est pas accessible. C'est voulu : ne l'ouvre **jamais** sur Internet avec une redirection
  de port. Pour y accéder à distance, installe plus tard Tailscale (un VPN gratuit) sur le PC et sur le téléphone.

## 6. Les mises à jour

Elles sont **automatiques** : tu n'as rien à faire.

- Chaque nuit vers **3 h**, le PC regarde si Colin a publié une nouvelle version.
- S'il y en a une **et** qu'aucune imprimante n'imprime ni n'est en pause, Vigie s'installe et redémarre en une minute.
  Sinon, il réessaie la nuit suivante. Une impression n'est jamais interrompue.
- Tes données (imprimantes, fichiers, historique, stock, réglages) ne sont jamais touchées.
- Si la nouvelle version ne démarre pas, la précédente est remise toute seule.

Commandes utiles, dans le dossier `~/vigie` :

| Pour… | Commande |
|---|---|
| voir ce qui s'est passé | `cat ~/vigie-maj.log` |
| mettre à jour tout de suite (si rien n'imprime) | `scripts/mise-a-jour.sh` |
| savoir s'il y a une nouvelle version | `scripts/mise-a-jour.sh --verifier` |
| revenir à la version d'avant | `scripts/revenir.sh precedente` |
| relancer les mises à jour après un retour arrière | `scripts/revenir.sh --reprendre` |
| voir l'état des services | `docker compose ps` |
| redémarrer Vigie | `docker compose restart vigie` |

Après un retour arrière, les mises à jour automatiques se mettent en pause, le temps que Colin corrige.

## Sauvegardes

Vigie copie sa base chaque nuit dans `~/vigie/data/backups/`. Pour une vraie sécurité, copie de temps en temps
le dossier `~/vigie/data` et le fichier `~/vigie/.env` sur une clé USB ou un autre disque.

## En cas de souci

- Vigie ne s'ouvre pas : tape `cd ~/vigie && docker compose ps`. Les quatre services doivent être « running ».
  Sinon, tape `docker compose up -d`.
- Pour voir les erreurs : `docker compose logs --tail 100 vigie` (ou `trancheur`, ou `assistant`).
- Une imprimante est « hors ligne » : vérifie son adresse IP, le LAN Only Mode et le Developer Mode.
