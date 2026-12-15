/*
 * Session Delete — browser plugin.
 *
 * Mounts remote descriptors under `sessionDelete/*`, registers a native-styled
 * DSH confirmation modal in `shell.overlay`, and adds destructive context-menu
 * entries on both session rows and workspace headers.
 */
window.__ModuleLoader__.load({
  id: '@local/session-delete',
  factory(require) {
    const NS = 'sessionDelete';
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;

    // Self-contained inline SVG icons (do not require private primitives).
    function TrashIcon(props) {
      const size = (props && props.size) || 16;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M3 6h18' }),
        h('path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }),
        h('path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }),
        h('path', { d: 'M10 11v6' }),
        h('path', { d: 'M14 11v6' }));
    }

    function SweepIcon(props) {
      const size = (props && props.size) || 16;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M10 11v6' }),
        h('path', { d: 'M14 11v6' }),
        h('path', { d: 'M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12' }),
        h('path', { d: 'M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3' }));
    }

    function CloseIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M3.5 3.5l9 9' }),
        h('path', { d: 'M12.5 3.5l-9 9' }));
    }

    const DICTIONARIES = {
      zh: {
        'menu.deleteSession': '永久删除会话',
        'menu.deleteWorkspaceAll': '删除工作区并清空会话',
        'menu.clearWorkspaceArchived': '清理已归档会话',
        'menu.deleteFailed': '删除失败',
        'dialog.close': '关闭',
        'dialog.cancel': '取消',
        'dialog.loading': '正在检查会话状态…',
        'dialog.session.title': '永久删除会话',
        'dialog.session.desc': '将永久删除「{title}」的本地记录、缓存及独占对话附件，此操作无法撤销。工作区中的原始文件不受影响。',
        'dialog.session.subagents': '同时清理 {n} 个关联子智能体会话。',
        'dialog.session.activeWarn': '此会话当前仍有运行中的任务：',
        'dialog.session.confirm': '永久删除',
        'dialog.session.stopAndConfirm': '停止并删除',
        'dialog.session.deleting': '正在删除并清理磁盘数据…',
        'dialog.workspace.title': '删除工作区并清空会话',
        'dialog.workspace.desc': '将从列表移除工作区「{title}」，并永久删除其下全部 {n} 个会话的本地记录、缓存与独占对话附件。磁盘上的项目代码目录不会被删除。',
        'dialog.workspace.emptyDesc': '工作区「{title}」下暂无会话，将仅从工作区列表中移除。磁盘上的项目代码目录不会被删除。',
        'dialog.workspace.archivedTitle': '清理已归档会话',
        'dialog.workspace.archivedDesc': '将永久删除工作区「{title}」下 {n} 个已归档会话的本地记录、缓存与独占对话附件。此操作无法撤销。',
        'dialog.workspace.archivedEmpty': '工作区「{title}」下没有已归档会话。',
        'dialog.workspace.activeWarn': '其中有 {n} 个会话仍在运行中。勾选下方选项可先停止再一并删除，否则将跳过它们。',
        'dialog.workspace.stopActiveLabel': '停止运行中的会话并一并删除',
        'dialog.workspace.keepWorkspaceLabel': '保留工作区本身，仅清空其中会话',
        'dialog.workspace.confirmDeleteAll': '删除工作区和会话',
        'dialog.workspace.confirmClearOnly': '清空会话',
        'dialog.workspace.confirmClearArchived': '清理已归档会话',
        'dialog.workspace.deleting': '正在批量清理，请稍候…',
        'activity.turn': '进行中的对话回合',
        'activity.subagent': '{n} 个运行中的子智能体：{names}',
        'activity.job': '{n} 个后台任务：{names}',
        'activity.schedule': '{n} 条定时任务：{names}',
        'activity.other': '{n} 项运行中工作（{kind}）',
        'activity.sep': '、',
        'toast.sessionDeleted': '会话已永久删除',
        'toast.sessionDeletedFreed': '会话已永久删除（释放 {size}）',
        'toast.workspaceDeleted': '已移除工作区并清理 {n} 个会话',
        'toast.workspaceDeletedFreed': '已移除工作区并清理 {n} 个会话（释放 {size}）',
        'toast.workspaceCleared': '已清理 {n} 个会话',
        'toast.workspaceClearedFreed': '已清理 {n} 个会话（释放 {size}）',
        'toast.workspacePartial': '已清理 {ok} 个会话，{fail} 个失败（工作区已保留）',
        'error.notMounted': '删除服务尚未就绪，请刷新页面后重试。',
        'error.SESSION_DELETE_INVALID_ID': '无效的会话 ID。',
        'error.SESSION_DELETE_ACTIVE': '会话仍在运行或等待交互，请先停止后再试。',
        'error.SESSION_DELETE_RELEASE_UNSUPPORTED': '无法安全释放此会话，请检查 DSH 与插件版本。',
        'error.SESSION_DELETE_STILL_RESIDENT': '会话尚未释放，请稍后重试。',
        'error.SESSION_DELETE_LOCATION_MISMATCH': '无法确认会话日志位置，已停止删除。',
        'error.SESSION_DELETE_LOG_CHANGED': '会话日志已发生变化，请重试。',
        'error.SESSION_DELETE_REOPENED': '会话已重新打开，请重试。',
        'error.WORKSPACE_NOT_FOUND': '未找到该工作区。',
      },
      en: {
        'menu.deleteSession': 'Delete session permanently',
        'menu.deleteWorkspaceAll': 'Delete workspace & sessions',
        'menu.clearWorkspaceArchived': 'Purge archived sessions',
        'menu.deleteFailed': 'Delete failed',
        'dialog.close': 'Close',
        'dialog.cancel': 'Cancel',
        'dialog.loading': 'Checking session status…',
        'dialog.session.title': 'Delete session permanently',
        'dialog.session.desc': 'Permanently removes local logs, cache, and exclusive chat attachments for “{title}”. This cannot be undone. Files in your workspace folder are never touched.',
        'dialog.session.subagents': '{n} linked subagent session(s) will also be removed.',
        'dialog.session.activeWarn': 'This session still has active work:',
        'dialog.session.confirm': 'Delete permanently',
        'dialog.session.stopAndConfirm': 'Stop & delete',
        'dialog.session.deleting': 'Deleting session and cleaning disk data…',
        'dialog.workspace.title': 'Delete workspace & sessions',
        'dialog.workspace.desc': 'Removes “{title}” from the workspace list and permanently deletes all {n} session(s) along with their local logs, cache, and exclusive chat attachments. Your project folder on disk is kept.',
        'dialog.workspace.emptyDesc': '“{title}” has no sessions and will simply be removed from the workspace list. Your project folder on disk is kept.',
        'dialog.workspace.archivedTitle': 'Purge archived sessions',
        'dialog.workspace.archivedDesc': 'Permanently deletes {n} archived session(s) in “{title}” along with their local logs, cache, and exclusive chat attachments. This cannot be undone.',
        'dialog.workspace.archivedEmpty': 'No archived sessions in “{title}”.',
        'dialog.workspace.activeWarn': '{n} session(s) are currently active. Check the option below to stop and remove them, or leave unchecked to skip.',
        'dialog.workspace.stopActiveLabel': 'Stop active sessions and delete them too',
        'dialog.workspace.keepWorkspaceLabel': 'Keep the workspace itself, clear sessions only',
        'dialog.workspace.confirmDeleteAll': 'Delete workspace & sessions',
        'dialog.workspace.confirmClearOnly': 'Clear sessions',
        'dialog.workspace.confirmClearArchived': 'Purge archived',
        'dialog.workspace.deleting': 'Cleaning sessions, please wait…',
        'activity.turn': 'Active conversation turn',
        'activity.subagent': '{n} running subagent(s): {names}',
        'activity.job': '{n} background job(s): {names}',
        'activity.schedule': '{n} scheduled task(s): {names}',
        'activity.other': '{n} active task(s) ({kind})',
        'activity.sep': ', ',
        'toast.sessionDeleted': 'Session permanently deleted',
        'toast.sessionDeletedFreed': 'Session deleted ({size} freed)',
        'toast.workspaceDeleted': 'Workspace removed and {n} session(s) deleted',
        'toast.workspaceDeletedFreed': 'Workspace removed, {n} session(s) deleted ({size} freed)',
        'toast.workspaceCleared': '{n} session(s) deleted',
        'toast.workspaceClearedFreed': '{n} session(s) deleted ({size} freed)',
        'toast.workspacePartial': '{ok} deleted, {fail} failed (workspace kept)',
        'error.notMounted': 'Delete service is not ready yet. Refresh the page and try again.',
        'error.SESSION_DELETE_INVALID_ID': 'Invalid session ID.',
        'error.SESSION_DELETE_ACTIVE': 'Session is still running or awaiting input. Stop it first.',
        'error.SESSION_DELETE_RELEASE_UNSUPPORTED': 'Cannot safely release this session. Check DSH and plugin versions.',
        'error.SESSION_DELETE_STILL_RESIDENT': 'Session has not finished releasing. Try again shortly.',
        'error.SESSION_DELETE_LOCATION_MISMATCH': 'Could not verify session log location. Aborted.',
        'error.SESSION_DELETE_LOG_CHANGED': 'Session log changed during deletion. Please retry.',
        'error.SESSION_DELETE_REOPENED': 'Session was reopened during deletion. Please retry.',
        'error.WORKSPACE_NOT_FOUND': 'Workspace not found.',
      },
      ja: {
        'menu.deleteSession': 'セッションを完全に削除',
        'menu.deleteWorkspaceAll': 'ワークスペースとセッションを削除',
        'menu.clearWorkspaceArchived': 'アーカイブ済みセッションを削除',
        'menu.deleteFailed': '削除に失敗しました',
      },
      es: {
        'menu.deleteSession': 'Eliminar sesión permanentemente',
        'menu.deleteWorkspaceAll': 'Eliminar espacio y sesiones',
        'menu.clearWorkspaceArchived': 'Purgar sesiones archivadas',
        'menu.deleteFailed': 'Error al eliminar',
      },
      fr: {
        'menu.deleteSession': 'Supprimer définitivement la session',
        'menu.deleteWorkspaceAll': 'Supprimer l’espace et ses sessions',
        'menu.clearWorkspaceArchived': 'Purger les sessions archivées',
        'menu.deleteFailed': 'Échec de la suppression',
      },
      de: {
        'menu.deleteSession': 'Sitzung endgültig löschen',
        'menu.deleteWorkspaceAll': 'Arbeitsbereich & Sitzungen löschen',
        'menu.clearWorkspaceArchived': 'Archivierte Sitzungen bereinigen',
        'menu.deleteFailed': 'Löschen fehlgeschlagen',
      },
      ru: {
        'menu.deleteSession': 'Удалить сессию навсегда',
        'menu.deleteWorkspaceAll': 'Удалить проект и сессии',
        'menu.clearWorkspaceArchived': 'Очистить архивные сессии',
        'menu.deleteFailed': 'Ошибка удаления',
      },
      pt: {
        'menu.deleteSession': 'Excluir sessão permanentemente',
        'menu.deleteWorkspaceAll': 'Excluir espaço e sessões',
        'menu.clearWorkspaceArchived': 'Limpar sessões arquivadas',
        'menu.deleteFailed': 'Falha ao excluir',
      },
    };
    // Fill missing keys in non-zh/en locales from en so every locale renders cleanly.
    for (const lang of Object.keys(DICTIONARIES)) {
      if (lang === 'zh' || lang === 'en') continue;
      DICTIONARIES[lang] = Object.assign({}, DICTIONARIES.en, DICTIONARIES[lang]);
    }

    // Native DSH Modal & Button CSS (exact visual match to WorkspaceDialogs / ArchiveSession).
    const CSS = `
@keyframes dsd-modal-enter {
  from { opacity: 0; }
  to { opacity: 1; }
}
.dsd-root {
  pointer-events: auto;
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
  font-family: var(--dsw-font-family);
}
.dsd-mask {
  position: absolute;
  inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  backdrop-filter: var(--dsw-mask-blur, blur(2px));
}
.dsd-mask::after {
  content: "";
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.24));
  animation: dsd-modal-enter var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, ease);
}
.dsd-dialog {
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 20px;
  width: min(400px, 100%);
  padding: 0 0 24px;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.08));
  border-radius: var(--dsw-radius-panel, 28px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base));
  box-shadow: var(--dsw-elevation-prominent, 0 12px 36px rgba(0, 0, 0, 0.22));
  animation: dsd-modal-enter var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, ease);
}
.dsd-dialog:focus {
  outline: none;
}
.dsd-content {
  display: flex;
  flex-direction: column;
  width: 100%;
}
.dsd-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 22px 14px 12px 24px;
}
.dsd-title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsd-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
.dsd-close:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsd-close:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsd-close:focus-visible,
.dsd-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsd-desc {
  margin: 0;
  padding: 0 24px;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsd-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  margin-top: 12px;
  padding: 0 24px;
}
.dsd-note {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.dsd-warn-box {
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.1));
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.dsd-activity-list {
  margin: 6px 0 0;
  padding-left: 18px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.dsd-activity-list li {
  overflow-wrap: anywhere;
}
.dsd-check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  user-select: none;
}
.dsd-check-row input {
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--dsw-alias-state-business-primary);
  cursor: pointer;
}
.dsd-status {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsd-error {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
}
.dsd-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 0 24px;
}
.dsd-btn {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 36px;
  padding: 0 14px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3));
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsd-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsd-btn:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}
.dsd-btn-danger:not(:disabled) {
  color: var(--dsw-alias-state-error-primary);
}
.dsd-btn-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover));
}
@media (prefers-reduced-motion: reduce) {
  .dsd-mask::after,
  .dsd-dialog {
    animation: none;
  }
}
`;

    // ---- Strict wire codecs (works with or without zod) ----
    const validateNonEmptyString = (name) => (value) => {
      if (typeof value !== 'string' || value === '') {
        throw new TypeError(`${name} must be a non-empty string`);
      }
      return value;
    };
    const validateAnyObject = (name) => (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${name} must be an object`);
      }
      return value;
    };
    const validateOptionalObject = (name) => (value) => {
      if (value === undefined) return {};
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${name} must be an object`);
      }
      return value;
    };

    let zod = null;
    try {
      zod = require('zod');
    } catch {
      zod = null;
    }

    const strictCodec = (typeSymbol, validate, schema) => ({
      mode: 'strict',
      typeSymbol,
      create: () => schema ?? { parse: validate },
      encode: validate,
      decode: validate,
    });

    const passthroughObjSchema = zod ? zod.record(zod.string(), zod.any()) : null;
    const nonEmptyStrSchema = zod ? zod.string().min(1) : null;
    const sessionOptionsSchema = zod ? zod.object({ stopActivity: zod.boolean().optional() }).optional() : null;
    const deleteWorkspaceReqSchema = zod ? zod.object({
      workspaceId: zod.string().min(1),
      mode: zod.enum(['delete-workspace-and-sessions', 'clear-sessions', 'clear-archived']).optional(),
      stopActivity: zod.boolean().optional(),
    }) : null;
    const sessionSummarySchema = zod ? zod.object({
      sessionId: zod.string(),
      logDeleted: zod.boolean(),
      cacheDeleted: zod.boolean(),
      detached: zod.boolean(),
      subagentsRemoved: zod.number(),
      schedulesRemoved: zod.number(),
      spillsRemoved: zod.number(),
      attachmentsRemoved: zod.number(),
      attachmentsSkipped: zod.boolean(),
      bytesFreed: zod.number(),
      clientNotified: zod.boolean(),
    }) : null;

    const CONTRIBUTION = {
      package: '@local/session-delete',
      descriptors: [
        {
          id: '@local/session-delete#sessionDelete/inspectSession',
          service: 'sessionDelete',
          namespace: 'sessionDelete',
          method: 'inspectSession',
          description: 'Inspect a session before permanent deletion.',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'sessionId',
              wire: 'sessionId',
              source: 'json',
              codec: strictCodec('sessionId', validateNonEmptyString('sessionId'), nonEmptyStrSchema),
              description: 'Identifier of the session to inspect.',
            },
          ],
          result: {
            ...strictCodec('inspectSessionResult', validateAnyObject('inspectSessionResult'), passthroughObjSchema),
            description: 'Inspection snapshot.',
          },
        },
        {
          id: '@local/session-delete#sessionDelete/inspectWorkspace',
          service: 'sessionDelete',
          namespace: 'sessionDelete',
          method: 'inspectWorkspace',
          description: 'Inspect a workspace before batch session deletion.',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'workspaceId',
              wire: 'workspaceId',
              source: 'json',
              codec: strictCodec('workspaceId', validateNonEmptyString('workspaceId'), nonEmptyStrSchema),
              description: 'Identifier of the workspace to inspect.',
            },
          ],
          result: {
            ...strictCodec('inspectWorkspaceResult', validateAnyObject('inspectWorkspaceResult'), passthroughObjSchema),
            description: 'Workspace inspection snapshot.',
          },
        },
        {
          id: '@local/session-delete#sessionDelete/deleteSession',
          service: 'sessionDelete',
          namespace: 'sessionDelete',
          method: 'deleteSession',
          description: 'Permanently delete a session and all of its local data.',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'sessionId',
              wire: 'sessionId',
              source: 'json',
              codec: strictCodec('sessionId', validateNonEmptyString('sessionId'), nonEmptyStrSchema),
              description: 'Identifier of the session to delete.',
            },
            {
              name: 'options',
              wire: 'options',
              source: 'json',
              optional: true,
              codec: strictCodec('deleteSessionOptions', validateOptionalObject('options'), sessionOptionsSchema),
              description: 'Optional deletion flags.',
            },
          ],
          result: {
            ...strictCodec('deleteSummary', validateAnyObject('deleteSummary'), sessionSummarySchema),
            description: 'Deletion summary.',
          },
        },
        {
          id: '@local/session-delete#sessionDelete/deleteWorkspace',
          service: 'sessionDelete',
          namespace: 'sessionDelete',
          method: 'deleteWorkspace',
          description: 'Clear sessions in a workspace and optionally remove the workspace registration.',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'request',
              wire: 'request',
              source: 'json',
              codec: strictCodec('deleteWorkspaceRequest', validateAnyObject('request'), deleteWorkspaceReqSchema),
              description: 'Workspace deletion request.',
            },
          ],
          result: {
            ...strictCodec('deleteWorkspaceSummary', validateAnyObject('deleteWorkspaceSummary'), passthroughObjSchema),
            description: 'Workspace deletion summary.',
          },
        },
      ],
    };

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '';
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }

    function translateHostError(error, t) {
      const raw = error instanceof Error ? error.message : String(error);
      const match = /^\[([A-Z0-9_]+)\]\s*(.*)$/.exec(raw);
      if (match) {
        const key = 'error.' + match[1];
        const localized = t(key);
        if (localized && localized !== key) return localized;
        return match[2] || raw;
      }
      return raw;
    }

    function formatActivityLine(entry, t) {
      const items = Array.isArray(entry?.items) ? entry.items : [];
      const n = items.length;
      const names = items.map(it => it.label || it.id).join(t('activity.sep'));
      switch (entry?.kind) {
        case 'turn': return t('activity.turn');
        case 'subagent': return t('activity.subagent', { n, names });
        case 'job': return t('activity.job', { n, names });
        case 'schedule': return t('activity.schedule', { n, names });
        default: return t('activity.other', { kind: String(entry?.kind || 'work'), n: Math.max(1, n) });
      }
    }

    // Tiny observable store for the confirmation dialog request.
    function createModalStore() {
      let current = null;
      const listeners = new Set();
      return {
        getSnapshot: () => current,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        set: (next) => {
          current = next;
          for (const fn of listeners) fn();
        },
      };
    }

    // Try to navigate away if the deleted session(s) include the currently viewed main session.
    function clearCurrentSelectionIfDeleted(ctx, deletedIds) {
      try {
        const deletedSet = new Set(deletedIds);
        const sessionsSvc = ctx.get('sessions');
        const list = sessionsSvc?.list?.getSnapshot?.();
        if (!list || !list.byId) return;
        const currentEntry = Object.values(list.byId).find(s => (s?.retainedBy?.mainView ?? 0) > 0);
        if (!currentEntry || !deletedSet.has(currentEntry.id)) return;
        const uiWorkspace = ctx.get('uiWorkspace');
        const workspacesSvc = ctx.get('workspaces');
        const wsSnap = workspacesSvc?.list?.getSnapshot?.();
        const archived = new Set(wsSnap?.archivedSessionIds ?? []);
        // Find another surviving non-archived session to open, else clear mainView.
        const fallback = (list.ids ?? []).find(sid => !deletedSet.has(sid) && !archived.has(sid));
        if (fallback && typeof uiWorkspace?.openSession === 'function') {
          uiWorkspace.openSession(fallback);
          return;
        }
        const survivingWs = (wsSnap?.items ?? []).find(w => w && w.workspaceId);
        if (survivingWs && typeof uiWorkspace?.startSession === 'function') {
          uiWorkspace.startSession(survivingWs.workspaceId);
          return;
        }
        const layout = ctx.get('layout');
        if (typeof layout?.selectPanel === 'function') layout.selectPanel(null);
      } catch {
        // Non-fatal navigation cleanup.
      }
    }

    function DeleteConfirmDialog({ useRequest, closeRequest, getNamespace, onAfterDelete, notify, t }) {
      const request = useRequest(s => s);
      if (!request) return null;
      const key = request.kind === 'session'
        ? `session:${request.sessionId}`
        : `workspace:${request.workspaceId}:${request.mode}`;
      return h(DeleteConfirmForm, {
        key,
        request,
        onClose: closeRequest,
        getNamespace,
        onAfterDelete,
        notify,
        t,
      });
    }

    function DeleteConfirmForm({ request, onClose, getNamespace, onAfterDelete, notify, t }) {
      const [loading, setLoading] = useState(true);
      const [info, setInfo] = useState(null);
      const [deleting, setDeleting] = useState(false);
      const [error, setError] = useState(null);
      const [stopActive, setStopActive] = useState(false);
      const [keepWorkspace, setKeepWorkspace] = useState(false);
      const cancelBtnRef = useRef(null);
      const dialogRef = useRef(null);

      // Inspect target when dialog mounts.
      useEffect(() => {
        let alive = true;
        const ns = getNamespace();
        if (!ns) {
          setLoading(false);
          setError(t('error.notMounted'));
          return () => { alive = false; };
        }
        const promise = request.kind === 'session'
          ? ns.inspectSession(request.sessionId)
          : ns.inspectWorkspace(request.workspaceId);
        promise.then((data) => {
          if (!alive) return;
          setInfo(data);
          setLoading(false);
        }).catch((err) => {
          if (!alive) return;
          setLoading(false);
          setError(translateHostError(err, t));
        });
        return () => { alive = false; };
      }, [request, getNamespace, t]);

      // Focus management and Escape key handling.
      useEffect(() => {
        const prevFocused = document.activeElement;
        if (cancelBtnRef.current) cancelBtnRef.current.focus();
        else if (dialogRef.current) dialogRef.current.focus();
        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (!deleting) onClose();
          }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          document.removeEventListener('keydown', onKeyDown, true);
          if (prevFocused && typeof prevFocused.focus === 'function') {
            try { prevFocused.focus(); } catch { /* ignore */ }
          }
        };
      }, [deleting, onClose]);

      const safeClose = () => {
        if (deleting) return;
        onClose();
      };

      const isSession = request.kind === 'session';
      const isArchivedOnly = !isSession && request.mode === 'clear-archived';
      const sessionCount = info?.sessionCount ?? 0;
      const archivedCount = info?.archivedCount ?? 0;
      const activeCount = info?.activeCount ?? 0;
      const isActiveSession = isSession && Boolean(info?.active);
      const subagentCount = isSession ? (info?.subagentCount ?? 0) : 0;

      const nothingToPurge = isArchivedOnly && !loading && info && archivedCount === 0;

      const handleConfirm = async () => {
        if (deleting || loading || nothingToPurge) return;
        const ns = getNamespace();
        if (!ns) {
          setError(t('error.notMounted'));
          return;
        }
        setDeleting(true);
        setError(null);
        try {
          if (isSession) {
            const summary = await ns.deleteSession(request.sessionId, { stopActivity: isActiveSession });
            onAfterDelete([request.sessionId]);
            const size = formatBytes(summary?.bytesFreed ?? 0);
            notify(size ? t('toast.sessionDeletedFreed', { size }) : t('toast.sessionDeleted'), true);
            onClose();
            return;
          }
          const effectiveMode = isArchivedOnly
            ? 'clear-archived'
            : (keepWorkspace ? 'clear-sessions' : 'delete-workspace-and-sessions');
          const summary = await ns.deleteWorkspace({
            workspaceId: request.workspaceId,
            mode: effectiveMode,
            stopActivity: stopActive,
          });
          onAfterDelete(summary?.deletedSessionIds ?? []);
          const size = formatBytes(summary?.bytesFreed ?? 0);
          if ((summary?.failedCount ?? 0) > 0) {
            notify(t('toast.workspacePartial', { ok: summary.deletedCount, fail: summary.failedCount }), false);
          } else if (summary?.workspaceRemoved) {
            notify(
              size
                ? t('toast.workspaceDeletedFreed', { n: summary.deletedCount, size })
                : t('toast.workspaceDeleted', { n: summary.deletedCount }),
              true,
            );
          } else {
            notify(
              size
                ? t('toast.workspaceClearedFreed', { n: summary.deletedCount, size })
                : t('toast.workspaceCleared', { n: summary.deletedCount }),
              true,
            );
          }
          onClose();
        } catch (err) {
          setDeleting(false);
          setError(translateHostError(err, t));
        }
      };

      // Title, description, and confirm button label.
      let titleText;
      let descText;
      let confirmLabel;
      if (isSession) {
        titleText = t('dialog.session.title');
        descText = t('dialog.session.desc', { title: request.displayTitle || request.sessionId });
        confirmLabel = isActiveSession ? t('dialog.session.stopAndConfirm') : t('dialog.session.confirm');
      } else if (isArchivedOnly) {
        titleText = t('dialog.workspace.archivedTitle');
        descText = loading
          ? t('dialog.loading')
          : (archivedCount === 0
            ? t('dialog.workspace.archivedEmpty', { title: request.displayTitle })
            : t('dialog.workspace.archivedDesc', { title: request.displayTitle, n: archivedCount }));
        confirmLabel = t('dialog.workspace.confirmClearArchived');
      } else {
        titleText = t('dialog.workspace.title');
        descText = loading
          ? t('dialog.loading')
          : (sessionCount === 0
            ? t('dialog.workspace.emptyDesc', { title: request.displayTitle })
            : t('dialog.workspace.desc', { title: request.displayTitle, n: sessionCount }));
        confirmLabel = keepWorkspace
          ? t('dialog.workspace.confirmClearOnly')
          : t('dialog.workspace.confirmDeleteAll');
      }

      const bodyChildren = [];
      if (isSession && loading) {
        bodyChildren.push(h('div', { key: 'loading', className: 'dsd-status', role: 'status' }, t('dialog.loading')));
      }
      if (isSession && !loading && subagentCount > 0) {
        bodyChildren.push(h('p', { key: 'subagents', className: 'dsd-note' }, t('dialog.session.subagents', { n: subagentCount })));
      }
      if (isSession && !loading && isActiveSession) {
        const actItems = Array.isArray(info?.activities) ? info.activities : [];
        bodyChildren.push(
          h('div', { key: 'active', className: 'dsd-warn-box' },
            h('div', null, t('dialog.session.activeWarn')),
            actItems.length > 0 && h('ul', { className: 'dsd-activity-list' },
              actItems.map((entry, idx) => h('li', { key: `${entry.kind}-${idx}` }, formatActivityLine(entry, t)))),
          ),
        );
      }
      if (!isSession && !loading && info) {
        if (!isArchivedOnly && sessionCount > 0) {
          bodyChildren.push(
            h('label', { key: 'keep-ws', className: 'dsd-check-row' },
              h('input', {
                type: 'checkbox',
                checked: keepWorkspace,
                disabled: deleting,
                onChange: (e) => setKeepWorkspace(e.target.checked),
              }),
              h('span', null, t('dialog.workspace.keepWorkspaceLabel')),
            ),
          );
        }
        if (!isArchivedOnly && activeCount > 0) {
          bodyChildren.push(
            h('div', { key: 'ws-active', className: 'dsd-warn-box' },
              t('dialog.workspace.activeWarn', { n: activeCount }),
            ),
          );
          bodyChildren.push(
            h('label', { key: 'stop-active', className: 'dsd-check-row' },
              h('input', {
                type: 'checkbox',
                checked: stopActive,
                disabled: deleting,
                onChange: (e) => setStopActive(e.target.checked),
              }),
              h('span', null, t('dialog.workspace.stopActiveLabel')),
            ),
          );
        }
      }
      if (deleting) {
        bodyChildren.push(
          h('div', { key: 'deleting', className: 'dsd-status', role: 'status' },
            isSession ? t('dialog.session.deleting') : t('dialog.workspace.deleting')),
        );
      }
      if (error !== null) {
        bodyChildren.push(h('div', { key: 'err', className: 'dsd-error', role: 'alert' }, error));
      }

      return h('div', { className: 'dsd-root' },
        h('div', { className: 'dsd-mask', onClick: safeClose }),
        h('div', {
          ref: dialogRef,
          className: 'dsd-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'dsd-modal-title',
          tabIndex: -1,
        },
          h('div', { className: 'dsd-content' },
            h('div', { className: 'dsd-header' },
              h('h2', { id: 'dsd-modal-title', className: 'dsd-title' }, titleText),
              h('button', {
                type: 'button',
                className: 'dsd-close',
                'aria-label': t('dialog.close'),
                disabled: deleting,
                onClick: safeClose,
              }, h(CloseIcon)),
            ),
            h('p', { className: 'dsd-desc' }, descText),
            bodyChildren.length > 0 && h('div', { className: 'dsd-body' }, bodyChildren),
          ),
          h('div', { className: 'dsd-footer' },
            h('button', {
              ref: cancelBtnRef,
              type: 'button',
              className: 'dsd-btn',
              disabled: deleting,
              onClick: safeClose,
            }, t('dialog.cancel')),
            !nothingToPurge && h('button', {
              type: 'button',
              className: 'dsd-btn dsd-btn-danger',
              disabled: deleting || loading,
              onClick: handleConfirm,
            }, confirmLabel),
          ),
        ),
      );
    }

    return {
      inject: ['contextMenus', 'locale', 'remote', 'slots'],
      apply(ctx) {
        // Inject plugin-owned stylesheet and remove it on plugin unload.
        ctx.effect(() => {
          const styleEl = document.createElement('style');
          styleEl.dataset.plugin = '@local/session-delete';
          styleEl.textContent = CSS;
          document.head.appendChild(styleEl);
          return () => { styleEl.remove(); };
        }, 'session-delete: styles');

        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'session-delete: dictionaries');

        ctx.effect(() => ctx.slots.inject('contextMenu.icon', function* () {
          yield ctx.slots.register({ name: 'contextMenu.icon', key: 'session-delete.trash' }, TrashIcon);
          yield ctx.slots.register({ name: 'contextMenu.icon', key: 'session-delete.sweep' }, SweepIcon);
        }), 'session-delete: icons');

        // Mount remote descriptors and follow the mounted service key.
        let namespaceService = null;
        ctx.effect(() => {
          let cancelled = false;
          let unmount = null;
          let follow = null;
          ctx.remote.$mount(CONTRIBUTION).then((dispose) => {
            if (typeof dispose !== 'function') return;
            if (cancelled) {
              dispose();
              return;
            }
            unmount = dispose;
            follow = ctx.inject(['remote.sessionDelete'], (remoteCtx) => {
              namespaceService = remoteCtx.get('remote.sessionDelete') ?? null;
            });
          }, (error) => {
            console.warn('[session-delete] remote mount failed', error);
          });
          return () => {
            cancelled = true;
            namespaceService = null;
            if (follow) follow.dispose();
            if (unmount) unmount();
          };
        }, 'session-delete: remote mount');

        const getNamespace = () => namespaceService ?? ctx.get('remote.sessionDelete') ?? null;
        const modalStore = createModalStore();
        const t = ctx.locale.bind(NS);
        // Ensure any open confirmation modal closes if the plugin unloads.
        ctx.effect(() => () => { modalStore.set(null); }, 'session-delete: modal cleanup');

        // Register confirmation modal in shell.overlay (same layer as WorkspaceDialogs / ArchiveSession).
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'session-delete.confirm-dialog',
            locale: NS,
            inject: () => ({
              hooks: { request: modalStore },
              closeRequest: () => { modalStore.set(null); },
              getNamespace,
              onAfterDelete: (deletedIds) => { clearCurrentSelectionIfDeleted(ctx, deletedIds); },
              notify: (text, success) => { ctx.contextMenus.notify(text, success); },
            }),
          },
          DeleteConfirmDialog,
        )), 'session-delete: confirm modal');

        // Permission guard: respect remoteAccess when present (e.g. non-owner shared sessions).
        const hasSessionWriteAccess = (sessionId) => {
          const access = ctx.get('remoteAccess');
          if (!access || typeof access.source !== 'function') return true;
          try {
            return Boolean(access.source('session', sessionId, 'workspace/archiveSession').getSnapshot());
          } catch {
            return true;
          }
        };
        const hasWorkspaceDeleteAccess = (workspaceId) => {
          const access = ctx.get('remoteAccess');
          if (!access || typeof access.source !== 'function') return true;
          try {
            return Boolean(access.source('workspace', workspaceId, 'workspace/delete').getSnapshot());
          } catch {
            return true;
          }
        };

        // 1) Session context menu: red "Delete session permanently" below Archive.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session-delete',
          target: 'session',
          order: 700,
          observe: ({ sessionId }) => {
            const sources = [ctx.locale];
            const access = ctx.get('remoteAccess');
            if (access && typeof access.source === 'function') {
              sources.push(access.source('session', sessionId, 'workspace/archiveSession'));
            }
            return sources;
          },
          resolve: ({ sessionId, displayTitle }) => {
            if (!hasSessionWriteAccess(sessionId)) return [];
            return [
              {
                id: 'delete',
                label: t('menu.deleteSession'),
                icon: { key: 'session-delete.trash' },
                danger: true,
                separatorBefore: true,
                afterContent: true,
                run: () => {
                  modalStore.set({
                    kind: 'session',
                    sessionId,
                    displayTitle: displayTitle || sessionId,
                  });
                },
                failureLabel: t('menu.deleteFailed'),
              },
            ];
          },
        }), 'session-delete: session context menu');

        // 2) Workspace context menu: "Purge archived sessions" + "Delete workspace & sessions".
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session-delete.workspace',
          target: 'workspace',
          order: 400,
          observe: ({ workspaceId }) => {
            const sources = [ctx.locale];
            const workspacesSvc = ctx.get('workspaces');
            if (workspacesSvc?.list) sources.push(workspacesSvc.list);
            const access = ctx.get('remoteAccess');
            if (access && typeof access.source === 'function') {
              sources.push(access.source('workspace', workspaceId, 'workspace/delete'));
            }
            return sources;
          },
          resolve: ({ workspaceId, displayTitle }) => {
            if (!hasWorkspaceDeleteAccess(workspaceId)) return [];
            const actions = [];
            // Only show "Purge archived sessions" when this workspace actually has archived sessions.
            const wsSnap = ctx.get('workspaces')?.list?.getSnapshot?.();
            if (wsSnap) {
              const ws = (wsSnap.items ?? []).find(item => item.workspaceId === workspaceId);
              const archivedSet = new Set(wsSnap.archivedSessionIds ?? []);
              const archivedInWs = ws ? (ws.sessionIds ?? []).filter(id => archivedSet.has(id)).length : 0;
              if (archivedInWs > 0) {
                actions.push({
                  id: 'clear-archived',
                  label: t('menu.clearWorkspaceArchived'),
                  icon: { key: 'session-delete.sweep' },
                  danger: true,
                  run: () => {
                    modalStore.set({
                      kind: 'workspace',
                      mode: 'clear-archived',
                      workspaceId,
                      displayTitle: displayTitle || workspaceId,
                    });
                  },
                  failureLabel: t('menu.deleteFailed'),
                });
              }
            }
            actions.push({
              id: 'delete-workspace-all',
              label: t('menu.deleteWorkspaceAll'),
              icon: { key: 'session-delete.trash' },
              danger: true,
              run: () => {
                modalStore.set({
                  kind: 'workspace',
                  mode: 'delete-workspace-and-sessions',
                  workspaceId,
                  displayTitle: displayTitle || workspaceId,
                });
              },
              failureLabel: t('menu.deleteFailed'),
            });
            return actions;
          },
        }), 'session-delete: workspace context menu');
      },
    };
  },
});
