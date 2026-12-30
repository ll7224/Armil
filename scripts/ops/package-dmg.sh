#!/bin/sh
# 构建对外分发版 Armil.dmg（ad-hoc 签名，内置自包含 Armil Core，不携带个人开发者证书身份，含强发布门禁）
set -eu

root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"

VERSION=$(node -e "console.log(JSON.parse(require('fs').readFileSync('desktop/package.json','utf8')).version)")
ARCH=$(uname -m)
NODE_PREBUILD="darwin-${ARCH}"
if [ "$ARCH" = "x86_64" ]; then
  NODE_PREBUILD="darwin-x64"
fi
BUNDLE_ROOT="$root/desktop/src-tauri/target/release/bundle"
APP_PATH="$BUNDLE_ROOT/macos/Armil.app"
CORE_RES="$APP_PATH/Contents/Resources/core"
DMG_DIR="$BUNDLE_ROOT/dmg"
STAGING_DIR="$BUNDLE_ROOT/dmg-staging"
DMG_PATH="$DMG_DIR/Armil-${VERSION}-${ARCH}.dmg"

if [ "${ARMIL_SKIP_BUILD:-0}" != "1" ]; then
  APPLE_SIGNING_IDENTITY=- sh "$root/scripts/desktop-build.sh"
fi

if [ ! -d "$APP_PATH" ]; then
  echo "[desktop:dmg] 错误：未找到已构建的 $APP_PATH" >&2
  exit 1
fi

# 强制发布门禁（P2-01）：绝不允许复用缺失内置 Core 或携带个人开发者证书的旧 .app 打包 DMG
for required in \
  "$CORE_RES/bin/node" \
  "$CORE_RES/package.json" \
  "$CORE_RES/manifest.json" \
  "$CORE_RES/dist/task-center/main.js" \
  "$CORE_RES/dist/task-center/token-cli.js" \
  "$CORE_RES/scripts/cockpit/agent-os-relay" \
  "$CORE_RES/scripts/cockpit/local-snapshots.cjs" \
  "$CORE_RES/scripts/cockpit/yanshi-collab.cjs" \
  "$CORE_RES/scripts/cockpit/yanshi-collab-mcp.cjs" \
  "$CORE_RES/scripts/cockpit/steward-node-test.cjs" \
  "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/pty.node" \
  "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/spawn-helper"; do
  if [ ! -f "$required" ]; then
    echo "[desktop:dmg] 错误：发布门禁失败，Armil.app 缺少内嵌核心文件：$required" >&2
    exit 1
  fi
done

if [ ! -x "$CORE_RES/bin/node" ] || [ ! -x "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/spawn-helper" ]; then
  echo "[desktop:dmg] 错误：发布门禁失败，内嵌 node 或 spawn-helper 缺少可执行权限" >&2
  exit 1
fi

codesign --verify --deep --strict "$APP_PATH"
SIGN_INFO=$(codesign -dvv "$APP_PATH" 2>&1)
echo "$SIGN_INFO" | grep -q "Signature=adhoc" || {
  echo "[desktop:dmg] 错误：对外分发 DMG 必须使用 ad-hoc 签名（APPLE_SIGNING_IDENTITY=-），避免带出开发者个人身份" >&2
  exit 1
}
codesign -d --entitlements :- "$CORE_RES/bin/node" 2>&1 | grep -q "com.apple.security.cs.allow-jit" || {
  echo "[desktop:dmg] 错误：内嵌 Node 缺少 JIT entitlement" >&2
  exit 1
}

