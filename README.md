# dsh-session-delete

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) bundle that adds a red **Delete session** entry to the session sidebar's context menu. Deleting a session removes every local trace of it and prunes the sidebar row immediately.

English | [中文](#中文)

## What it does

Right-click a session in the sidebar and choose **删除会话** (Delete session). The plugin then:

1. **Refuses while the session is active** — same activity guard as the official archive action; stop or finish the session first.
2. **Deletes the session log file** via the host `sessionPersistence` service (and prunes the empty session directory).
3. **Deletes the projection-cache record** (`storages/session_projcache/sessions/<id>.json` plus timestamped backups).
4. **Detaches the session from every workspace** (unarchive/unpin first, then detach), so it disappears from grouped and ungrouped lists.
5. **Reclaims orphaned attachment objects** — only objects no surviving session references are removed; the step is fail-safe and never blocks the delete.
6. **Prunes the sidebar row instantly** by emitting the official `api-session/removed` wire event (cold sessions never dispose in-process, so without this the stale row would survive until a page reload).

Success and failure are reported as Chinese toasts; an active session is rejected with a clear message.

## Install

This is a **source bundle** (link-installed, not published to npm):

- DSH Desktop: **Plugins → Add plugin**, then pick this directory.
- Or from a shell with the `dsh` CLI: `dsh plugin add <path-to-this-directory>`.

The bundle registers the host service `sessionDelete` (remote method `deleteSession`) and the client context-menu contribution. No configuration is required.

## Requirements

A DSH installation providing the workspace registry, session persistence, and the session context-menu API (verified against the current Desktop release).

## Limitations

- Deletes local data only; nothing is removed from any remote server.
- Deletion is irreversible; the menu asks for confirmation before acting.

## License

MIT

---

## 中文

为 DeepSeek Harness (DSH) 侧栏会话右键菜单添加红色「删除会话」项的插件包。删除会话时会清除其全部本地数据，并立即从侧栏移除该行。

### 功能

右键侧栏会话 →「删除会话」，插件依次执行：

1. **会话活跃时拒绝删除**（与官方归档操作相同的守卫），需先停止或完成会话；
2. 通过宿主 `sessionPersistence` 服务**删除会话日志文件**，并清理空目录；
3. **删除投影缓存记录**（`storages/session_projcache/sessions/<id>.json` 及其时间戳备份）；
4. **从所有工作区解除关联**（先 unarchive/unpin 再 detach），分组与未分组列表同步消失；
5. **回收孤儿附件对象**——仅删除没有任何存活会话引用的对象；该步骤失败安全，绝不阻塞删除本身；
6. 通过官方 `api-session/removed` 事件**立即移除侧栏行**（冷会话不会在进程内 dispose，缺少该事件时陈旧行会残留到刷新页面为止）。

成功与失败均有中文提示；活跃会话会被明确拒绝。

### 安装

本包为**源码 bundle**（link 方式安装，不发布到 npm）：

- DSH Desktop：**插件 → 添加插件**，选择本目录即可；
- 或在带 `dsh` 命令行的终端执行：`dsh plugin add <本目录路径>`。

bundle 会注册宿主服务 `sessionDelete`（远程方法 `deleteSession`）与客户端右键菜单贡献，无需配置。

### 限制

- 仅删除本地数据，不会触碰任何远程服务端；
- 删除不可恢复，菜单操作前有确认步骤。

### 许可

MIT