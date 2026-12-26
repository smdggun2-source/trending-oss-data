# Shared helpers for the workflows (source this file). They keep the files in
# the releases safe: a file that exists but cannot be downloaded stops the run
# instead of being treated as "first run" and overwritten with a fresh one.

# fetch_asset <release> <file name> <folder>
#   the file is in the release   -> download it; a failed download stops (exit 1)
#   only <name>-prev is there    -> continue from that copy (an upload broke half way)
#   the release or file is new   -> nothing to download (first run)
# fetch_asset <release> <file name> <folder> read
#   for a file that another workflow makes: it may be replacing it at this very
#   moment (gone for some seconds). Looked at again a few times; if it stays
#   away the copy is used, but never put back: only the workflow that makes a
#   file writes it, so an old one can never end up over a new one.
fetch_asset() {
  local rel=$1 name=$2 dir=$3 how=${4:-own} prev="${2%.json.gz}-prev.json.gz" names tags try
  if [ "$how" = read ]; then
    mkdir -p "$dir"
    for try in 1 2 3 4; do
      [ $try = 1 ] || sleep "${ASSET_WAIT:-10}"
      gh release download "$rel" -p "$name" -D "$dir" --clobber >/dev/null 2>&1 && gzip -t "$dir/$name" 2>/dev/null && return 0
    done
    if names=$(gh release view "$rel" --json assets -q '.assets[].name' 2>/dev/null) && ! grep -qx "$name" <<<"$names" && grep -qx "$prev" <<<"$names"; then
      gh release download "$rel" -p "$prev" -D "$dir" --clobber || { echo "::error::could not download $prev; stopping"; return 1; }
      mv "$dir/$prev" "$dir/$name"
      echo "::warning::$name is missing from $rel; using $prev this time"
      return 0
    fi
    # Not there at all (first run), or there but not readable: decided below.
  fi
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
    [ "$how" = read ] && return 0
    # Put the file back under its own name at once (it is not there to overwrite),
    # then download it again to be sure it is really back, whole.
    gh release upload "$rel" "$dir/$name" || { echo "::error::could not put $name back"; return 1; }
    rm -rf "$dir/.check"
    if ! gh release download "$rel" -p "$name" -D "$dir/.check" >/dev/null 2>&1 || ! cmp -s "$dir/$name" "$dir/.check/$name"; then
      rm -rf "$dir/.check"; echo "::error::$name put back but could not be confirmed; stopping"; return 1
    fi
    rm -rf "$dir/.check"
    echo "::warning::$name was missing from $rel; put back from $prev"
  else
    echo "$name: none yet, starting fresh"
  fi
}

# put_asset <release> <new file> [<the copy it replaces>]
#   "--clobber" deletes the old file before uploading the new one. So the copy
#   it replaces is uploaded first as <name>-prev (when no copy is given, the one
#   in the release is downloaded for that); if the upload then breaks, fetch_asset
#   (and the app) continue from that copy. After the upload the file is downloaded
#   again and checked (same bytes, a whole gzip file); when that fails twice, the
#   old copy is put back under its own name and the step fails.
put_asset() {
  local rel=$1 file=$2 old=${3:-} name prev tmp try
  name=$(basename "$file")
  prev="${name%.json.gz}-prev.json.gz"
  tmp=$(mktemp -d)
  if [ -z "$old" ] || [ ! -f "$old" ]; then
    old=""
    # Not there yet (a new release or file): nothing to keep. There but not
    # downloadable or not whole: stop, so it is never replaced without a copy.
    local names
    if ! names=$(gh release view "$rel" --json assets -q '.assets[].name' 2>/dev/null); then
      echo "::error::could not read release $rel; not replacing $name"; rm -rf "$tmp"; return 1
    fi
    if grep -qx "$name" <<<"$names"; then
      if gh release download "$rel" -p "$name" -D "$tmp/cur" >/dev/null 2>&1 && gzip -t "$tmp/cur/$name" 2>/dev/null; then old="$tmp/cur/$name"
      else echo "::error::could not download the $name already published; not replacing it"; rm -rf "$tmp"; return 1; fi
    fi
  fi
  if [ -n "$old" ]; then
    cp "$old" "$tmp/$prev"
    gh release upload "$rel" "$tmp/$prev" --clobber || { echo "::error::could not keep a copy of $name; not replacing it"; rm -rf "$tmp"; return 1; }
  fi
  for try in 1 2; do
    if gh release upload "$rel" "$file" --clobber && rm -rf "$tmp/check" \
      && gh release download "$rel" -p "$name" -D "$tmp/check" >/dev/null 2>&1 \
      && cmp -s "$file" "$tmp/check/$name" && gzip -t "$tmp/check/$name" 2>/dev/null; then
      rm -rf "$tmp"
      return 0
    fi
    echo "::warning::upload of $name could not be confirmed (try $try)"
    sleep 10
  done
  if [ -n "$old" ]; then
    cp "$old" "$tmp/$name"
    gh release upload "$rel" "$tmp/$name" --clobber && echo "::warning::put the old $name back"
  fi
  rm -rf "$tmp"
  echo "::error::could not upload $name"
  return 1
}
