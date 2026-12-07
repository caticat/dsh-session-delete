import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apply } from './index.js';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-delete-test-'));
  const id = 'session-test';
  const dir = join(home, 'sessions', 'workspace', id);
  const cache = join(home, 'storages', 'session_projcache', 'sessions');
  const log = join(dir, 'session.v4.jsonl.zstd');
  await mkdir(dir, { recursive: true });
  await mkdir(cache, { recursive: true });
  const older = join(dir, 'session.v3.jsonl.zstd');
  const record = join(cache, id + '.json');
  const backup = record + '.bak.123';
  const other = join(cache, id + '-other.json');
  const shared = join(home, 'attachments', 'v1', 'objects', 'aa', 'a'.repeat(64));
  await mkdir(join(shared, '..'), { recursive: true });
  for (const path of [log, older, record, backup, other, shared]) await writeFile(path, 'fixture');
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const ctx = {
    waterfall: async () => [],
    agents: { get: () => undefined },
    sessionProjectionCache: { requireTable: () => ({ delete: async () => false }) },
    sessions: { get: () => undefined },
    sessionPersistence: { stat: async () => ({ header: { id }, location: { kind: 'jsonl', path: log } }) },
    workspaceRegistry: {
      unarchiveSession: async () => calls.push('unarchive'), unpinSession: async () => calls.push('unpin'),
      list: () => [{ sessionIds: [id], detachSession: async () => calls.push('detach') }]
    },
    emit: (event, target) => calls.push([event, target]),
    reflect: { provide: (_, service) => { ctx.service = service; } }
  };
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try { apply(ctx); } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
  return { id, ctx, calls, log, older, record, backup, other, shared };
}

test('removes only selected logs, projections and registry entries', async t => {
  const f = await fixture(t);
  await f.ctx.service.deleteSession(f.id);
  for (const path of [f.log, f.older, f.record, f.backup]) await assert.rejects(access(path), { code: 'ENOENT' });
  for (const path of [f.other, f.shared]) await access(path);
  assert.deepEqual(f.calls, ['unarchive', 'unpin', 'detach', ['api-session/removed', f.id]]);
});

test('active, resident, invalid target and stat failure preserve data', async t => {
  const f = await fixture(t);
  await assert.rejects(f.ctx.service.run('../x'));
  f.ctx.waterfall = async () => ['turn'];
  await assert.rejects(f.ctx.service.run(f.id));
  f.ctx.waterfall = async () => [];
  f.ctx.sessions.get = () => ({});
  await assert.rejects(f.ctx.service.run(f.id));
  f.ctx.sessions.get = () => undefined;
  f.ctx.sessionPersistence.stat = async () => { throw Error('read failed'); };
  await assert.rejects(f.ctx.service.run(f.id), /read failed/);
  await access(f.log);
  await access(f.record);
  assert.deepEqual(f.calls, []);
});

test('cache failure allows retry before the current log disappears', async t => {
  const f = await fixture(t);
  await rm(f.backup);
  await mkdir(f.backup);
  await assert.rejects(f.ctx.service.run(f.id));
  await access(f.log);
  assert.deepEqual(f.calls, []);
  await rm(f.backup, { recursive: true });
  await f.ctx.service.run(f.id);
  f.ctx.sessionPersistence.stat = async () => undefined;
  await writeFile(f.record, 'leftover');
  await f.ctx.service.run(f.id);
  await assert.rejects(access(f.record), { code: 'ENOENT' });
});

test('idle resident releases its writer before the queued cache delete and sidebar event', async t => {
  const f = await fixture(t);
  let session = { id: f.id };
  let closed = false;
  const release = async () => { await access(f.log); session = undefined; closed = true; };
  release[Symbol.for('cordis.effect')] = { label: 'agentLoop.scope(' + f.id + ')' };
  f.ctx.sessions.get = () => session;
  f.ctx.agents.get = () => ({ session, ctx: { fiber: { parent: { fiber: { _disposables: [release] } } } } });
  f.ctx.sessionProjectionCache.requireTable = () => ({ delete: async () => { assert.ok(closed); return true; } });
  await f.ctx.service.deleteSession(f.id);
  await assert.rejects(access(f.log), { code: 'ENOENT' });
  assert.deepEqual(f.calls.at(-1), ['api-session/removed', f.id]);
});
