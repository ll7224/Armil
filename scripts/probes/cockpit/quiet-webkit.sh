#!/bin/sh
# From the repository root: sh scripts/probes/cockpit/quiet-webkit.sh <output-dir> <scene> [width] [height] [baseline-ref]
set -eu
out=${1:?output directory}
scene=${2:?scene}
width=${3:-1440}
height=${4:-900}
ref=${5:-candidate}
mkdir -p "$out"
out=$(cd "$out" && pwd)
page="$out/$ref"
mkdir -p "$page"
case "$ref" in
  candidate) source=desktop/src; entry=tests/helpers/quiet-webkit.mjs ;;
  51327cc)
    git archive "$ref" desktop/src src/task-center/collaboration-v3.ts | tar -x -C "$page"
    source="$page/desktop/src"
    mkdir -p "$page/tests/helpers"
    cp tests/helpers/quiet-*.mjs "$page/tests/helpers/"
    entry="$page/tests/helpers/quiet-webkit.mjs" ;;
  *) echo "expected candidate or 51327cc" >&2; exit 2 ;;
esac
if [ ! -x "$out/wk" ] || [ scripts/probes/cockpit/quiet-webkit.swift -nt "$out/wk" ]; then
  swiftc scripts/probes/cockpit/quiet-webkit.swift -o "$out/wk"
fi
cp "$source/styles.css" "$source/cockpit.css" "$page/"
# Exercise reduced-motion branches in the isolated copy without changing macOS settings.
case "$scene" in
  *-reduce*) for file in styles cockpit; do
    sed -e 's/(prefers-reduced-motion: reduce)/all/g' -e 's/(prefers-reduced-motion: no-preference)/not all/g' "$source/$file.css" > "$page/$file.css"
  done ;;
esac
mkdir -p "$page/fonts"
cp "$source"/fonts/*.woff2 "$page/fonts/"
cat > "$page/index.html" <<'HTML'
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data: file:; style-src 'self' file: 'unsafe-inline'; script-src 'self' file: 'unsafe-inline'; connect-src 'none'">
<link rel="stylesheet" href="./styles.css"><link rel="stylesheet" href="./cockpit.css"></head>
<body><div id="app"></div><script>window.onerror=(message,url,line)=>window.webkit.messageHandlers.report.postMessage(JSON.stringify({error:message,line}))</script>
<script src="./replay.js"></script></body></html>
HTML
# Use the esbuild bundled with the workspace's tsx.
bin=$(node -p 'require.resolve("esbuild/bin/esbuild", { paths: [require.resolve("tsx")] })')
NODE_PATH="$PWD/desktop/node_modules" "$bin" "$entry" --bundle --platform=browser --outfile="$page/replay.js" --log-level=error
"$out/wk" "$page/index.html" "$width" "$height" "$scene" "$out/$ref-$scene-$width"
