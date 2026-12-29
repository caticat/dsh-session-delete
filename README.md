# DSH Session & Workspace Delete

> **Deprecated / 已废弃**
>
> This plugin has been superseded by **[dsh-session-manager](https://github.com/caticat/dsh-session-manager)**, which includes permanent session/workspace deletion alongside unified session & workspace search, alphabetical sidebar ordering, and workspace archive hiding. This repository will no longer receive updates.
>
> 本插件已废弃，功能已完整整合至 **[dsh-session-manager](https://github.com/caticat/dsh-session-manager)**（同时包含会话/工作区快搜、侧栏字母排序与工作区隐藏归档），后续不再更新。请卸载本插件并迁移至：
>
> ```sh
> dsh plugin --profile desktop add github:caticat/dsh-session-manager
> ```

Permanently delete individual sessions or batch-clear workspaces directly from the DeepSeek Harness sidebar, using a native-styled DSH confirmation modal (`shell.overlay`).

## Features

- **Delete session permanently**: Right-click any session → **Delete session permanently**.
  - Removes all log generations (`session.jsonl` / `session.vN.jsonl[.zstd]`), POSIX `session.lock`, and empty session/project directories.
  - Cleans projection cache records and `.bak.*` backups, pinned/archived flags, and workspace membership.
  - Cascades to linked subagent sessions, deletes session-targeted scheduled tasks, removes session spill files, and garbage-collects chat attachments (uploaded files & images) that are no longer referenced by any surviving session.
  - Automatically releases idle resident sessions; for active sessions, displays running work in the modal and offers **Stop & delete**.
- **Delete workspace & sessions**: Right-click any workspace → **Delete workspace & sessions**.
  - Batch-deletes all sessions in the workspace and removes the workspace from the sidebar (or optionally keeps the workspace and clears only its sessions).
  - Supports stopping active sessions or skipping them safely.
- **Purge archived sessions**: Shown on workspaces that contain archived sessions to permanently clean archived history in one step.
- **Safety guarantees**: Never touches your project directory or files saved outside DSH storage. Attachment GC is fail-closed—if any surviving log cannot be inspected, shared attachments are preserved.

## 中文

在侧栏对会话或工作区右键，使用与 DSH 界面风格一致的原生弹窗执行彻底删除：

- **永久删除会话**：清理全部新旧版本日志（含 v0 `session.jsonl` 及 `vN`）、投影缓存与备份、关联子智能体、指向该会话的定时任务、溢出临时文件，并自动扫描引用回收不再被其他会话使用的对话上传附件/图片，同时清理空目录不留尾巴。若会话正在运行，弹框会列出活动项并提供「停止并删除」。
- **删除工作区并清空会话**：一键清空工作区下全部会话并移除工作区条目（可选保留工作区仅清会话；绝不删除硬盘上的项目代码目录）。
- **清理已归档会话**：当工作区存在已归档会话时显示，支持一键永久清理已归档记录。

## Test

```sh
node --test session-delete.test.js
```

MIT
