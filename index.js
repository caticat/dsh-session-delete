/**
 * Session Delete — host plugin.
 *
 * Provides the `sessionDelete` service with a single `deleteSession(sessionId)`
 * remote method that removes every local trace of a session:
 *   1. refuses while the session is still active (same guard as archive),
 *   2. deletes the session log file (via SessionPersistence),
 *   3. deletes the projection-cache record,
 *   4. detaches the session from every workspace (unarchive/unpin first),
 *   5. reclaims attachment objects that no remaining session references,
 *   6. emits `api-session/removed` so the client list prunes the sidebar row
 *      immediately (the official wire event the host session-controller
 *      forwards on `session/disposed`; cold sessions never dispose in-process).
 *
 * Plain ESM with zero @deepseek-ai imports: the API gateway discovers the
 * service through the frozen `typertRemote` own-property binding plus the
 * `remote-methods` marker on the service prototype.
 */
import { existsSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

export const inject = ['workspaceRegistry', 'sessionPersistence'];

const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';
const SHA256_RE = /^[0-9a-f]{64}$/;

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
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new Error('缺少会话 ID。');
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
      attachmentsSkipped: false,
      clientNotified: false,
    };
    // 2) Session log file first: if removal fails nothing else has been mutated,
    //    so the user can simply retry from the menu.
    let snapshot;
    try {
      snapshot = await ctx.sessionPersistence.stat(id);
    } catch {
      snapshot = undefined;
    }
    const logPath = snapshot && snapshot.location ? snapshot.location.path : undefined;
    if (logPath && existsSync(logPath)) {
      await rm(logPath);
      summary.logDeleted = true;
      this.pruneEmptyDir(dirname(logPath));
    }
    // 3) Projection-cache record (+ timestamped backups) — best effort.
    summary.cacheDeleted = this.deleteCacheRecords(id);
    // 4) Workspace membership: unarchive/unpin first (no-op safe), then detach.
    const registry = ctx.workspaceRegistry;
    try {
      await registry.unarchiveSession(id);
      await registry.unpinSession(id);
      for (const workspace of registry.list()) {
        if (workspace.sessionIds.includes(id)) await workspace.detachSession(id);
      }
      summary.detached = true;
    } catch (error) {
      console.warn('[session-delete] workspace detach failed for', id, error);
      throw new Error('会话文件已删除，但工作区列表更新失败，请重试删除。');
    }
    // 5) Attachment reclamation — always fail-safe (never blocks the delete).
    try {
      const refs = await this.collectAttachmentRefs(id);
      if (refs === null) summary.attachmentsSkipped = true;
      else summary.attachmentsRemoved = this.removeOrphanAttachments(refs);
    } catch (error) {
      console.warn('[session-delete] attachment cleanup failed', error);
      summary.attachmentsSkipped = true;
    }
    // 6) Prune the sidebar row immediately. `api-session/removed` is the official
    //    client wire event: the host session-controller emits the same event when a
    //    live session disposes, and the client manager records a list removal.
    //    A cold session (log already deleted in an earlier attempt, or never
    //    materialized in this process) never disposes, so without this emit the
    //    client list cache keeps the stale row until a full page reload.
    try {
      ctx.emit('api-session/removed', id);
      summary.clientNotified = true;
    } catch (error) {
      console.warn('[session-delete] client removal notify failed', error);
    }
    return summary;
  }

  /** Delete <dshHome>/storages/session_projcache/sessions/<id>.json (+ .bak.*). */
  deleteCacheRecords(id) {
    const cacheDir = join(this.home, 'storages', 'session_projcache', 'sessions');
    let removed = false;
    try {
      if (!existsSync(cacheDir)) return false;
      for (const name of readdirSync(cacheDir)) {
        if (name !== `${id}.json` && !name.startsWith(`${id}.json.bak.`)) continue;
        try {
          rmSync(join(cacheDir, name), { force: true });
          removed = true;
        } catch (error) {
          console.warn('[session-delete] cache record removal failed', name, error);
        }
      }
    } catch (error) {
      console.warn('[session-delete] cache scan failed', error);
    }
    return removed;
  }

  /**
   * Collect every 64-hex attachment reference from all surviving sessions.
   * @param excludeId - the session being deleted (its log is already gone).
   * @returns the reference set, or null when any surviving session is
   *   unreadable (fail-safe: the caller then skips attachment reclamation).
   */
  async collectAttachmentRefs(excludeId) {
    const persistence = this.ctx.sessionPersistence;
    let snapshots;
    try {
      snapshots = await persistence.list();
    } catch (error) {
      console.warn('[session-delete] attachment scan: session list failed', error);
      return null;
    }
    const refs = new Set();
    for (const snapshot of snapshots) {
      const id = snapshot && snapshot.header ? snapshot.header.id : undefined;
      if (!id || id === excludeId) continue;
      if (!snapshot.location) continue; // not materialized: no log, no refs.
      let handle;
      try {
        handle = await persistence.open(id, 'read');
        const { events } = await handle.read();
        for (const event of events) {
          const text = JSON.stringify(event);
          if (!text) continue;
          const found = text.match(/[0-9a-f]{64}/g);
          if (found) for (const sha of found) refs.add(sha);
        }
      } catch (error) {
        console.warn('[session-delete] attachment scan aborted at session', id, error);
        return null;
      } finally {
        if (handle) {
          try { await handle.close(); } catch { /* already closed */ }
        }
      }
    }
    return refs;
  }

  /** Remove attachment objects whose sha256 is absent from `refs`. */
  removeOrphanAttachments(refs) {
    const root = join(this.home, 'attachments', 'v1');
    if (!existsSync(root)) return 0;
    let removed = 0;
    removed += this.pruneShards(join(root, 'objects'), refs, false);
    removed += this.pruneShards(join(root, 'file-objects'), refs, false);
    removed += this.pruneShards(join(root, 'files'), refs, true);
    return removed;
  }

  /**
   * Walk <base>/<2-hex>/<sha>[/<name>] and delete unreferenced entries.
   * @param namedViews - true for the `files` layout (sha directory of named files).
   */
  pruneShards(base, refs, namedViews) {
    let removed = 0;
    let shards;
    try {
      shards = readdirSync(base, { withFileTypes: true });
    } catch {
      return 0; // layout absent or unreadable: nothing to do.
    }
    for (const shard of shards) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardPath = join(base, shard.name);
      let entries;
      try {
        entries = readdirSync(shardPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!SHA256_RE.test(entry.name) || refs.has(entry.name)) continue;
        const entryPath = join(shardPath, entry.name);
        try {
          if (namedViews) {
            // files/<2>/<sha>/<name>: the sha directory holds named views.
            if (!entry.isDirectory()) continue;
            rmSync(entryPath, { recursive: true, force: true });
          } else {
            // objects|file-objects/<2>/<sha>: a single leaf object file.
            if (!entry.isFile()) continue;
            rmSync(entryPath, { force: true });
          }
          removed++;
        } catch (error) {
          console.warn('[session-delete] attachment removal failed', entryPath, error);
        }
      }
      this.pruneEmptyDir(shardPath);
    }
    return removed;
  }

  /** Remove `dir` when it exists and is empty (best effort). */
  pruneEmptyDir(dir) {
    try {
      // rmdirSync removes empty directories only (ENOTEMPTY otherwise), so a
      // concurrent writer can never lose data to a recursive delete here.
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    } catch { /* locked or racing: leave it */ }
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