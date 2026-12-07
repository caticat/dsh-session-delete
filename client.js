/*
 * Session Delete — browser plugin.
 *
 * Mounts one remote descriptor (`sessionDelete/deleteSession`) and one red
 * context-menu action below "Archive session" on session entries. The actual
 * deletion runs on the host through the API gateway.
 */
window.__ModuleLoader__.load({
  id: '@local/session-delete',
  factory(require) {
    const NS = 'sessionDelete';
    const React = require('react');
    // Trash glyph for the delete entry: reuse the shipped primitives icon when
    // the module id is registered in the browser loader; fall back to an
    // equivalent inline SVG so the icon never disappears.
    let TrashIcon;
    try {
      TrashIcon = require('@deepseek-ai/dsh-client-ui-primitives').IconTrashOutlineRegular;
    } catch {
      TrashIcon = () => React.createElement('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
        React.createElement('path', { d: 'M3 6h18' }),
        React.createElement('path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }),
        React.createElement('path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }),
        React.createElement('path', { d: 'M10 11v6' }),
        React.createElement('path', { d: 'M14 11v6' }));
    }
    const DICTIONARIES = {
      zh: { 'menu.deleteSession': '删除会话', 'menu.deleteFailed': '删除会话失败', 'menu.deleted': '会话已删除' },
      en: { 'menu.deleteSession': 'Delete Session', 'menu.deleteFailed': 'Failed to delete session', 'menu.deleted': 'Session deleted' },
      ja: { 'menu.deleteSession': 'セッションを削除', 'menu.deleteFailed': 'セッションを削除できませんでした', 'menu.deleted': 'セッションを削除しました' },
      es: { 'menu.deleteSession': 'Eliminar sesión', 'menu.deleteFailed': 'No se pudo eliminar la sesión', 'menu.deleted': 'Sesión eliminada' },
      fr: { 'menu.deleteSession': 'Supprimer la session', 'menu.deleteFailed': 'Échec de la suppression de la session', 'menu.deleted': 'Session supprimée' },
      de: { 'menu.deleteSession': 'Sitzung löschen', 'menu.deleteFailed': 'Sitzung konnte nicht gelöscht werden', 'menu.deleted': 'Sitzung gelöscht' },
      ru: { 'menu.deleteSession': 'Удалить сессию', 'menu.deleteFailed': 'Не удалось удалить сессию', 'menu.deleted': 'Сессия удалена' },
      pt: { 'menu.deleteSession': 'Excluir sessão', 'menu.deleteFailed': 'Falha ao excluir a sessão', 'menu.deleted': 'Sessão excluída' },
    };
    // The gateway client rejects any mounted contribution whose parameter
    // codec is not `mode: 'strict'` (requireStrictCodec), and every parameter
    // descriptor requires an explicit `source`. Built plain validators keep the
    // contract enforceable even where the browser loader has no zod; the zod
    // schema (when available) backs `create()` for tool-schema projection.
    const validateSessionId = (value) => {
      if (typeof value !== 'string' || value === '') {
        throw new TypeError('sessionId must be a non-empty string');
      }
      return value;
    };
    const validateSummary = (value) => {
      if (value === null || typeof value !== 'object' || typeof value.sessionId !== 'string') {
        throw new TypeError('deleteSession returned a malformed summary');
      }
      return value;
    };
    let sessionIdSchema = null;
    let summarySchema = null;
    try {
      const zod = require('zod');
      sessionIdSchema = zod.string().min(1);
      summarySchema = zod.object({
        sessionId: zod.string(),
        logDeleted: zod.boolean(),
        cacheDeleted: zod.boolean(),
        detached: zod.boolean(),
        attachmentsRemoved: zod.number(),
        attachmentsSkipped: zod.boolean(),
      });
    } catch {
      // zod absent: the plain validators above still enforce the contract.
    }
    const strictCodec = (typeSymbol, validate, schema) => ({
      mode: 'strict',
      typeSymbol,
      create: () => schema ?? { parse: validate },
      encode: validate,
      decode: validate,
    });
    const CONTRIBUTION = {
      package: '@local/session-delete',
      descriptors: [
        {
          id: '@local/session-delete#sessionDelete/deleteSession',
          service: 'sessionDelete',
          namespace: 'sessionDelete',
          method: 'deleteSession',
          description: 'Delete a session and remove its logs, projection cache and workspace membership.',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'sessionId',
              wire: 'sessionId',
              source: 'json',
              codec: strictCodec('sessionId', validateSessionId, sessionIdSchema),
              description: 'Identifier of the session to delete.',
            },
          ],
          result: {
            ...strictCodec('deleteSummary', validateSummary, summarySchema),
            description: 'Deletion summary.',
          },
        },
      ],
    };
    return {
      inject: ['contextMenus', 'locale', 'remote', 'slots'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'session-delete: dictionaries');
        ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register(
          { name: 'contextMenu.icon', key: 'session-delete.trash' }, TrashIcon)),
        'session-delete: trash icon');
        // The mounted namespace is a separate service keyed `remote.<namespace>`;
        // the Remote face does not expose it as a plain property (two-hop
        // property access hits the cordis inject guard inside the face). After
        // a successful mount, park a follower on the service key — the official
        // self-mount pattern used by dsh-client-ui-action-cards — and read the
        // service through the global store (`ctx.get`), which has no inject guard.
        let namespaceService = null;
        ctx.effect(() => {
          // Mount the remote descriptor; tear the mount down with the plugin.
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
            if (follow) follow.dispose();
            if (unmount) unmount();
          };
        }, 'session-delete: remote mount');
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session-delete',
          target: 'session',
          order: 700,
          observe: () => [ctx.locale],
          // separatorBefore/afterContent live on the action item, not the
          // contribution: the footer group renders after the main list, and
          // order 700 > archive's 600 keeps delete below archive inside it.
          resolve: ({ sessionId }) => [
            {
              id: 'delete',
              label: t('menu.deleteSession'),
              icon: { key: 'session-delete.trash' },
              danger: true,
              separatorBefore: true,
              afterContent: true,
              run: async () => {
                try {
                  const namespace = namespaceService ?? ctx.get('remote.sessionDelete');
                  if (!namespace || typeof namespace.deleteSession !== 'function') {
                    throw new Error('sessionDelete namespace is not mounted; refresh the page.');
                  }
                  const question = (navigator.language || '').startsWith('zh')
                    ? '永久删除此会话的本地日志和缓存？此操作无法撤销。'
                    : 'Permanently delete this session’s local log and cache? This cannot be undone.';
                  if (!window.confirm(question)) return;
                  await namespace.deleteSession(sessionId);
                  ctx.contextMenus.notify(t('menu.deleted'), true);
                } catch (error) {
                  // Surface the concrete cause so failures stay diagnosable.
                  // Do NOT rethrow: the menu registry swallows run() errors and
                  // then notifies failureLabel, which replaces draft.notice and
                  // would overwrite this detailed toast.
                  const message = error instanceof Error ? error.message : String(error);
                  console.error('[session-delete] delete failed', error);
                  ctx.contextMenus.notify(`${t('menu.deleteFailed')}: ${message}`, false);
                }
              },
              failureLabel: t('menu.deleteFailed'),
            },
          ],
        }), 'session-delete: context menu');
      },
    };
  },
});
