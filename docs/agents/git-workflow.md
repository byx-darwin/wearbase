# Git、评审和交付

## 分支与提交

- 用户指定的仓库、目标分支和工作树优先。先确认当前分支、上游、已暂存、未暂存和未跟踪的文件。已存在同一任务的工作树时先核实使用情况。
- 发起 PR 前核对远端仓库及目标分支。未指定时用 `git ls-remote --symref origin HEAD` 读取远端默认分支。离线时 `git symbolic-ref refs/remotes/origin/HEAD` 只能说明缓存状态。无法确认时先完成本地检查，保留远端操作。
- [构建工作流](../../.github/workflows/build.yml)对目标为 `dev` 或 `main` 的 PR 执行检查。其他目标要明确说明实际 CI 覆盖。使用 Conventional Commits，经授权后只暂存本次文件并核对 `git diff --cached`。保留其他人的暂存内容和 hooks。
- 推送后核对远端提交号。评审时记录基线、变更范围、可复现问题及验证缺口。合并前确认检查对应当前 PR 最新提交。合并后先核对目标分支实际包含的改动，再执行已授权的同步与清理。压缩合并和拣选需核对实际差异。

## 发布和清理

发布按[发布清单](../release.md)核对获批提交和标签。使用[部署说明](../deployment.md)校验同版本的前后端产物。发版、推送、部署与清理分别以用户授权为准。

移除分支或工作树前检查 `git worktree list --porcelain` 和目标目录的 `git status --short --ignored`。核对其他会话、运行进程、挂载和仍需保留的验收资料，确认移除不会影响使用方。
