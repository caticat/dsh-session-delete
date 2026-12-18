import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { zstdCompress } from 'node:zlib';
import { apply, encodeSegment } from './index.js';

const zstdCompressAsync = promisify(zstdCompress);

async function writeZstdLog(filePath, lines) {
  const frames = [];
  for (const line of lines) {
    frames.push(await zstdCompressAsync(Buffer.from(line + '\n', 'utf8')));
  }
  await writeFile(filePath, Buffer.concat(frames));
}

async function fixture(t, opts = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-delete-test-'));
  const spillRoot = join(home, 'spill-root');
  const id = opts.sessionId ?? 'session-test';
  const encoded = encodeSegment(id);
  const projectDir = join(home, 'sessions', 'workspace');
  const dir = join(projectDir, encoded);
  const cache = join(home, 'storages', 'session_projcache', 'sessions');
  const logName = opts.logName ?? 'session.v4.jsonl.zstd';
  const log = join(dir, logName);
  await mkdir(dir, { recursive: true });
  await mkdir(cache, { recursive: true });
  await mkdir(spillRoot, { recursive: true });

  const older = join(dir, 'session.v3.jsonl.zstd');
  const v0 = join(dir, 'session.jsonl.zstd');
  const lockFile = join(dir, 'session.lock');
  const record = join(cache, id + '.json');
  const backup = record + '.bak.123';
  const other = join(cache, id + '-other.json');

  // Two attachments: one exclusive to `id`, one shared with another surviving session.
  const exclusiveSha = 'a'.repeat(64);
  const sharedSha = 'b'.repeat(64);
  const fileSha = 'c'.repeat(64);
  const exclusiveImg = join(home, 'attachments', 'v1', 'objects', 'aa', exclusiveSha);
  const sharedImg = join(home, 'attachments', 'v1', 'objects', 'bb', sharedSha);
  const exclusiveFileObj = join(home, 'attachments', 'v1', 'file-objects', 'cc', fileSha);
  const exclusiveFileAlias = join(home, 'attachments', 'v1', 'files', 'cc', fileSha, 'report.pdf');
  for (const p of [exclusiveImg, sharedImg, exclusiveFileObj, exclusiveFileAlias]) {
    await mkdir(join(p, '..'), { recursive: true });
    await writeFile(p, 'binary-data');
  }

  // Surviving session that still references sharedSha.
  const survivorId = 'session-survivor';
  const survivorDir = join(projectDir, survivorId);
  const survivorLog = join(survivorDir, 'session.v4.jsonl.zstd');
  await mkdir(survivorDir, { recursive: true });
  await writeZstdLog(survivorLog, [
    JSON.stringify({ type: 'session', version: 4, id: survivorId, createdAt: 1 }),
    JSON.stringify({ type: 'user/message', data: { attachmentId: 'sha256:' + sharedSha } }),
  ]);

  // Target session log referencing exclusiveSha, sharedSha, and fileSha.
  if (logName.endsWith('.zstd')) {
    await writeZstdLog(log, [
      JSON.stringify({ type: 'session', version: 4, id, createdAt: 1 }),
      JSON.stringify({ type: 'user/message', data: { img: 'sha256:' + exclusiveSha, shared: 'sha256:' + sharedSha, file: 'sha256:' + fileSha } }),
    ]);
  } else {
    await writeFile(log, [
      JSON.stringify({ type: 'session', version: 0, id, createdAt: 1 }),
      JSON.stringify({ type: 'user/message', data: { img: 'sha256:' + exclusiveSha, shared: 'sha256:' + sharedSha, file: 'sha256:' + fileSha } }),
    ].join('\n') + '\n');
  }

  for (const p of [older, v0, lockFile, record, backup, other]) await writeFile(p, 'fixture');

  // Spill file belonging to target session.
  const spillHash = createHash('sha256').update(id).digest('hex').slice(0, 12);
  const spillDir = join(spillRoot, 'session-' + spillHash);
  const spillFile = join(spillDir, 'abcdef-output.txt');
  await mkdir(spillDir, { recursive: true });
  await writeFile(spillFile, 'spilled-content');

  t.after(async () => {
    await ctx.service?.flushBackgroundGc?.();
    await rm(home, { recursive: true, force: true });
  });

  const calls = [];
  const workspaces = new Map();
  const wsSessions = [id, survivorId];
  const archivedSessionIds = [];
  const wsObj = {
    id: 'ws-1',
    title: 'My Project',
    path: '/proj',
    get sessionIds() { return wsSessions; },
    detachSession: async (sid) => {
      calls.push('detach:' + sid);
      const idx = wsSessions.indexOf(sid);
      if (idx >= 0) wsSessions.splice(idx, 1);
    },
  };
  workspaces.set('ws-1', wsObj);

  const schedules = [
    { id: 'sched-1', target: { kind: 'session', sessionId: id } },
    { id: 'sched-2', target: { kind: 'session', sessionId: survivorId } },
  ];

  const snapshots = new Map([
    [id, { header: { id }, location: { kind: 'jsonl', path: log } }],
    [survivorId, { header: { id: survivorId }, location: { kind: 'jsonl', path: survivorLog } }],
  ]);

  const ctx = {
    waterfall: async () => [],
    parallel: async (ev, payload) => { calls.push(['parallel', ev, payload]); },
    agents: { get: () => undefined },
    sessionProjectionCache: { requireTable: () => ({ delete: async () => false }) },
    sessions: { get: () => undefined, list: () => [] },
    sessionPersistence: {
      config: { root: join(home, 'sessions') },
      stat: async (sid) => snapshots.get(sid),
      list: async () => [...snapshots.values()],
    },
    spill: { root: spillRoot },
    schedule: {
      list: async () => ({ items: [...schedules], total: schedules.length }),
      delete: async ({ id: tid }) => {
        calls.push('schedule-delete:' + tid);
        const idx = schedules.findIndex(s => s.id === tid);
        if (idx >= 0) schedules.splice(idx, 1);
      },
    },
    workspaceRegistry: {
      get: (wid) => workspaces.get(wid),
      get archivedSessionIds() { return archivedSessionIds; },
      delete: async (wid) => {
        calls.push('ws-delete:' + wid);
        return workspaces.delete(wid);
      },
      unarchiveSession: async (sid) => {
        calls.push('unarchive:' + sid);
        const idx = archivedSessionIds.indexOf(sid);
        if (idx >= 0) archivedSessionIds.splice(idx, 1);
      },
      unpinSession: async (sid) => { calls.push('unpin:' + sid); },
      list: () => [...workspaces.values()],
    },
    emit: (event, target) => calls.push([event, target]),
    get(key) { return this[key]; },
    reflect: { provide: (_, service) => { ctx.service = service; } },
  };

  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try { apply(ctx); } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }

  return {
    home, id, survivorId, ctx, calls, log, older, v0, lockFile, dir,
    record, backup, other, exclusiveImg, sharedImg, exclusiveFileObj, exclusiveFileAlias,
    spillFile, spillDir, snapshots, wsSessions, archivedSessionIds, schedules, workspaces,
  };
}

