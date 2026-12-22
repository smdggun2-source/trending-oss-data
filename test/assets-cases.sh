#!/usr/bin/env bash
# Runs put_asset / fetch_asset against a fake "gh" (no network, no real release).
# FAKE: comma list of what the fake release does. LOG: what was uploaded.
set -u
cd "$(dirname "$0")/.."
W=$(mktemp -d)
gh() {
  case "$1 $2" in
    "release view")
      [[ ",$FAKE," == *",view-fail,"* ]] && return 1
      [[ ",$FAKE," == *",has-file,"* ]] && echo "data.json.gz"; return 0 ;;
    "release download")
      [[ ",$FAKE," == *",download-fail,"* ]] && return 1
      local dir="" a _p=""; for a in "$@"; do [ "$_p" = "-D" ] && dir=$a; _p=$a; done
      mkdir -p "$dir"; cp "$W/published.gz" "$dir/data.json.gz"; return 0 ;;
    "release upload")
      echo "upload $(basename "$4")" >> "$W/log"
      [[ "$(basename "$4")" == data.json.gz ]] && cp "$4" "$W/published.gz"; return 0 ;;
  esac
}

source scripts/assets.sh
echo old | gzip > "$W/published.gz"
echo new | gzip > "$W/data.json.gz"
for c in "has-file" "has-file,download-fail" "view-fail" "new-file"; do
  FAKE=$c; : > "$W/log"
  if put_asset rel "$W/data.json.gz" >/dev/null 2>&1; then r=ok; else r=stopped; fi
  echo "CASE $c -> $r | $(tr '\n' ' ' < "$W/log")"
done
rm -rf "$W"
