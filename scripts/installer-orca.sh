#!/usr/bin/env bash
# Télécharge OrcaSlicer 2.4.2 (release officielle GitHub) et l'extrait dans trancheur/orca, pour le trancheur de Vigie.
# Rien n'est installé sur le système : l'AppImage est seulement décompressée (pas besoin de FUSE).
#   scripts/installer-orca.sh            installe si absent
#   scripts/installer-orca.sh --forcer   réinstalle
set -euo pipefail
VERSION=2.4.2
FICHIER="OrcaSlicer_Linux_AppImage_Ubuntu2404_V${VERSION}.AppImage"
URL="https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${VERSION}/${FICHIER}"
SHA256="d12fb8c8eac1aecd2dfb6377acd48f994f8fa439ed5292fa532dd82880f029fd"   # empreinte publiée par GitHub

RACINE="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$RACINE/trancheur/orca"

if [ "$(uname -m)" != "x86_64" ]; then
  echo "Ce script prévoit un PC x86_64 (processeur Intel ou AMD). Machine détectée : $(uname -m)." >&2
  exit 1
fi
if [ -x "$DEST/bin/orca-slicer" ] && [ "${1:-}" != "--forcer" ]; then
  echo "OrcaSlicer est déjà installé dans $DEST (--forcer pour réinstaller)."
  exit 0
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
echo "Téléchargement d'OrcaSlicer ${VERSION} (env. 130 Mo)…"
curl -fL --retry 3 -o "$TMP/$FICHIER" "$URL"
echo "$SHA256  $TMP/$FICHIER" | sha256sum -c - >/dev/null || { echo "Empreinte incorrecte : téléchargement corrompu, rien n'a été installé." >&2; exit 1; }
chmod +x "$TMP/$FICHIER"
echo "Extraction…"
( cd "$TMP" && "./$FICHIER" --appimage-extract >/dev/null )
rm -rf "$DEST.nouveau"; mv "$TMP/squashfs-root" "$DEST.nouveau"
rm -rf "$DEST"; mv "$DEST.nouveau" "$DEST"
mkdir -p "$RACINE/trancheur/data"
echo "OrcaSlicer ${VERSION} installé dans $DEST."
