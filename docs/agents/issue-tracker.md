# GitHub Issues

新任务、缺陷和规格使用 `qingqing-maker/sanguo-werewolf` 的 GitHub Issues，通过 `gh` 操作。根目录的 [TODO.md](../../TODO.md) 保留既有问题记录和验证结果。

## 常用操作

- 创建前运行 `gh repo view --json nameWithOwner`，核对目标为 `qingqing-maker/sanguo-werewolf`。
- 创建任务用 `gh issue create --repo qingqing-maker/sanguo-werewolf --title "<标题>" --body-file "<正文文件>"`。
- 读取任务用 `gh issue view <编号> --json number,title,body,labels,comments`。
- 查找任务用 `gh issue list --state open`，按需加 `--label` 或 `--state all`。
- 添加或移除标签用 `gh issue edit <编号> --add-label "<标签>"` 或 `--remove-label "<标签>"`。分诊状态见 [标签映射](triage-labels.md)。
- 用 `gh issue comment <编号> --body-file "<正文文件>"` 记录处理结果，再用 `gh issue close <编号>` 关闭。

## 父子任务和阻塞

- 创建子任务时加 `--parent <父任务编号>`，或用 `gh issue edit <父任务编号> --add-sub-issue <子任务编号>` 关联现有任务。
- 创建依赖任务时加 `--blocked-by <阻塞任务编号>`，或用 `gh issue edit <任务编号> --add-blocked-by <阻塞任务编号>` 补充依赖。
- 用 `gh api repos/qingqing-maker/sanguo-werewolf/issues/<编号> --jq .issue_dependencies_summary.blocked_by` 查询仍未解决的阻塞数量。

## Pull requests as a triage surface

**PRs as a request surface: no.**

日常分诊队列来自 Issues。需要辨认单独给出的编号时，先用 `gh pr view <编号>` 检查是否是 PR，再用 `gh issue view <编号>` 检查 Issue。

## Wayfinding operations

- 用带有 `wayfinder:map` 标签的 Issue 记录目标、备注和已作决定。以 GitHub 子任务关联决策票据。
- 票据按工作类型使用 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`。使用前补齐对应的标签。
- 用 `gh api --paginate repos/qingqing-maker/sanguo-werewolf/issues/<地图编号>/sub_issues` 读取子任务，按地图顺序取首个未关闭、未分派且无未解决阻塞的任务。
- 领取用 `gh issue edit <编号> --add-assignee @me`。完成后在任务记录结论并关闭，再把结论摘要和任务链接写入地图。