# P2-04 门禁：确认 Info.plist LSMinimumSystemVersion 与内嵌 Node minos 对齐
node -e '
  const { execFileSync } = require("node:child_process");
  const appPath = process.argv[1];
  const nodeBin = process.argv[2];
  const plistMin = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :LSMinimumSystemVersion", `${appPath}/Contents/Info.plist`], { encoding: "utf8" }).trim();
  const otoolOut = execFileSync("otool", ["-l", nodeBin], { encoding: "utf8" });
  const match = otoolOut.match(/\bminos\s+([0-9]+(?:\.[0-9]+)*)/);
  if (!match) { console.error("[desktop:dmg] 无法解析内嵌 Node 的 minos"); process.exit(1); }
  const nodeMin = match[1];
  const cmp = (a, b) => {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  };
  if (cmp(plistMin, nodeMin) < 0) {
    console.error(`[desktop:dmg] 错误：Armil.app LSMinimumSystemVersion (${plistMin}) 低于内嵌 Node 最低要求 (${nodeMin})`);
    process.exit(1);
  }
  console.log(`[desktop:dmg] 最低 macOS 版本校验通过：Info.plist=${plistMin} >= node minos=${nodeMin}`);
' "$APP_PATH" "$CORE_RES/bin/node"

echo "[desktop:dmg] 运行最终 Armil.app 内嵌运行时隔离自检（node:sqlite + 真实 PTY spawn）…"
(
  cd "$CORE_RES"
  env -i PATH="/usr/bin:/bin" HOME="${HOME:-/tmp}" "$CORE_RES/bin/node" -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (42);");
    if (db.prepare("SELECT x FROM t").get().x !== 42) process.exit(2);
    db.close();
    const pty = require("node-pty");
    const term = pty.spawn("/bin/echo", ["armil-pty-ok"], { cols: 80, rows: 24, cwd: "/tmp", env: { PATH: "/usr/bin:/bin" } });
    let out = "";
    term.onData(d => { out += d; });
    term.onExit(() => {
      if (!out.includes("armil-pty-ok")) { console.error("PTY output mismatch:", out); process.exit(3); }
      process.exit(0);
    });
    setTimeout(() => { console.error("PTY probe timeout"); process.exit(4); }, 5000);
  '
)

rm -rf "$STAGING_DIR" "$DMG_PATH"
mkdir -p "$STAGING_DIR" "$DMG_DIR"
ditto "$APP_PATH" "$STAGING_DIR/Armil.app"
ln -s /Applications "$STAGING_DIR/Applications"

hdiutil create \
  -volname "Armil ${VERSION}" \
  -srcfolder "$STAGING_DIR" \
  -ov \
  -format UDZO \
  "$DMG_PATH"

rm -rf "$STAGING_DIR"
hdiutil verify "$DMG_PATH"

RELEASE_DIR="$BUNDLE_ROOT/release"
ZIP_PATH="$RELEASE_DIR/Armil-darwin-${ARCH}.zip"
rm -rf "$RELEASE_DIR"
mkdir -p "$RELEASE_DIR"
cp "$DMG_PATH" "$RELEASE_DIR/$(basename "$DMG_PATH")"

echo "[desktop:dmg] 打包应用内自更新归档：$ZIP_PATH"
ditto -c -k --sequesterRsrc --keepParent "$APP_PATH" "$ZIP_PATH"

set -- manifest \
  --version "$VERSION" \
  --out-dir "$RELEASE_DIR" \
  --dmg "$RELEASE_DIR/$(basename "$DMG_PATH")" \
  --zip "$ZIP_PATH"
if [ -n "${ARMIL_RELEASE_REPO:-}" ]; then
  set -- "$@" --repo "$ARMIL_RELEASE_REPO"
fi
if [ -n "${ARMIL_RELEASE_NOTES:-}" ]; then
  set -- "$@" --notes "$ARMIL_RELEASE_NOTES"
fi
./node_modules/.bin/tsx "$root/scripts/ops/release.ts" "$@"

shasum -a 256 "$DMG_PATH" "$ZIP_PATH"
echo "[desktop:dmg] 完成：${DMG_PATH}"
echo "[desktop:dmg] 自更新发布目录已就绪：${RELEASE_DIR}（含 $(basename "$ZIP_PATH") / latest.json / SHA256SUMS）"