test('removes all generations (incl v0), lock, cache, spills, schedules, and only unreferenced attachments', async t => {
  const f = await fixture(t);
  const summary = await f.ctx.service.deleteSession(f.id, { awaitAttachmentGc: true });

  for (const p of [f.log, f.older, f.v0, f.lockFile, f.dir, f.record, f.backup, f.spillFile, f.exclusiveImg, f.exclusiveFileObj, f.exclusiveFileAlias]) {
    await assert.rejects(access(p), { code: 'ENOENT' });
  }
  // Unrelated cache + shared attachment must survive.
  await access(f.other);
  await access(f.sharedImg);

  assert.equal(summary.logDeleted, true);
  assert.equal(summary.cacheDeleted, true);
  assert.equal(summary.schedulesRemoved, 1);
  assert.equal(summary.spillsRemoved, 1);
  assert.equal(summary.attachmentsRemoved, 2); // exclusiveImg + exclusiveFileObj/alias
  assert.equal(summary.attachmentsSkipped, false);
  assert.ok(summary.bytesFreed > 0);
  assert.equal(f.schedules.length, 1);
  assert.equal(f.schedules[0].id, 'sched-2');
  assert.deepEqual(f.calls, [
    'unarchive:' + f.id,
    'unpin:' + f.id,
    'detach:' + f.id,
    ['api-session/removed', f.id],
    'schedule-delete:sched-1',
  ]);
});

test('default deleteSession returns immediately and cleans attachments in background + caches digest index', async t => {
  const f = await fixture(t);
  await f.ctx.service.deleteSession(f.id);
  // Session log is immediately gone before background GC finishes.
  await assert.rejects(access(f.log), { code: 'ENOENT' });
  await f.ctx.service.flushBackgroundGc();
  await assert.rejects(access(f.exclusiveImg), { code: 'ENOENT' });
  await assert.rejects(access(f.exclusiveFileObj), { code: 'ENOENT' });
  await access(f.sharedImg);
  // Persistent digest index file should be created under cache/session-delete/.
  await access(join(f.home, 'cache', 'session-delete', 'digest-index.v1.json'));
});

