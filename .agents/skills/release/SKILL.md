---
name: release
description: Armil 一键发版与 GitHub Release 发布工作流。当用户在对话中说“发版”、“发个新版本”、“发布到 GitHub Release”、“打个新包发出去”或调用 /release 时使用；全程基于 Git Tag (vX.Y.Z) 触发云端构建与应用内自更新，无需新建或切换分支。
---

# Armil 对话式发版工作流（零切分支 · Tag 驱动）

当用户要求发布新版本（或通过 `/release` 触发）时，按以下标准流程执行，**全程严禁新建 `release/X.Y.Z` 分支，也无需让用户切换分支**。

## 1. 分支与工作区原则

- **单一常驻主分支 + Git Tag 发版**：版本发布完全由 `vX.Y.Z` 标签触发 `.github/workflows/release.yml` 构建并发布 `Armil-<ver>-arm64.dmg`、`Armil-darwin-arm64.zip`、`latest.json` 与 `SHA256SUMS`。
- **支持主目录与 Armil Worktree（分离 `HEAD`）直发**：`scripts/ops/release.ts` 会自动识别当前分支或 `origin/HEAD` 默认主分支，校验远端快进安全后直接执行 `git push origin HEAD:refs/heads/<主分支>` 与 `git push origin vX.Y.Z`，无需切回主目录或切换分支。

## 2. 发版前门禁（必跑）

1. **检查工作区状态**：运行 `git status --short`。
   - 若当前会话有已完成但尚未提交的功能改动，先按常规规范提交功能代码（确保工作区干净），不要把业务改动混进 `chore(release): vX.Y.Z` 版本提交。
   - 若存在与本次发布无关的未完成脏改动，先向用户确认是否提交或暂存。
2. **执行快速质量门禁**：
   ```bash
   pnpm map:check
   pnpm build
   pnpm --filter agent-os-desktop build
   ```
   任一门禁失败必须先修复，严禁带病发版。

## 3. 版本号与更新说明确认

- 若用户已明确指定级别或版本号（如“发个 patch / 小版本” → `patch`，“发 1.1.0” → `1.1.0`），直接使用，不必多轮追问。
- 若用户仅说“发版”且当前包含较大新特性、无法确定是 `patch` 还是 `minor`，用一句话向用户确认目标版本号；默认常规修复/体验迭代优先推荐 `patch`。
- 根据 `git log $(git describe --tags --abbrev=0 2>/dev/null || echo HEAD~5)..HEAD --oneline` 提炼 1～4 条简明中文更新说明传入 `--notes`。

## 4. 执行发布与结果回报

1. 先用 `--dry-run` 核对目标版本号与推送目标分支：
   ```bash
   pnpm release <patch|minor|major|X.Y.Z> --dry-run --push
   ```
2. 正式执行打标与推送：
   ```bash
   pnpm release <patch|minor|major|X.Y.Z> --notes "<简明更新说明>" --push
   ```
3. 完成后向用户汇报：
   - 新版本号与标签（`vX.Y.Z`）及推送的常驻主分支（说明未切换/未新建分支）；
   - GitHub Actions 构建进度链接（`https://github.com/ll7224/Armil/actions`）与 Release 页面链接（`https://github.com/ll7224/Armil/releases/tag/vX.Y.Z`）；
   - 提醒若本机另有常驻主目录（如 `~/code/cheese-agent-os`），下次在该目录开发前执行一次 `git pull --ff-only` 即可同步版本号提交。
