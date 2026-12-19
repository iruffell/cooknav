#!/bin/bash
# Download OpenSeaMap KAP chart bundles for the UK / Europe and unpack each into ~/charts/<name>/
BASE=https://ftp.gwdg.de/pub/misc/openstreetmap/openseamap/charts/kap
DEST=$HOME/charts
mkdir -p "$DEST/.dl"
for n in Channel NorthSea GulfOfBiscay NorthernAtlantic Europa1 Baltic MediWest MediEast Adria; do
  f="OSM-OpenCPN2-KAP-$n.7z"
  if [ -d "$DEST/$n" ] && [ -f "$DEST/$n/.complete" ]; then echo "[skip] $n"; continue; fi
  echo "[$(date +%T)] downloading $n"
  curl -fL --retry 3 -C - -o "$DEST/.dl/$f" "$BASE/$f" || { echo "[fail] $n download"; continue; }
  echo "[$(date +%T)] extracting $n"
  mkdir -p "$DEST/$n" && 7z x -y -o"$DEST/$n" "$DEST/.dl/$f" >/dev/null && touch "$DEST/$n/.complete" \
    && rm -f "$DEST/.dl/$f" && echo "[done] $n ($(du -sh "$DEST/$n" | cut -f1))" || echo "[fail] $n extract"
done
echo "[$(date +%T)] ALL DONE"
