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
      [[ ",$FAKE," == *",has-file,"* ]] && echo "data.json.gz"
      [[ ",$FAKE," == *",has-prev,"* ]] && echo "data-prev.json.gz"; return 0 ;;
    "release download")
      [[ ",$FAKE," == *",download-fail,"* ]] && return 1
      # The file itself is gone (being replaced) until the given number of tries.
      if [[ ",$FAKE," == *",has-prev,"* && " $* " == *" data.json.gz "* ]]; then
        echo x >> "$W/tries"; [ "$(wc -l < "$W/tries")" -le "$GONE" ] && return 1
      fi
      local dir="" a _p=""; for a in "$@"; do [ "$_p" = "-D" ] && dir=$a; _p=$a; done
      mkdir -p "$dir"
      if [[ " $* " == *" data-prev.json.gz "* ]]; then cp "$W/prev.gz" "$dir/data-prev.json.gz"; else cp "$W/published.gz" "$dir/data.json.gz"; fi; return 0 ;;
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
# Reading a file another workflow makes, while it is being replaced.
export ASSET_WAIT=0; FAKE=has-prev
echo older | gzip > "$W/prev.gz"; echo now | gzip > "$W/published.gz"
for GONE in 2 99; do
  : > "$W/log"; : > "$W/tries"; rm -rf "$W/in"
  if fetch_asset rel data.json.gz "$W/in" read >/dev/null 2>&1; then r=ok; else r=stopped; fi
  echo "CASE read-gone-$GONE -> $r $(gunzip -c "$W/in/data.json.gz") | $(tr '\n' ' ' < "$W/log")"
done
rm -rf "$W"
