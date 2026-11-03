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
exec pnpm --filter agent-os-desktop app:build
