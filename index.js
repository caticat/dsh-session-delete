import { readdir, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

export const inject = ['workspaceRegistry', 'sessionPersistence', 'sessions', 'agents', 'sessionProjectionCache'];

const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';


/** Mirror of the host's DSH home resolution: env override, then ~/.dsh. */
function resolveDshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  if (configured !== '') return resolve(configured);
  return resolve(join(homedir(), '.dsh'));
}

class SessionDeleteService {
  constructor(ctx) {
    this.ctx = ctx;
    this.home = resolveDshHome();
  }

  /**
   * Delete one session and clean up all of its local data.
   * @param sessionId - session identifier from the sidebar context menu.
   * @returns a JSON-safe summary of what was removed.
   */
  async deleteSession(sessionId) {
    try {
      return await this.run(sessionId);
    } catch (error) {
      console.warn('[session-delete] deleteSession failed', error);
      throw error;
    }
  }

  async run(sessionId) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
      throw new Error('无效的会话 ID。');
    }
    const id = sessionId.trim();
    const ctx = this.ctx;
    // 1) Refuse while the session is active — same waterfall guard as archive.
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]));
    if (activity.length > 0) {
      console.warn('[session-delete] refused: session is still active', id);
      throw new Error('会话仍在运行或等待交互，无法删除。请先停止或完成该会话。');
    }
    const summary = {
      sessionId: id,
      logDeleted: false,
      cacheDeleted: false,
      detached: false,
      attachmentsRemoved: 0,
      attachmentsSkipped: true,
      clientNotified: false,
    };
    const resident = ctx.sessions.get(id);
    if (resident) {
      const agent = ctx.agents.get(id);
      // DSH 0.2.2-rc.5 registers the per-agent teardown on the loop fiber.
      // Calling the child scope's raw disposer alone leaves the writer registered.
      const parent = agent?.ctx?.fiber?.parent?.fiber;
      const effects = Array.from(parent?._disposables ?? []).filter(effect =>
        effect[Symbol.for('cordis.effect')]?.label === 'agentLoop.scope(' + id + ')');
      if (agent?.session !== resident || effects.length !== 1) {
        throw new Error('无法安全释放此会话；请检查 DSH 与插件版本。');
      }
      await effects[0]();
      if (ctx.sessions.get(id)) throw new Error('会话尚未释放，请稍后重试。');
    }
    const snapshot = await ctx.sessionPersistence.stat(id);
    const path = snapshot?.location?.path;
    const generation = /^session\.v\d+\.jsonl(?:\.zstd)?$/;
    let logs = [];
    if (snapshot) {
      if (!path || snapshot.header?.id !== id || snapshot.location.kind !== 'jsonl' ||
          basename(dirname(path)) !== id || !generation.test(basename(path))) {
        throw new Error('无法确认会话日志位置，已停止删除。');
      }
      const names = await readdir(dirname(path));
      if (!names.includes(basename(path))) throw new Error('会话日志已发生变化，请重试。');
      // Keep the current generation discoverable if cleaning an older one fails.
      logs = names.filter(name => generation.test(name) && name !== basename(path)).concat(basename(path));
    }
    const cacheDir = join(this.home, 'storages', 'session_projcache', 'sessions');
    let records;
    try {
      records = await readdir(cacheDir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      records = [];
    }
    if (ctx.sessions.get(id)) throw new Error('会话已重新打开，请重试。');
    // Queue behind the checkpoint written by the session/disposed listener.
    summary.cacheDeleted = await ctx.sessionProjectionCache.requireTable().delete(id);
    for (const name of records) {
      if (name === id + '.json' || name.startsWith(id + '.json.bak.')) {
        await rm(join(cacheDir, name), { force: true });
        summary.cacheDeleted = true;
      }
    }
    for (const name of logs) {
      await rm(join(dirname(path), name), { force: true });
      summary.logDeleted = true;
    }
    if (path) {
      try { await rmdir(dirname(path)); }
      catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
    }
    const registry = ctx.workspaceRegistry;
    await registry.unarchiveSession(id);
    await registry.unpinSession(id);
    for (const workspace of registry.list()) {
      if (workspace.sessionIds.includes(id)) await workspace.detachSession(id);
    }
    summary.detached = true;
    ctx.emit('api-session/removed', id);
    summary.clientNotified = true;
    return summary;
  }
}

// Remote-methods marker on the class prototype: the gateway reads it via
// Object.getPrototypeOf(service) and exposes deleteSession for dispatch.
Object.defineProperty(SessionDeleteService.prototype, REMOTE_METHODS_KEY, {
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'deleteSession', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
  enumerable: false,
  writable: false,
  configurable: false,
});

/**
 * Register the service under the `sessionDelete` key.
 * @param ctx - host cordis context.
 */
export function apply(ctx) {
  try {
    const service = new SessionDeleteService(ctx);
    // Frozen binding the gateway uses to reach the live service object.
    Object.defineProperty(service, 'typertRemote', {
      value: Object.freeze({ service, serviceKey: 'sessionDelete', namespace: 'sessionDelete' }),
      enumerable: false,
      writable: false,
      configurable: false,
    });
    ctx.reflect.provide('sessionDelete', service);
  } catch (error) {
    console.error('[session-delete] apply failed', error);
    throw error;
  }
}