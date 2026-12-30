#!/bin/sh
# 构建偃师（pnpm desktop:build，#138）
#
# 偃师把管理员令牌存在钥匙串里。钥匙串按「分区」认程序：带 Apple 团队 ID 的签名登记为 teamid:<团队>，
# 重新构建也不变；没有团队 ID 的签名（ad-hoc、自签名证书）只能按每个构建的代码指纹 cdhash 登记，
# 所以每次重新构建后都要重新授权。
#
# 因此优先用登录钥匙串里的「Apple Development」证书签名（免费 Apple ID 在 Xcode → 设置 → Accounts →
# Manage Certificates → + → Apple Development 生成）；没有时照常以 ad-hoc 签名构建，只给出提示。
# 已设置 APPLE_SIGNING_IDENTITY 时沿用它（例如 Developer ID）。
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)

# 登录钥匙串里 Apple Development 证书的 SHA-1 指纹：优先系统判为有效的，按指纹指定以免同名证书冲突
apple_development() {
  for flag in -v ''; do
    hit=$(security find-identity -p codesigning $flag "$HOME/Library/Keychains/login.keychain-db" 2>/dev/null \
      | awk '/"Apple Development: / { print $2; exit }')
    if [ -n "$hit" ]; then echo "$hit"; return; fi
  done
}

