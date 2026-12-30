#!/bin/sh
# Run from repo root on macOS. Only the offline fixture can be displayed.
set -eu
case "${1:-all}" in
  all) scenes='short long gap pending reconcile recover plain path skill' ;;
  catalog) scenes='plain path skill' ;;
  candidate) scenes='auto slowAck manual quiet pending retry pendingGit plain path skill long' ;;
  recovery) scenes='auto slowAck' ;;
  delayed) scenes='longRead pollRead stalled' ;;
  short|long|dense|sealed|longRead|pollRead|stalled|switch|gap|pending|pendingGit|retry|reconcile|recover|plain|path|skill|parser|auto|slowAck|manual|quiet) scenes="$1" ;;
  *) echo 'Use one of: all candidate recovery delayed short long dense sealed longRead pollRead stalled switch gap pending pendingGit retry reconcile recover catalog plain path skill parser auto slowAck manual quiet' >&2; exit 2 ;;
esac
src=$(dirname "$0")
dest=$(mktemp -d "${TMPDIR:-/tmp}/armil-browser.XXXXXX")
echo "Output: $dest"
page="$dest/page"
mkdir -p "$page/fonts"
ui=${ARMIL_PROBE_UI:-$PWD}
cp "$ui/desktop/src/styles.css" "$ui/desktop/src/cockpit.css" "$page/"
cp "$ui"/desktop/src/fonts/*.woff2 "$page/fonts/"
cat > "$page/index.html" <<'HTML'
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data: file:; style-src 'self' file: 'unsafe-inline'; script-src 'self' file: 'unsafe-inline'; connect-src 'none'">
<link rel="stylesheet" href="./styles.css"><link rel="stylesheet" href="./cockpit.css"></head>
<body><div id="app"></div><script>window.onerror=message=>window.webkit.messageHandlers.report.postMessage(JSON.stringify({error:message}))</script>
<script src="./probe.js"></script></body></html>
HTML
bin=$(node -p 'require.resolve("esbuild/bin/esbuild", {paths: [require.resolve("tsx")]})')
theme=${PROBE_THEME:-light}
case "$theme" in light|dark) ;; *) echo 'PROBE_THEME must be light or dark' >&2; exit 2;; esac
NODE_PATH="$ui:$PWD/desktop/node_modules" "$bin" "$src/browser.mjs" --bundle --platform=browser "--define:ARMIL_PROBE_THEME=\"$theme\"" --outfile="$page/probe.js" --log-level=error
# Optional, preinstalled Playwright and matching Chromium. No automatic downloads.
if [ -n "${PLAYWRIGHT_CORE:-}" ]; then
  node - "$dest" $scenes <<'JS'
const { chromium } = require(process.env.PLAYWRIGHT_CORE);
const { writeFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const dest = process.argv[2];
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    console.log('Chromium', browser.version());
    const repeats = Number(process.env.ARMIL_PROBE_REPEATS || '1');
    if (!Number.isInteger(repeats) || repeats < 1 || repeats > 200) throw Error('expected 1–200 repeats');
    const scenes = process.argv.slice(3);
    for (let i = 0; i < repeats; i++) for (const scene of i % 2 ? [...scenes].reverse() : scenes) {
      const p = await browser.newPage({ viewport: { width: Number(process.env.PROBE_WIDTH || 1280), height: 800 },
        colorScheme: process.env.PROBE_THEME || 'light' });
      await p.addInitScript(() => {
        window.webkit = { messageHandlers: { report: { postMessage: s => { window.outcome = s; } } } };
      });
      await p.goto(pathToFileURL(dest + '/page/index.html').href + '#bench-' + scene);
      await p.waitForFunction(() => typeof window.outcome === 'string', null, { timeout: 35000 });
      const result = await p.evaluate(() => window.outcome);
      writeFileSync(dest + '/' + scene + (i ? '-' + i : '') + '.json', result);
      console.log(result);
      if (!i || JSON.parse(result).error) await p.screenshot({ path: dest + '/' + scene + '.png' });
      await p.close();
      if (JSON.parse(result).error) throw new Error(scene + ' failed');
    }
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
JS
  exit 0
fi
swiftc scripts/probes/cockpit/quiet-webkit.swift -o "$dest/wk"
for scene in $scenes; do
  "$dest/wk" "$page/index.html" "${PROBE_WIDTH:-1280}" 800 "bench-$scene" "$dest/$scene"
done