test('fast O(1) subagent discovery via projection cache avoids calling sessionPersistence.list()', async t => {
  const f = await fixture(t);
  const childId = 'subagent-fast-1';
  const childDir = join(f.home, 'sessions', 'workspace', childId);
  const childLog = join(childDir, 'session.v4.jsonl.zstd');
  await mkdir(childDir, { recursive: true });
  await writeZstdLog(childLog, [
    JSON.stringify({ type: 'session', version: 4, id: childId, origin: 'subagent', parentSession: f.id, createdAt: 2 }),
  ]);
  f.snapshots.set(childId, {
    header: { id: childId, origin: 'subagent', parentSession: f.id },
    location: { kind: 'jsonl', path: childLog },
  });
  let listCalls = 0;
  f.ctx.sessionPersistence.list = async () => { listCalls += 1; return [...f.snapshots.values()]; };
  const cacheRows = new Map([
    [f.id, { rows: { subagentCatalog: { val: { head: { values: [{ childId, mode: 'one-shot' }] } } } } }],
    [childId, { rows: { subagentCatalog: { val: { inheritedEventCount: 0 } } } }],
  ]);
  f.ctx.sessionProjectionCache.requireTable = () => ({
    get: (k) => cacheRows.get(k),
    delete: async (k) => cacheRows.delete(k),
  });

  const info = await f.ctx.service.inspectSession(f.id);
  assert.equal(info.subagentCount, 1);
  assert.equal(listCalls, 0);

  const summary = await f.ctx.service.deleteSession(f.id);
  assert.equal(summary.subagentsRemoved, 1);
  assert.equal(listCalls, 0);
  await assert.rejects(access(childLog), { code: 'ENOENT' });
});

test('supports v0 session.jsonl logs and dotted session IDs', async t => {
  const f = await fixture(t, { sessionId: 'session.v0.dot', logName: 'session.jsonl' });
  const summary = await f.ctx.service.deleteSession(f.id, { awaitAttachmentGc: true });
  assert.equal(summary.logDeleted, true);
  assert.equal(summary.attachmentsRemoved, 2);
  await assert.rejects(access(f.log), { code: 'ENOENT' });
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
});

test('active, resident, invalid target and stat failure preserve data', async t => {
  const f = await fixture(t);
  await assert.rejects(f.ctx.service.run('../x'));
  await assert.rejects(f.ctx.service.run(''));
  f.ctx.waterfall = async () => [{ kind: 'turn' }];
  await assert.rejects(f.ctx.service.run(f.id));
  f.ctx.waterfall = async () => [];
  f.ctx.sessions.get = () => ({});
  await assert.rejects(f.ctx.service.run(f.id));
  f.ctx.sessions.get = () => undefined;
  f.ctx.sessionPersistence.stat = async () => { throw Error('read failed'); };
  await assert.rejects(f.ctx.service.run(f.id), /read failed/);
  await access(f.log);
  await access(f.record);
  await access(f.exclusiveImg);
  assert.deepEqual(f.calls, []);
});

test('stopActivity stops active session via workspace/session-stop and deletes cleanly', async t => {
  const f = await fixture(t);
  let active = true;
  f.ctx.waterfall = async () => (active ? [{ kind: 'turn' }] : []);
  f.ctx.parallel = async (ev, payload) => {
    f.calls.push(['parallel', ev, payload]);
    if (ev === 'workspace/session-stop') active = false;
  };
  const info = await f.ctx.service.inspectSession(f.id);
  assert.equal(info.active, true);
  assert.equal(info.activities.length, 1);

  const summary = await f.ctx.service.deleteSession(f.id, { stopActivity: true });
  assert.equal(summary.logDeleted, true);
  await assert.rejects(access(f.log), { code: 'ENOENT' });
});

test('cascades deletion to descendant subagent sessions', async t => {
  const f = await fixture(t);
  const childId = 'subagent-child-1';
  const childDir = join(f.home, 'sessions', 'workspace', childId);
  const childLog = join(childDir, 'session.v4.jsonl.zstd');
  await mkdir(childDir, { recursive: true });
  await writeZstdLog(childLog, [
    JSON.stringify({ type: 'session', version: 4, id: childId, origin: 'subagent', parentSession: f.id, createdAt: 2 }),
  ]);
  f.snapshots.set(childId, {
    header: { id: childId, origin: 'subagent', parentSession: f.id },
    location: { kind: 'jsonl', path: childLog },
  });

  const info = await f.ctx.service.inspectSession(f.id);
  assert.equal(info.subagentCount, 1);

  const summary = await f.ctx.service.deleteSession(f.id);
  assert.equal(summary.subagentsRemoved, 1);
  await assert.rejects(access(childLog), { code: 'ENOENT' });
  await assert.rejects(access(f.log), { code: 'ENOENT' });
});

