#!/bin/sh
# One-off offline A/B. Run from the candidate source root. Both packaged cores are read-only.
# sh compare.sh stock-core stock-checkout candidate-core new-out-dir [long1 long4 cold1 cold4 off1 off4 short1 short4 tiny1 tiny4 sweep]
set -eu
src="$(dirname "$0")"
stock=$1
before=$2
candidate=$3
out=$4
shift 4
mkdir -p "$out"
[ "$#" -gt 0 ] || set -- long1 long4 cold1 cold4 off1 off4 short1 short4 tiny1 tiny4 sweep
export ARMIL_PROBE_REPEATS=${ARMIL_PROBE_REPEATS:-25}
run() {
  if [ "$group" = sweep ]; then
    if [ "$version" = candidate ]; then
      node "$src/routing.mjs" --long --maintenance "$core" --candidate
    else
      node "$src/routing.mjs" --long --maintenance "$core"
    fi
  else
    node "$src/journey.mjs" "$core" "$ui" $args
  fi
}
failed=0
for group in "$@"; do
  case "$group" in
    long1|long4|sweep) args="" ;;
    cold1|cold4) args="--evict" ;;
    off1|off4) args="--off" ;;
    short1|short4) args="--short" ;;
    tiny1|tiny4) args="--short --off" ;;
    *) echo "unknown group" >&2; exit 2 ;;
  esac
  case "$group" in *4) args="$args --parallel" ;; esac
  for i in 0 1 2 3; do
    case "$i" in 0|2) order="stock candidate" ;; *) order="candidate stock" ;; esac
    for version in $order; do
      file="$out/$group-$version-$i"
      if [ -e "$file.failed" ]; then failed=1; continue; fi
      if [ -s "$file.json" ]; then echo "$group $version $i already recorded"; continue; fi
      if [ "$version" = stock ]; then core="$stock"; ui="$before"; else core="$candidate"; ui="$PWD"; fi
      echo "$group $version $i: $ARMIL_PROBE_REPEATS batches"
      if run > "$file.tmp" 2> "$file.log"; then
        mv "$file.tmp" "$file.json"
      else
        echo "$group $version $i failed; preserve the entire batch for review" >&2
        mv "$file.tmp" "$file.failed"
        failed=1
      fi
    done
  done
done
exit "$failed"
