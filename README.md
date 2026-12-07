# DSH Session Delete

Right-click a session in the DSH sidebar and choose **Delete session**. Confirm to permanently remove its local JSONL log generations, projection-cache record and timestamped cache backups, then clear its pinned, archived and workspace membership records. Storage errors are reported so you can retry.

Active or memory-resident sessions are protected. If a finished session is still resident, select another conversation, restart DSH and delete the target from the sidebar without reopening it. Avoid opening the target from another client during deletion.

Shared content-addressed attachments, user workspace files and exported copies are retained. DSH does not give this plugin an exclusive reference count for attachment objects. This command operates on one session at a time.

## Install

In DSH Desktop, add this repository as a Git plugin or select its local directory. Enable the bundle and reload the host. Host storage layout checked against DSH Desktop's bundled DSH 0.2.2-rc.5. Run the isolated regression tests with `node --test`.

## 中文

在侧栏右键选择「删除会话」并确认。插件永久删除该会话的新旧日志、投影缓存和缓存备份，并清理置顶、归档和工作区关联。存储错误会显示在界面中，可以重试。

运行中的会话和仍驻留在内存中的会话受保护。如果已结束的会话仍被占用，请先切换到其他会话，重启 DSH，再从侧栏直接删除目标会话。删除期间请勿在其他客户端打开目标会话。

共享附件、工作区文件和导出副本会保留。安装时在 DSH Desktop 中添加本 Git 仓库或选择本地目录，启用并重新加载宿主。

MIT