test('cache failure allows retry before the current log disappears', async t => {
  const f = await fixture(t);
  await rm(f.backup);
  await mkdir(f.backup);
  await assert.rejects(f.ctx.service.run(f.id));
  await access(f.log);
  await rm(f.backup, { recursive: true });
  await f.ctx.service.run(f.id);
  f.snapshots.delete(f.id);
  await writeFile(f.record, 'leftover');
  await f.ctx.service.run(f.id);
  await assert.rejects(access(f.record), { code: 'ENOENT' });
});

test('idle resident releases its writer before the queued cache delete and sidebar event', async t => {
  const f = await fixture(t);
  let session = { id: f.id, snapshotEvents: () => [] };
  let closed = false;
  const release = async () => { await access(f.log); session = undefined; closed = true; };
  release[Symbol.for('cordis.effect')] = { label: 'agentLoop.scope(' + f.id + ')' };
  f.ctx.sessions.get = (sid) => (sid === f.id ? session : undefined);
  f.ctx.agents.get = (sid) => (sid === f.id
    ? { session, ctx: { fiber: { parent: { fiber: { _disposables: [release] } } } } }
    : undefined);
  f.ctx.sessionProjectionCache.requireTable = () => ({ delete: async () => { assert.ok(closed); return true; } });
  await f.ctx.service.deleteSession(f.id);
  await assert.rejects(access(f.log), { code: 'ENOENT' });
  assert.ok(f.calls.some(c => Array.isArray(c) && c[0] === 'api-session/removed' && c[1] === f.id));
});

test('deleteWorkspace removes workspace and all sessions, and GCs now-unreferenced shared attachments', async t => {
  const f = await fixture(t);
  const wsInfo = await f.ctx.service.inspectWorkspace('ws-1');
  assert.equal(wsInfo.sessionCount, 2);
  assert.equal(wsInfo.archivedCount, 0);

  const summary = await f.ctx.service.deleteWorkspace({
    workspaceId: 'ws-1',
    mode: 'delete-workspace-and-sessions',
    awaitAttachmentGc: true,
  });
  assert.equal(summary.workspaceRemoved, true);
  assert.equal(summary.deletedCount, 2);
  assert.equal(summary.failedCount, 0);
  // Both sessions deleted, so exclusiveImg, sharedImg, and exclusiveFileObj are ALL unreferenced and removed.
  assert.equal(summary.attachmentsRemoved, 3);
  await assert.rejects(access(f.exclusiveImg), { code: 'ENOENT' });
  await assert.rejects(access(f.sharedImg), { code: 'ENOENT' });
  await assert.rejects(access(f.exclusiveFileObj), { code: 'ENOENT' });
  assert.equal(f.workspaces.has('ws-1'), false);
});

test('deleteWorkspace clear-archived only deletes archived sessions and keeps workspace', async t => {
  const f = await fixture(t);
  f.archivedSessionIds.push(f.id);

  const wsInfo = await f.ctx.service.inspectWorkspace('ws-1');
  assert.equal(wsInfo.archivedCount, 1);

  const summary = await f.ctx.service.deleteWorkspace({
    workspaceId: 'ws-1',
    mode: 'clear-archived',
  });
  assert.equal(summary.workspaceRemoved, false);
  assert.equal(summary.deletedCount, 1);
  assert.deepEqual(summary.deletedSessionIds, [f.id]);
  assert.equal(f.workspaces.has('ws-1'), true);
  await assert.rejects(access(f.log), { code: 'ENOENT' });
  await access(f.sharedImg);
});

test('incomplete survivor log prevents attachment cleanup', async t => {
  const f = await fixture(t);
  const log = f.snapshots.get(f.survivorId).location.path;
  await writeFile(log, Buffer.from([0x28, 0xb5]), { flag: 'a' });
  const summary = await f.ctx.service.deleteSession(f.id, { awaitAttachmentGc: true });
  assert.equal(summary.attachmentsSkipped, true);
  await access(f.exclusiveImg);
  await access(f.sharedImg);
});

test('invalid mode leaves workspace and logs intact', async t => {
  const f = await fixture(t);
  await assert.rejects(f.ctx.service.deleteWorkspace({ workspaceId: 'ws-1', mode: 'typo' }),
    { code: 'WORKSPACE_DELETE_INVALID_MODE' });
  await access(f.log);
  assert.equal(f.workspaces.has('ws-1'), true);
});