if [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  identity=$(apple_development)
  if [ -n "$identity" ]; then
    APPLE_SIGNING_IDENTITY="$identity"
    export APPLE_SIGNING_IDENTITY
    echo "[desktop:build] 使用 Apple Development 证书签名（SHA-1 ${identity}）"
  else
    echo "[desktop:build] 没有 Apple Development 证书，使用 ad-hoc 签名：每次重新构建后，偃师第一次读取钥匙串都会再次要求授权。"
    echo "[desktop:build] 在 Xcode → 设置 → Accounts 登录 Apple ID，Manage Certificates → + → Apple Development 生成证书后可避免（#138）。"
  fi
else
  echo "[desktop:build] 使用 APPLE_SIGNING_IDENTITY=${APPLE_SIGNING_IDENTITY}"
fi

cd "$root"

if [ "${ARMIL_SKIP_SIDECAR_CORE:-0}" != "1" ]; then
  echo "[desktop:build] 打包内嵌托管核心（scripts/ops/bundle-sidecar-core.mjs）…"
  node "$root/scripts/ops/bundle-sidecar-core.mjs"
fi

pnpm --filter agent-os-desktop app:build

APP_BUNDLE="$root/desktop/src-tauri/target/release/bundle/macos/Armil.app"
CORE_RES="$APP_BUNDLE/Contents/Resources/core"
if [ "${ARMIL_SKIP_SIDECAR_CORE:-0}" != "1" ]; then
  TARGET_ARCH=$(uname -m)
  NODE_PREBUILD="darwin-${TARGET_ARCH}"
  if [ "$TARGET_ARCH" = "x86_64" ]; then
    NODE_PREBUILD="darwin-x64"
  fi
  for required in \
    "$CORE_RES/bin/node" \
    "$CORE_RES/package.json" \
    "$CORE_RES/manifest.json" \
    "$CORE_RES/dist/task-center/main.js" \
    "$CORE_RES/dist/task-center/interactive-index-worker.js" \
    "$CORE_RES/dist/task-center/openapi.json.gz" \
    "$CORE_RES/dist/task-center/token-cli.js" \
    "$CORE_RES/scripts/cockpit/agent-os-relay" \
    "$CORE_RES/scripts/cockpit/local-snapshots.cjs" \
    "$CORE_RES/scripts/cockpit/yanshi-collab.cjs" \
    "$CORE_RES/scripts/cockpit/yanshi-collab-mcp.cjs" \
    "$CORE_RES/scripts/cockpit/steward-node-test.cjs" \
    "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/pty.node" \
    "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/spawn-helper"; do
    if [ ! -f "$required" ]; then
      echo "[desktop:build] 错误：最终 Armil.app 缺少必需内嵌核心文件：$required" >&2
      exit 1
    fi
  done

  # 确认内嵌 Node 二进制不依赖任何非系统动态库（跳过 otool -L 第一行自身路径，确保干净 Mac 可移植）
  if otool -L "$CORE_RES/bin/node" | tail -n +2 | grep -E '/opt/homebrew|/usr/local|/Users/' >/dev/null 2>&1; then
    echo "[desktop:build] 错误：内嵌 Node 链接了非系统动态库，无法跨机分发：" >&2
    otool -L "$CORE_RES/bin/node" >&2
    exit 1
  fi

  # P2-04 门禁：确认 Info.plist 声明的 LSMinimumSystemVersion 不低于内嵌 Node Mach-O 要求的 minos
  node -e '
    const { execFileSync } = require("node:child_process");
    const appPath = process.argv[1];
    const nodeBin = process.argv[2];
    const plistMin = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :LSMinimumSystemVersion", `${appPath}/Contents/Info.plist`], { encoding: "utf8" }).trim();
    const otoolOut = execFileSync("otool", ["-l", nodeBin], { encoding: "utf8" });
    const match = otoolOut.match(/\bminos\s+([0-9]+(?:\.[0-9]+)*)/);
    if (!match) { console.error("[desktop:build] 无法解析内嵌 Node 的 minos"); process.exit(1); }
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
      console.error(`[desktop:build] 错误：Armil.app LSMinimumSystemVersion (${plistMin}) 低于内嵌 Node 最低要求 (${nodeMin})`);
      process.exit(1);
    }
    console.log(`[desktop:build] 最低 macOS 版本校验通过：Info.plist=${plistMin} >= node minos=${nodeMin}`);
  ' "$APP_BUNDLE" "$CORE_RES/bin/node"

  SIGN_ID="${APPLE_SIGNING_IDENTITY:--}"
  NODE_ENT="$root/desktop/src-tauri/NodeEntitlements.plist"
  APP_ENT="$root/desktop/src-tauri/Entitlements.plist"

  chmod 755 "$CORE_RES/bin/node"
  chmod 755 "$CORE_RES/scripts/cockpit/agent-os-relay"
  chmod 755 "$CORE_RES/scripts/cockpit/yanshi-collab.cjs"
  chmod 755 "$CORE_RES/scripts/cockpit/yanshi-collab-mcp.cjs"
  chmod 755 "$CORE_RES/scripts/cockpit/steward-node-test.cjs"
  chmod 755 "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/spawn-helper"

  echo "[desktop:build] 对内嵌核心二进制执行自底向上代码签名（identity=${SIGN_ID}）…"
  sign_nested() {
    target="$1"
    ent="${2:-}"
    if [ "$SIGN_ID" = "-" ]; then
      if [ -n "$ent" ]; then
        codesign --force --sign - --entitlements "$ent" "$target"
      else
        codesign --force --sign - "$target"
      fi
    else
      if [ -n "$ent" ]; then
        codesign --force --sign "$SIGN_ID" --options runtime --entitlements "$ent" "$target"
      else
        codesign --force --sign "$SIGN_ID" --options runtime "$target"
      fi
    fi
  }

  sign_nested "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/pty.node"
  sign_nested "$CORE_RES/node_modules/node-pty/prebuilds/${NODE_PREBUILD}/spawn-helper"
  sign_nested "$CORE_RES/bin/node" "$NODE_ENT"

  # 重新封签主程序与外层 .app，保证整包 Sealed Resources 与嵌套签名严格一致
  if [ "$SIGN_ID" = "-" ]; then
    codesign --force --sign - --entitlements "$APP_ENT" "$APP_BUNDLE/Contents/MacOS/agent-os-desktop"
    codesign --force --sign - --entitlements "$APP_ENT" "$APP_BUNDLE"
  else
    codesign --force --sign "$SIGN_ID" --options runtime --entitlements "$APP_ENT" "$APP_BUNDLE/Contents/MacOS/agent-os-desktop"
    codesign --force --sign "$SIGN_ID" --options runtime --entitlements "$APP_ENT" "$APP_BUNDLE"
  fi
  codesign --verify --deep --strict "$APP_BUNDLE"
  codesign -d --entitlements :- "$CORE_RES/bin/node" 2>&1 | grep -q "com.apple.security.cs.allow-jit"
  echo "[desktop:build] 内嵌核心与 Armil.app 整包签名与 JIT 授权校验通过。"
fi
