#!/bin/sh
# 标准一键构建、签名部署 Armil.app 并可选同步平滑重启核心（CR-03 / pnpm app:deploy）
set -eu

root=$(cd "$(dirname "$0")/../.." && pwd)
APP_DIR="${HOME}/Applications"
CORE_LABEL="local.agent-os.core"
CORE_PORT=""
DO_PULL=0
SKIP_BUILD=0
DEFER_CORE_RESTART=0
FORCE_RESTART_CORE=0
NO_RESTART_CORE=0
NO_OPEN=0

usage() {
  cat <<'EOF'
用法：sh scripts/ops/deploy-app.sh [选项]

一键构建签名 Armil.app、原子部署至 Applications、校验签名，并按需平滑重启本机核心。

选项：
  --pull                 构建前先执行 git pull --ff-only
  --app-dir <目录>        指定部署目录（默认：~/Applications）
  --port <端口>           指定核心健康探活端口（默认自动探测或 17421）
  --defer-core-restart   仅部署新版 App，延迟重启核心（交由新版桌面端顶栏提示条一键重启）
  --force-restart-core   跳过交互确认，立即平滑重启 launchd 核心并等待 /api/v1/health 新 PID 就绪
  --no-restart-core      不重启核心（等效不触发 launchctl）
  --skip-build           跳过 pnpm desktop:build，直接部署现有 release 产物
  --no-open              部署完成后不自动重新打开 Armil.app
  -h, --help             显示本帮助信息
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --pull)
      DO_PULL=1
      shift
      ;;
    --app-dir)
      if [ "$#" -lt 2 ]; then
        echo "[app:deploy] 错误：--app-dir 缺少目录参数" >&2
        exit 2
      fi
      APP_DIR="$2"
      shift 2
      ;;
    --port)
      if [ "$#" -lt 2 ]; then
        echo "[app:deploy] 错误：--port 缺少端口参数" >&2
        exit 2
      fi
      CORE_PORT="$2"
      shift 2
      ;;
    --defer-core-restart)
      DEFER_CORE_RESTART=1
      shift
      ;;
    --force-restart-core)
      FORCE_RESTART_CORE=1
      shift
      ;;
    --no-restart-core)
      NO_RESTART_CORE=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --no-open)
      NO_OPEN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[app:deploy] 未知参数：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

detect_core_port() {
  if [ -n "$CORE_PORT" ]; then
    echo "$CORE_PORT"
    return
  fi
  plist="${HOME}/Library/LaunchAgents/${CORE_LABEL}.plist"
  if [ -f "$plist" ]; then
    cfg=$(awk '/TASK_CENTER_CONFIG/{getline; gsub(/.*<string>|<\/string>.*/, ""); print; exit}' "$plist" 2>/dev/null || true)
    if [ -n "$cfg" ] && [ -f "$cfg" ]; then
      port=$(node -e "try{const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(c.listen&&c.listen.port)console.log(c.listen.port);}catch{}" "$cfg" 2>/dev/null || true)
      if [ -n "$port" ]; then
        echo "$port"
        return
      fi
    fi
  fi
  echo "17421"
}

read_health_field() {
  url="$1"
  field="$2"
  curl -fsS --max-time 2 "$url" 2>/dev/null \
    | node -e "const fs=require('fs');try{const d=JSON.parse(fs.readFileSync(0,'utf8'));const path=process.argv[1].split('.');let cur=d;for(const k of path)cur=cur&&cur[k];if(cur!==undefined&&cur!==null)process.stdout.write(String(cur));}catch{}" "$field" 2>/dev/null || true
}

cd "$root"

if [ "$DO_PULL" -eq 1 ]; then
  echo "[app:deploy] 同步当前分支最新代码（git pull --ff-only）…"
  git pull --ff-only
fi

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "[app:deploy] 构建并签名桌面端（scripts/desktop-build.sh）…"
  sh "$root/scripts/desktop-build.sh"
fi

BUNDLE_DIR="$root/desktop/src-tauri/target/release/bundle/macos"
BUILT_APP="$BUNDLE_DIR/Armil.app"
if [ ! -d "$BUILT_APP" ]; then
  BUILT_APP=$(find "$BUNDLE_DIR" -maxdepth 1 -name '*.app' -type d 2>/dev/null | head -n 1 || true)
fi
if [ -z "$BUILT_APP" ] || [ ! -d "$BUILT_APP" ]; then
  echo "[app:deploy] 错误：未在 $BUNDLE_DIR 找到构建好的 .app 包" >&2
  exit 1
