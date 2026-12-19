# Shared helpers for the workflows (source this file). They keep the files in
# the releases safe: a file that exists but cannot be downloaded stops the run
# instead of being treated as "first run" and overwritten with a fresh one.

# fetch_asset <release> <file name> <folder>
#   the file is in the release   -> download it; a failed download stops (exit 1)
#   only <name>-prev is there    -> continue from that copy (an upload broke half way)
#   the release or file is new   -> nothing to download (first run)
fetch_asset() {
  local rel=$1 name=$2 dir=$3 prev="${2%.json.gz}-prev.json.gz" names tags
  mkdir -p "$dir"
  if ! names=$(gh release view "$rel" --json assets -q '.assets[].name' 2>/dev/null); then
    tags=$(gh release list --limit 200 --json tagName -q '.[].tagName') || { echo "::error::could not list releases; stopping so nothing is overwritten"; return 1; }
    if grep -qx "$rel" <<<"$tags"; then echo "::error::could not read release $rel; stopping so nothing is overwritten"; return 1; fi
    echo "$rel: no release yet, starting fresh"
    return 0
  fi
  if grep -qx "$name" <<<"$names"; then
    gh release download "$rel" -p "$name" -D "$dir" --clobber || { echo "::error::could not download $name; stopping so it is not overwritten"; return 1; }
  elif grep -qx "$prev" <<<"$names"; then
    gh release download "$rel" -p "$prev" -D "$dir" --clobber || { echo "::error::could not download $prev; stopping"; return 1; }
    mv "$dir/$prev" "$dir/$name"
    # Put the file back under its own name at once (it is not there to overwrite).
    gh release upload "$rel" "$dir/$name" || { echo "::error::could not put $name back"; return 1; }
    echo "::warning::$name was missing from $rel; put back from $prev"
  else
    echo "$name: none yet, starting fresh"
  fi
}

# put_asset <release> <new file> [<the copy it replaces>]
#   "--clobber" deletes the old file before uploading the new one. So the copy
#   it replaces is uploaded first as <name>-prev; if the upload then breaks,
#   fetch_asset continues from that copy next time.
put_asset() {
  local rel=$1 file=$2 old=${3:-} name prevdir
  name=$(basename "$file")
  if [ -n "$old" ] && [ -f "$old" ]; then
    prevdir=$(mktemp -d)
    cp "$old" "$prevdir/${name%.json.gz}-prev.json.gz"
    gh release upload "$rel" "$prevdir/${name%.json.gz}-prev.json.gz" --clobber
    rm -rf "$prevdir"
  fi
  gh release upload "$rel" "$file" --clobber
}