fi

APP_NAME=$(basename "$BUILT_APP")
TARGET_APP="$APP_DIR/$APP_NAME"
mkdir -p "$APP_DIR"

STAGING_APP="${APP_DIR}/.${APP_NAME}.staging.$$"
BACKUP_APP="${APP_DIR}/.${APP_NAME}.backup.$$"
rm -rf "$STAGING_APP" "$BACKUP_APP"

echo "[app:deploy] 原子部署 ${BUILT_APP} -> ${TARGET_APP}…"
ditto "$BUILT_APP" "$STAGING_APP"
if [ -d "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi
if mv "$STAGING_APP" "$TARGET_APP"; then
  rm -rf "$BACKUP_APP"
else
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP"
  fi
  rm -rf "$STAGING_APP"
  echo "[app:deploy] 错误：替换 ${TARGET_APP} 失败，已恢复旧版本" >&2
  exit 1
fi

echo "[app:deploy] 校验应用签名（codesign --verify --deep --strict）…"
codesign --verify --deep --strict "$TARGET_APP"
echo "[app:deploy] 签名校验通过：${TARGET_APP}"

PLIST_PATH="${HOME}/Library/LaunchAgents/${CORE_LABEL}.plist"
if [ "$DEFER_CORE_RESTART" -eq 1 ] || [ "$NO_RESTART_CORE" -eq 1 ]; then
  echo "[app:deploy] 已跳过核心立即重启；打开新版 ${APP_NAME} 后，若核心版本落后将由顶栏提示条引导一键平滑重启。"
elif [ -f "$PLIST_PATH" ]; then
  PORT=$(detect_core_port)
  HEALTH_URL="http://127.0.0.1:${PORT}/api/v1/health"
  PREV_PID=$(read_health_field "$HEALTH_URL" "runtime.pid")
  DO_RESTART=0
  if [ "$FORCE_RESTART_CORE" -eq 1 ]; then
    DO_RESTART=1
  elif [ -t 0 ]; then
    printf "[app:deploy] 是否立即平滑重启本机核心（%s，端口 %s）？[y/N] " "$CORE_LABEL" "$PORT"
    read -r ans || ans=""
    case "$ans" in
      y|Y|yes|YES) DO_RESTART=1 ;;
      *) DO_RESTART=0 ;;
    esac
  else
    echo "[app:deploy] 非交互终端且未指定 --force-restart-core，已安全延迟核心重启（可传 --force-restart-core 或在 App 顶栏一键重启）。"
  fi

  if [ "$DO_RESTART" -eq 1 ]; then
    UID_NUM=$(id -u)
    echo "[app:deploy] 重启 launchd 核心：gui/${UID_NUM}/${CORE_LABEL}（旧 PID=${PREV_PID:-unknown}）…"
    launchctl kickstart -k "gui/${UID_NUM}/${CORE_LABEL}"
    echo "[app:deploy] 等待新核心就绪（${HEALTH_URL}）…"
    i=0
    READY=0
    while [ "$i" -lt 25 ]; do
      sleep 1
      OK_VAL=$(read_health_field "$HEALTH_URL" "ok")
      NEW_PID=$(read_health_field "$HEALTH_URL" "runtime.pid")
      NEW_SCHEMA=$(read_health_field "$HEALTH_URL" "runtime.schemaVersion")
      NEW_VER=$(read_health_field "$HEALTH_URL" "runtime.coreVersion")
      if [ "$OK_VAL" = "true" ]; then
        if [ -z "$PREV_PID" ] || [ -z "$NEW_PID" ] || [ "$NEW_PID" != "$PREV_PID" ]; then
          echo "[app:deploy] 核心已就绪：v${NEW_VER:-?} schema=${NEW_SCHEMA:-?} pid=${NEW_PID:-?}"
          READY=1
          break
        fi
      fi
      i=$((i + 1))
    done
    if [ "$READY" -ne 1 ]; then
      echo "[app:deploy] 警告：25 秒内未等到新核心健康就绪，请检查 launchd 日志。" >&2
      exit 1
    fi
  fi
else
  echo "[app:deploy] 未检测到 ${PLIST_PATH}，跳过 launchd 核心重启（如在终端运行核心，请手动重跑 pnpm start:center）。"
fi

if [ "$NO_OPEN" -eq 0 ]; then
  echo "[app:deploy] 重新启动 ${TARGET_APP}…"
  open -a "$TARGET_APP"
fi

echo "[app:deploy] 完成。"
