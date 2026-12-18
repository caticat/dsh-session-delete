import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { setImmediate as yieldImmediate } from 'node:timers/promises';
import { zstdDecompress } from 'node:zlib';
import { promisify } from 'node:util';
const decompressFrame = promisify(zstdDecompress);

export const inject = [
  'workspaceRegistry',
  'sessionPersistence',
  'sessions',
  'agents',
  'sessionProjectionCache',
];

const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';

const LOG_GENERATION_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/;
const SHA256_REF_RE = /sha256:([a-f0-9]{64})/g;
const SHA256_NEEDLE = Buffer.from('sha256:');
const ZSTD_MAGIC = 0xFD2FB528;
const DEFAULT_SPILL_PREFIX = 'dsh-spill-';
const SESSION_LOCK_FILE = 'session.lock';
const CACHE_SUBDIR = ['storages', 'session_projcache', 'sessions'];
const DIGEST_INDEX_VERSION = 2;
const DIGEST_INDEX_SUBDIR = ['cache', 'session-delete'];
const DIGEST_INDEX_FILE = 'digest-index.v1.json';
const DIGEST_YIELD_BUDGET_MS = 16;

/** Mirror of the host's DSH home resolution: env override, then ~/.dsh. */
function resolveDshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  if (configured !== '') return resolve(configured);
  return resolve(join(homedir(), '.dsh'));
}

/**
 * Mirror of dsh-session-persistence-jsonl/src/format.ts `encodeSegment`.
 * Every UTF-16 string maps injectively to a single traversal-safe path segment.
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('SESSION_DELETE_INVALID_ID');
  }
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch;
    } else {
      out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
    }
  }
  return out;
}

/** Validate a non-empty session id without arbitrary punctuation restrictions. */
function normalizeSessionId(sessionId) {
  if (typeof sessionId !== 'string') throw codedError('SESSION_DELETE_INVALID_ID', '无效的会话 ID。');
  const trimmed = sessionId.trim();
  if (
    trimmed === '' ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    throw codedError('SESSION_DELETE_INVALID_ID', '无效的会话 ID。');
  }
  return trimmed;
}

function codedError(code, message) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  return err;
}

/** Scan concatenated Zstandard frames (same container format as dsh-session-persistence-jsonl). */
function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) break;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    if (offset >= buffer.length) break;
    const descriptor = buffer.readUInt8(offset++);
    if ((descriptor & 0x18) !== 0) break;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) break;
    offset += remainingHeaderBytes;
    let frameBroken = false;
    for (;;) {
      if (buffer.length - offset < 3) { frameBroken = true; break; }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) { frameBroken = true; break; }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) { frameBroken = true; break; }
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (frameBroken) break;
    if (checksum) {
      if (buffer.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  if ((frames.at(-1)?.end ?? 0) !== buffer.length) {
    throw new Error('Incomplete zstd log; cannot rule out attachment references');
  }
  return frames;
}

/** Extract all `sha256:<64hex>` attachment digests referenced in a UTF-8 text blob. */
function collectDigestsFromText(text, targetSet) {
  if (!text || !text.includes('sha256:')) return;
  SHA256_REF_RE.lastIndex = 0;
  let m;
  while ((m = SHA256_REF_RE.exec(text)) !== null) {
    targetSet.add(m[1]);
  }
}

/**
 * Scan one plain `.jsonl` or concatenated-frame `.jsonl.zstd` file for `sha256:<64hex>` refs.
 * Uses asynchronous per-frame decompression with cooperative event-loop yields and a fast
 * `Buffer.includes('sha256:')` pre-filter so UTF-8 decoding + regex only run on matching frames.
 */
async function scanLogFileDigests(filePath) {
  const raw = await readFile(filePath);
  const found = new Set();
  if (!filePath.endsWith('.zstd')) {
    if (raw.includes(SHA256_NEEDLE)) {
      collectDigestsFromText(raw.toString('utf8'), found);
    }
    return found;
  }
  const frames = scanZstdFrames(raw);
  if (frames.length === 0) return found;
  let tail = Buffer.alloc(0);
  let deadline = performance.now() + DIGEST_YIELD_BUDGET_MS;
  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i];
    const plain = await decompressFrame(raw.subarray(fr.start, fr.end), {
      maxOutputLength: 64 * 1024 * 1024,
    });
    // A 71-byte reference may straddle adjacent frames.
    const edge = Buffer.concat([tail, plain.subarray(0, 70)]);
    if (edge.includes(SHA256_NEEDLE)) collectDigestsFromText(edge.toString('utf8'), found);
    tail = plain.length >= 70 ? Buffer.from(plain.subarray(-70)) : edge.subarray(-70);
    if (plain.includes(SHA256_NEEDLE)) collectDigestsFromText(plain.toString('utf8'), found);
    if ((i & 31) === 31 && performance.now() >= deadline) {
      await yieldImmediate();
      deadline = performance.now() + DIGEST_YIELD_BUDGET_MS;
    }
  }
  return found;
}

/** Extract attachment digests from an arbitrary JSON-like object graph (live session events). */
function collectDigestsFromValue(value, targetSet) {
  if (typeof value === 'string') {
    collectDigestsFromText(value, targetSet);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) collectDigestsFromValue(value[i], targetSet);
    return;
  }
  for (const key of Object.keys(value)) {
    collectDigestsFromValue(value[key], targetSet);
  }
}

/** Try to remove an empty directory, ignoring absent / non-empty errors. */
async function rmdirIfEmpty(dirPath) {
  try {
    await rmdir(dirPath);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error?.code)) return false;
    throw error;
  }
}

/** Check whether a digest actually has any file present under `attachments/v1`. */
async function digestExistsInStore(attRoot, digest) {
  const bucket = digest.slice(0, 2);
  const candidates = [
    join(attRoot, 'objects', bucket, digest),
    join(attRoot, 'file-objects', bucket, digest),
    join(attRoot, 'files', bucket, digest),
  ];
  for (const p of candidates) {
    try {
      await stat(p);
      return true;
    } catch (error) {
      if (error?.code !== 'ENOENT') return true;
    }
  }
  return false;
}

/** Walk a directory to find all session log files under `<sessionsRoot>/<project>/<session>/...`. */
async function listAllDiskLogFiles(sessionsRoot) {
  const results = [];
  let projects;
  try {
    projects = await readdir(sessionsRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return results;
    throw error;
  }
  for (const proj of projects) {
    if (!proj.isDirectory()) continue;
    const projPath = join(sessionsRoot, proj.name);
    let sessDirs;
    try {
      sessDirs = await readdir(projPath, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const sdir of sessDirs) {
      if (!sdir.isDirectory()) continue;
      const sdirPath = join(projPath, sdir.name);
      let files;
      try {
        files = await readdir(sdirPath, { withFileTypes: true });
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      for (const f of files) {
        if (f.isFile() && LOG_GENERATION_RE.test(f.name)) {
          results.push(join(sdirPath, f.name));
        }
      }
    }
  }
  return results;
}

/**
 * Persistent mtime+size keyed index of `sha256:<64hex>` attachment digests per log file.
 * First GC pass builds the index (yielding cooperatively so the Host stays responsive);
 * every subsequent GC only scans newly created or modified log files (<50ms typical).
 */
class DigestIndexCache {
  constructor(home) {
    this.indexPath = join(home, ...DIGEST_INDEX_SUBDIR, DIGEST_INDEX_FILE);
    this.loaded = false;
    this.entries = new Map(); // logPath -> { size, mtimeMs, digests: string[] }
    this.dirty = false;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.version === DIGEST_INDEX_VERSION && parsed.files && typeof parsed.files === 'object') {
        for (const [filePath, entry] of Object.entries(parsed.files)) {
          if (
            entry &&
            typeof entry.size === 'number' &&
            typeof entry.mtimeMs === 'number' &&
            Array.isArray(entry.digests)
          ) {
            this.entries.set(filePath, entry);
          }
        }
      }
    } catch {
      // Fresh index on first run or corrupt cache.
    }
  }

  dropPaths(paths) {
    for (const p of paths) {
      if (this.entries.delete(p)) this.dirty = true;
    }
  }

  async getDigests(filePath) {
    const st = await stat(filePath);
    const cached = this.entries.get(filePath);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.digests;
    }
    const found = await scanLogFileDigests(filePath);
    const digests = [...found];
    this.entries.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, digests });
    this.dirty = true;
    return digests;
  }

  pruneMissing(existingSet) {
    for (const key of this.entries.keys()) {
      if (!existingSet.has(key)) {
        this.entries.delete(key);
        this.dirty = true;
      }
    }
  }

  async saveIfDirty() {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await mkdir(dirname(this.indexPath), { recursive: true });
      const files = {};
      for (const [k, v] of this.entries) files[k] = v;
      await writeFile(this.indexPath, JSON.stringify({ version: DIGEST_INDEX_VERSION, files }), 'utf8');
    } catch {
      // Best-effort cache persistence.
    }
  }
}

/**
 * Scan the attachment store and remove any digest in `candidateDigests` that actually
 * exists on disk and is no longer referenced by any surviving session.
 */
async function gcAttachments(home, sessionsRoot, candidateDigests, liveSessions, digestIndex, extraRoots = {}) {
  if (candidateDigests.size === 0) return { removed: 0, bytesFreed: 0, skipped: false };

  const attRoot = extraRoots.attachmentRoot ?? join(home, 'attachments', 'v1');

  // Fast pre-check: filter out any sha256 strings (e.g. git hashes / text mentions)
  // that do not correspond to real files in `attachments/v1`. If none exist on disk,
  // skip the corpus scan completely (O(1)).
  const realCandidates = new Set();
  for (const d of candidateDigests) {
    if (await digestExistsInStore(attRoot, d)) realCandidates.add(d);
  }
  if (realCandidates.size === 0) return { removed: 0, bytesFreed: 0, skipped: false };

  // Build surviving reference set across live sessions + every remaining session log.
  const referenced = new Set();

  // 1) All live sessions still in memory (may hold unmaterialized refs).
  if (Array.isArray(liveSessions)) {
    for (const sess of liveSessions) {
      try {
        const events = typeof sess?.snapshotEvents === 'function' ? sess.snapshotEvents() : [];
        collectDigestsFromValue(events, referenced);
      } catch {
        // Fail-closed: if a live session cannot be inspected safely, skip GC.
        return { removed: 0, bytesFreed: 0, skipped: true };
      }
    }
  }

  // Check if live sessions alone already prove every real candidate is still referenced.
  const hasUnreferencedCandidate = () => {
    for (const d of realCandidates) {
      if (!referenced.has(d)) return true;
    }
    return false;
  };
  if (!hasUnreferencedCandidate()) return { removed: 0, bytesFreed: 0, skipped: false };

  // 2) Every remaining session log on disk (using persistent mtime+size digest index).
  let diskLogs;
  try {
    diskLogs = await listAllDiskLogFiles(sessionsRoot);
  } catch {
    return { removed: 0, bytesFreed: 0, skipped: true };
  }

  await digestIndex.ensureLoaded();
  const existingSet = new Set(diskLogs);
  digestIndex.pruneMissing(existingSet);

  for (const logFile of diskLogs) {
    if (!hasUnreferencedCandidate()) break;
    try {
      const digests = await digestIndex.getDigests(logFile);
      for (let i = 0; i < digests.length; i++) referenced.add(digests[i]);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      // Fail-closed: if any surviving log cannot be read, skip attachment GC.
      return { removed: 0, bytesFreed: 0, skipped: true };
    }
  }
  await digestIndex.saveIfDirty();

  const unreferenced = [];
  for (const d of realCandidates) {
    if (!referenced.has(d)) unreferenced.push(d);
  }
  if (unreferenced.length === 0) return { removed: 0, bytesFreed: 0, skipped: false };

  let removed = 0;
  let bytesFreed = 0;

  const measureAndRemoveFile = async (filePath) => {
    try {
      const st = await stat(filePath);
      if (st.isFile()) {
        await rm(filePath, { force: true });
        bytesFreed += st.size;
        return true;
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return false;
  };

  for (const digest of unreferenced) {
    const bucket = digest.slice(0, 2);
    let hit = false;

    // 1) Image object: attachments/v1/objects/<xx>/<sha256>
    const imgObj = join(attRoot, 'objects', bucket, digest);
    if (await measureAndRemoveFile(imgObj)) {
      hit = true;
      await rmdirIfEmpty(join(attRoot, 'objects', bucket));
    }

    // 2) File canonical object: attachments/v1/file-objects/<xx>/<sha256>
    const fileObj = join(attRoot, 'file-objects', bucket, digest);
    if (await measureAndRemoveFile(fileObj)) {
      hit = true;
      await rmdirIfEmpty(join(attRoot, 'file-objects', bucket));
    }

    // 3) File display-name aliases: attachments/v1/files/<xx>/<sha256>/*
    const fileAliasDir = join(attRoot, 'files', bucket, digest);
    try {
      const aliases = await readdir(fileAliasDir);
      for (const alias of aliases) {
        await rm(join(fileAliasDir, alias), { force: true });
        hit = true;
      }
      await rmdirIfEmpty(fileAliasDir);
      await rmdirIfEmpty(join(attRoot, 'files', bucket));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    if (hit) removed += 1;
  }

  // 4) Clear derived request-image cache if no stored image objects remain.
  try {
    const objectsDir = join(attRoot, 'objects');
    let hasObjects = false;
    try {
      const buckets = await readdir(objectsDir, { withFileTypes: true });
      for (const b of buckets) {
        if (!b.isDirectory()) continue;
        const inner = await readdir(join(objectsDir, b.name));
        if (inner.length > 0) { hasObjects = true; break; }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') hasObjects = true;
    }
    if (!hasObjects) {
      const reqImgCache = join(home, 'cache', 'attachments', 'request-images');
      await rm(reqImgCache, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cache cleanup.
  }

  return { removed, bytesFreed, skipped: false };
}

/** Remove local spill directories for deleted sessions across configured + temp default roots. */
async function cleanSpillFiles(ctx, sessionIds, extraSpillRoot) {
  if (sessionIds.length === 0) return { removed: 0, bytesFreed: 0 };
  const dirNames = new Set(
    sessionIds.map(id => 'session-' + createHash('sha256').update(id).digest('hex').slice(0, 12)),
  );
  const roots = new Set();
  if (typeof extraSpillRoot === 'string' && extraSpillRoot !== '') roots.add(resolve(extraSpillRoot));
  const spillService = typeof ctx?.get === 'function' ? ctx.get('spill') : ctx?.spill;
  if (typeof spillService?.root === 'string' && spillService.root !== '') {
    roots.add(resolve(spillService.root));
  }
  const tmpBase = tmpdir();
  try {
    const entries = await readdir(tmpBase, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith(DEFAULT_SPILL_PREFIX)) {
        roots.add(join(tmpBase, entry.name));
      }
    }
  } catch {
    // Ignore tmpdir scan issues.
  }

  let removed = 0;
  let bytesFreed = 0;
  for (const root of roots) {
    for (const name of dirNames) {
      const target = join(root, name);
      try {
        const files = await readdir(target, { withFileTypes: true });
        for (const f of files) {
          if (f.isFile()) {
            try {
              const st = await stat(join(target, f.name));
              bytesFreed += st.size;
              removed += 1;
            } catch {
              // ignore
            }
          }
        }
        await rm(target, { recursive: true, force: true });
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // Best-effort: spill cleanup should not fail session deletion.
        }
      }
    }
  }
  return { removed, bytesFreed };
}

/** Remove all scheduled tasks (active or paused/ended) exclusively targeting the deleted sessions. */
async function cleanSessionSchedules(ctx, sessionIdSet) {
  const schedule = typeof ctx?.get === 'function' ? ctx.get('schedule') : ctx?.schedule;
  if (!schedule || typeof schedule.list !== 'function') return 0;
  let removed = 0;
  try {
    let offset = 0;
    const limit = 200;
    const toDelete = [];
    for (;;) {
      const page = await schedule.list({ limit, offset });
      const items = Array.isArray(page?.items) ? page.items : [];
      for (const item of items) {
        const target = item?.target;
        if (target && (target.kind === 'session' || target.kind === 'new_once') && sessionIdSet.has(target.sessionId)) {
          toDelete.push(item.id);
        }
      }
      if (items.length < limit || offset + items.length >= (page?.total ?? 0)) break;
      offset += items.length;
    }
    for (const taskId of toDelete) {
      try {
        if (typeof schedule.delete === 'function') {
          await schedule.delete({ id: taskId });
          removed += 1;
        } else if (typeof schedule.edit === 'function') {
          await schedule.edit({ id: taskId, action: 'delete' });
          removed += 1;
        }
      } catch {
        // Best-effort per task.
      }
    }
  } catch {
    // Schedule service unavailable or failed to list.
  }
  return removed;
}

/** Extract direct subagent child IDs from a `subagentCatalog` projection row (O(1) in-memory). */
function extractChildIdsFromCatalogRow(rowVal) {
  const out = [];
  const values = rowVal?.head?.values;
  if (Array.isArray(values)) {
    for (const item of values) {
      if (item && typeof item.childId === 'string' && item.childId !== '' && item.mode !== 'external') {
        out.push(item.childId);
      }
    }
  }
  return out;
}

/**
 * Discover all descendant subagent session IDs belonging to `rootIds`.
 *
 * Fast path (O(descendants), <1ms): read the in-memory `sessionProjectionCache` table
 * (`subagentCatalog.val.head.values`) + live sessions in `ctx.sessions.list()`.
 * Fallback (only when projection cache has no record for a root — e.g. legacy/test fixtures):
 * consult `ctx.sessionPersistence.list()` at most once.
 */
async function collectDescendantSessionIds(ctx, rootIds) {
  const all = new Set(rootIds);
  const byParent = new Map();
  const addLink = (parentId, childId) => {
    if (!parentId || !childId) return;
    let list = byParent.get(parentId);
    if (!list) { list = []; byParent.set(parentId, list); }
    if (!list.includes(childId)) list.push(childId);
  };

  // 1) Live sessions in memory (O(live)).
  const liveList = typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : [];
  for (const sess of liveList) {
    const h = sess?.header;
    if (h?.origin === 'subagent' && h.parentSession) addLink(h.parentSession, h.id);
  }

  // 2) In-memory projection cache lookup (O(1) per visited node).
  const table = ctx.sessionProjectionCache?.requireTable?.();
  const hasTableGet = typeof table?.get === 'function';
  let needsPersistenceFallback = !hasTableGet;

  const queue = [...rootIds];
  const inspected = new Set();
  for (let pos = 0; pos < queue.length; pos++) {
    const current = queue[pos];
    if (inspected.has(current)) continue;
    inspected.add(current);

    if (hasTableGet) {
      const rec = table.get(current);
      if (rec?.rows?.subagentCatalog) {
        const children = extractChildIdsFromCatalogRow(rec.rows.subagentCatalog.val);
        for (const childId of children) addLink(current, childId);
      } else if (rec !== undefined) {
        // Projection cache record exists for this session and simply has no subagentCatalog row -> no children.
      } else {
        // No cached projection record for this session; fall back to persistence once.
        needsPersistenceFallback = true;
      }
    }

    const knownChildren = byParent.get(current);
    if (knownChildren) {
      for (const child of knownChildren) {
        if (!all.has(child)) {
          all.add(child);
          queue.push(child);
        }
      }
    }
  }

  // 3) Fallback to persistence listing ONLY when a session had no projection cache entry
  //    AND is not a brand-new blank/resident session with zero subagents.
  if (needsPersistenceFallback && typeof ctx.sessionPersistence?.list === 'function') {
    const liveIds = new Set(liveList.map(s => s?.id).filter(Boolean));
    const hasUncachedCold = [...inspected].some(sid => !liveIds.has(sid) && !(hasTableGet && table.get(sid)));
    if (hasUncachedCold) {
      try {
        const snapshots = await ctx.sessionPersistence.list();
        for (const snap of snapshots) {
          const h = snap?.header;
          if (h?.origin === 'subagent' && h.parentSession) addLink(h.parentSession, h.id);
        }
        const fallbackQueue = [...all];
        for (let pos = 0; pos < fallbackQueue.length; pos++) {
          const current = fallbackQueue[pos];
          const children = byParent.get(current);
          if (!children) continue;
          for (const child of children) {
            if (!all.has(child)) {
              all.add(child);
              fallbackQueue.push(child);
            }
          }
        }
      } catch {
        // Ignore fallback error; proceed with already discovered IDs.
      }
    }
  }

  // Return descendants first (bottom-up) so children are released before parents.
  const ordered = [...all];
  ordered.reverse();
  return ordered;
}

/** Query all active work for a session via the standard `workspace/session-activity` waterfall. */
async function querySessionActivity(ctx, sessionId) {
  const activity = await ctx.waterfall(
    'workspace/session-activity',
    { sessionId },
    () => Promise.resolve([]),
  );
  return Array.isArray(activity) ? activity : [];
}

/** Stop running work for a session via `workspace/session-stop` + agent cancellation and wait for quiescence. */
async function stopSessionWork(ctx, sessionId) {
  try {
    if (typeof ctx.parallel === 'function') {
      await ctx.parallel('workspace/session-stop', { sessionId });
    }
  } catch (error) {
    console.warn('[session-delete] workspace/session-stop warning for', sessionId, error);
  }
  const agent = ctx.agents.get(sessionId);
  if (agent) {
    try {
      if (typeof agent.cancel === 'function') agent.cancel({ kind: 'disposed' });
      if (typeof agent.whenIdle === 'function') {
        let timer;
        try {
          await Promise.race([
            agent.whenIdle(),
            new Promise(r => { timer = setTimeout(r, 8000); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      // Proceed to teardown check.
    }
  }
}

/** Release an idle resident agent/session so its write handle and kernel lock close cleanly. */
async function releaseResidentSession(ctx, id) {
  const resident = ctx.sessions.get(id);
  if (!resident) return false;
  const agent = ctx.agents.get(id);
  // DSH 0.2.2-rc.5 registers the per-agent teardown on the loop fiber.
  const parent = agent?.ctx?.fiber?.parent?.fiber;
  const effects = Array.from(parent?._disposables ?? []).filter(
    effect => effect[Symbol.for('cordis.effect')]?.label === 'agentLoop.scope(' + id + ')',
  );
  if (agent?.session !== resident || effects.length !== 1) {
    throw codedError('SESSION_DELETE_RELEASE_UNSUPPORTED', '无法安全释放此会话；请检查 DSH 与插件版本。');
  }
  await effects[0]();
  if (ctx.sessions.get(id)) {
    throw codedError('SESSION_DELETE_STILL_RESIDENT', '会话尚未释放，请稍后重试。');
  }
  return true;
}

class SessionDeleteService {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.home = resolveDshHome();
    this.options = options;
    this.digestIndex = new DigestIndexCache(this.home);
    this._tail = Promise.resolve();
    this._bgGcTail = Promise.resolve();
  }

  /** Serialize destructive runs so workspace updates never race each other. */
  _serialize(fn) {
    const next = this._tail.then(fn, fn);
    this._tail = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Queue attachment GC asynchronously after deletion finishes so the UI never blocks
   * for seconds scanning hundreds of megabytes of historical logs.
   * Exposed as `flushBackgroundGc()` for deterministic unit testing.
   */
  _enqueueBackgroundGc(sessionsRoot, candidateDigests) {
    if (candidateDigests.size === 0) return;
    const digestsCopy = new Set(candidateDigests);
    const task = this._bgGcTail.then(async () => {
      try {
        const liveSessions = typeof this.ctx.sessions?.list === 'function' ? this.ctx.sessions.list() : [];
        await gcAttachments(
          this.home,
          sessionsRoot,
          digestsCopy,
          liveSessions,
          this.digestIndex,
          { attachmentRoot: this.options.attachmentRoot },
        );
      } catch (error) {
        console.warn('[session-delete] background attachment GC warning', error);
      }
    });
    this._bgGcTail = task.then(() => undefined, () => undefined);
  }

  /** Wait for all queued background attachment GC tasks to settle (mainly for tests). */
  async flushBackgroundGc() {
    await this._bgGcTail;
  }

  _sessionsRoot(sampleLogPath) {
    if (typeof this.options.sessionsRoot === 'string') return this.options.sessionsRoot;
    const persistenceRoot = this.ctx.sessionPersistence?.config?.root;
    if (typeof persistenceRoot === 'string' && persistenceRoot.trim() !== '') return resolve(persistenceRoot);
    if (sampleLogPath) return dirname(dirname(dirname(sampleLogPath)));
    return join(this.home, 'sessions');
  }

  /**
   * Inspect one session before deletion: report whether it is active and how many
   * subagent sessions will be cleaned up along with it.
   */
  async inspectSession(sessionId) {
    const id = normalizeSessionId(sessionId);
    const allIds = await collectDescendantSessionIds(this.ctx, [id]);
    const activities = [];
    for (const sid of allIds) {
      const list = await querySessionActivity(this.ctx, sid);
      for (const item of list) activities.push(item);
    }
    return {
      sessionId: id,
      subagentCount: Math.max(0, allIds.length - 1),
      active: activities.length > 0,
      activities,
    };
  }

  /**
   * Inspect one workspace before batch cleanup / deletion.
   */
  async inspectWorkspace(workspaceId) {
    if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
      throw codedError('WORKSPACE_DELETE_INVALID_ID', '无效的工作区 ID。');
    }
    const workspace = this.ctx.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw codedError('WORKSPACE_NOT_FOUND', '未找到该工作区。');
    }
    const archivedSet = new Set(this.ctx.workspaceRegistry.archivedSessionIds ?? []);
    const sessionIds = [...workspace.sessionIds];
    let archivedCount = 0;
    const activeSessionIds = [];
    for (const sid of sessionIds) {
      if (archivedSet.has(sid)) archivedCount += 1;
      const act = await querySessionActivity(this.ctx, sid);
      if (act.length > 0) activeSessionIds.push(sid);
    }
    return {
      workspaceId: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessionCount: sessionIds.length,
      archivedCount,
      activeCount: activeSessionIds.length,
      activeSessionIds,
    };
  }

  /**
   * Delete one session (and its subagent descendants, schedules, spills, and unreferenced attachments).
   * @param sessionId - session identifier
   * @param options - optional `{ stopActivity?: boolean, awaitAttachmentGc?: boolean }`
   */
  async deleteSession(sessionId, options) {
    return this._serialize(async () => {
      try {
        return await this.run(sessionId, options);
      } catch (error) {
        console.warn('[session-delete] deleteSession failed', error);
        throw error;
      }
    });
  }

  /**
   * Clear sessions in a workspace (all or archived-only) and optionally remove the workspace registration.
   * Never deletes the user's project directory on disk.
   */
  async deleteWorkspace(request) {
    return this._serialize(async () => {
      try {
        return await this._runWorkspaceDelete(request);
      } catch (error) {
        console.warn('[session-delete] deleteWorkspace failed', error);
        throw error;
      }
    });
  }

  async _runWorkspaceDelete(request) {
    if (!request || typeof request !== 'object') {
      throw codedError('WORKSPACE_DELETE_INVALID_REQUEST', '无效的工作区删除请求。');
    }
    const {
      workspaceId,
      mode = 'delete-workspace-and-sessions', // 'delete-workspace-and-sessions' | 'clear-sessions' | 'clear-archived'
      stopActivity = false,
      awaitAttachmentGc = false,
    } = request;
    if (!['delete-workspace-and-sessions', 'clear-sessions', 'clear-archived'].includes(mode)) {
      throw codedError('WORKSPACE_DELETE_INVALID_MODE', '无效的工作区删除模式。');
    }

    if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
      throw codedError('WORKSPACE_DELETE_INVALID_ID', '无效的工作区 ID。');
    }
    const workspace = this.ctx.workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw codedError('WORKSPACE_NOT_FOUND', '未找到该工作区。');
    }

    const archivedSet = new Set(this.ctx.workspaceRegistry.archivedSessionIds ?? []);
    const allMemberIds = [...workspace.sessionIds];
    const targetIds = mode === 'clear-archived'
      ? allMemberIds.filter(id => archivedSet.has(id))
      : allMemberIds;

    const deletedSessionIds = [];
    const failedSessions = [];
    const candidateDigests = new Set();
    let sampleLogPath = null;
    let totalSchedulesRemoved = 0;
    let totalSpillsRemoved = 0;
    let totalBytesFreed = 0;
    let totalSubagentsRemoved = 0;

    for (const sid of targetIds) {
      try {
        const res = await this._deleteSessionCore(sid, { stopActivity, deferAttachmentGc: true });
        deletedSessionIds.push(sid);
        totalSubagentsRemoved += res.subagentsRemoved;
        totalSchedulesRemoved += res.schedulesRemoved;
        totalSpillsRemoved += res.spillsRemoved;
        totalBytesFreed += res.bytesFreed;
        if (res._sampleLogPath && !sampleLogPath) sampleLogPath = res._sampleLogPath;
        for (const d of res._candidateDigests) candidateDigests.add(d);
      } catch (error) {
        failedSessions.push({
          sessionId: sid,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let workspaceRemoved = false;
    if (mode === 'delete-workspace-and-sessions' && failedSessions.length === 0) {
      workspaceRemoved = await this.ctx.workspaceRegistry.delete(workspace.id);
    }

    let attachmentsRemoved = 0;
    let attachmentsSkipped = false;
    if (candidateDigests.size > 0) {
      const sessionsRoot = this._sessionsRoot(sampleLogPath);
      if (awaitAttachmentGc) {
        const liveSessions = typeof this.ctx.sessions?.list === 'function' ? this.ctx.sessions.list() : [];
        const gc = await gcAttachments(
          this.home,
          sessionsRoot,
          candidateDigests,
          liveSessions,
          this.digestIndex,
          { attachmentRoot: this.options.attachmentRoot },
        );
        attachmentsRemoved = gc.removed;
        attachmentsSkipped = gc.skipped;
        totalBytesFreed += gc.bytesFreed;
      } else {
        this._enqueueBackgroundGc(sessionsRoot, candidateDigests);
      }
    }

    return {
      workspaceId: workspace.id,
      mode,
      workspaceRemoved,
      deletedCount: deletedSessionIds.length,
      deletedSessionIds,
      failedCount: failedSessions.length,
      failedSessions,
      subagentsRemoved: totalSubagentsRemoved,
      schedulesRemoved: totalSchedulesRemoved,
      spillsRemoved: totalSpillsRemoved,
      attachmentsRemoved,
      attachmentsSkipped,
      bytesFreed: totalBytesFreed,
    };
  }

  /** Backward-compatible entry point used by existing tests and callers. */
  async run(sessionId, options = {}) {
    const res = await this._deleteSessionCore(sessionId, {
      stopActivity: Boolean(options?.stopActivity),
      deferAttachmentGc: false,
      awaitAttachmentGc: Boolean(options?.awaitAttachmentGc),
    });
    const { _candidateDigests, _sampleLogPath, ...publicSummary } = res;
    return publicSummary;
  }

  async _deleteSessionCore(
    sessionId,
    { stopActivity = false, deferAttachmentGc = false, awaitAttachmentGc = false } = {},
  ) {
    const id = normalizeSessionId(sessionId);
    const ctx = this.ctx;

    // 1) Collect target session + any descendant subagent sessions (bottom-up order).
    const allIds = await collectDescendantSessionIds(ctx, [id]);
    for (const sid of allIds) {
      if (normalizeSessionId(sid) !== sid) throw codedError('SESSION_DELETE_INVALID_ID', '无效的子会话 ID。');
    }
    const allIdSet = new Set(allIds);

    // 2) Activity guard across the whole lineage.
    const activeIds = [];
    for (const sid of allIds) {
      const activity = await querySessionActivity(ctx, sid);
      if (activity.length > 0) activeIds.push({ sessionId: sid, activity });
    }
    if (activeIds.length > 0) {
      if (!stopActivity) {
        console.warn('[session-delete] refused: session is still active', id);
        throw codedError('SESSION_DELETE_ACTIVE', '会话仍在运行或等待交互，无法删除。请先停止或完成该会话。');
      }
      for (const { sessionId: sid } of activeIds) {
        await stopSessionWork(ctx, sid);
      }
      for (const sid of allIds) {
        const remaining = await querySessionActivity(ctx, sid);
        if (remaining.length > 0) {
          throw codedError('SESSION_DELETE_ACTIVE', '部分后台任务尚未停止，请稍后重试。');
        }
      }
    }

    const summary = {
      sessionId: id,
      logDeleted: false,
      cacheDeleted: false,
      detached: false,
      subagentsRemoved: 0,
      schedulesRemoved: 0,
      spillsRemoved: 0,
      attachmentsRemoved: 0,
      attachmentsSkipped: false,
      bytesFreed: 0,
      clientNotified: false,
      _candidateDigests: new Set(),
      _sampleLogPath: null,
    };

    // 3) Delete each session's artifacts (children first, then target session).
    for (const sid of allIds) {
      const isRoot = sid === id;
      const single = await this._deleteOneArtifacts(sid, summary._candidateDigests);
      if (single.sampleLogPath && !summary._sampleLogPath) summary._sampleLogPath = single.sampleLogPath;
      summary.bytesFreed += single.bytesFreed;
      if (isRoot) {
        summary.logDeleted = single.logDeleted;
        summary.cacheDeleted = single.cacheDeleted;
        summary.detached = single.detached;
        summary.clientNotified = single.clientNotified;
      } else {
        summary.subagentsRemoved += 1;
      }
    }

    // 4) Remove schedules targeting these sessions now that the sessions are gone.
    summary.schedulesRemoved = await cleanSessionSchedules(ctx, allIdSet);

    // 5) Clean spill files owned by these sessions.
    const spillRes = await cleanSpillFiles(ctx, allIds, this.options.spillRoot);
    summary.spillsRemoved = spillRes.removed;
    summary.bytesFreed += spillRes.bytesFreed;

    // 6) Attachment GC: run in background by default so deletion returns immediately (<100ms),
    //    or await synchronously when requested (e.g. unit tests).
    if (!deferAttachmentGc && summary._candidateDigests.size > 0) {
      const sessionsRoot = this._sessionsRoot(summary._sampleLogPath);
      if (awaitAttachmentGc) {
        const liveSessions = typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : [];
        const gc = await gcAttachments(
          this.home,
          sessionsRoot,
          summary._candidateDigests,
          liveSessions,
          this.digestIndex,
          { attachmentRoot: this.options.attachmentRoot },
        );
        summary.attachmentsRemoved = gc.removed;
        summary.attachmentsSkipped = gc.skipped;
        summary.bytesFreed += gc.bytesFreed;
      } else {
        this._enqueueBackgroundGc(sessionsRoot, summary._candidateDigests);
      }
    }

    return summary;
  }

  /** Delete one concrete session's resident handle, cache, logs, lock, empty dirs, and registry rows. */
  async _deleteOneArtifacts(id, candidateDigests) {
    const ctx = this.ctx;
    const encodedId = encodeSegment(id);
    let bytesFreed = 0;

    // Capture digests from live session before releasing it (in case of unmaterialized events).
    const resident = ctx.sessions.get(id);
    if (resident) {
      try {
        if (typeof resident.snapshotEvents === 'function') {
          collectDigestsFromValue(resident.snapshotEvents(), candidateDigests);
        }
      } catch {
        // Ignore live inspection error; disk log will also be scanned.
      }
      await releaseResidentSession(ctx, id);
    }

    const snapshot = await ctx.sessionPersistence.stat(id);
    const logPath = snapshot?.location?.path;
    let logs = [];
    let sessionDirPath = null;
    if (snapshot) {
      if (
        !logPath ||
        snapshot.header?.id !== id ||
        snapshot.location.kind !== 'jsonl' ||
        (basename(dirname(logPath)) !== encodedId && basename(dirname(logPath)) !== id) ||
        !LOG_GENERATION_RE.test(basename(logPath))
      ) {
        throw codedError('SESSION_DELETE_LOCATION_MISMATCH', '无法确认会话日志位置，已停止删除。');
      }
      sessionDirPath = dirname(logPath);
      const names = await readdir(sessionDirPath);
      if (!names.includes(basename(logPath))) {
        throw codedError('SESSION_DELETE_LOG_CHANGED', '会话日志已发生变化，请重试。');
      }
      // Keep the current generation last so a failure while removing older generations preserves discoverability.
      logs = names
        .filter(name => LOG_GENERATION_RE.test(name) && name !== basename(logPath))
        .concat(basename(logPath));
    }

    // Collect attachment digests from this session's own log generations before removing them.
    const removedLogPaths = [];
    if (sessionDirPath) {
      for (const name of logs) {
        const fullPath = join(sessionDirPath, name);
        removedLogPaths.push(fullPath);
        try {
          const st = await stat(fullPath);
          bytesFreed += st.size;
        } catch {
          // ignore
        }
        try {
          const found = await scanLogFileDigests(fullPath);
          for (const d of found) candidateDigests.add(d);
        } catch {
          // Best-effort digest collection for this session.
        }
      }
    }

    // Inspect projection cache directory before mutating anything.
    const cacheDir = join(this.home, ...CACHE_SUBDIR);
    let records;
    try {
      records = await readdir(cacheDir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      records = [];
    }

    // Re-check that the session was not reopened while we awaited I/O.
    if (ctx.sessions.get(id)) {
      throw codedError('SESSION_DELETE_REOPENED', '会话已重新打开，请重试。');
    }

    // Remove projection cache (queued behind any session/disposed write).
    let cacheDeleted = false;
    const table = ctx.sessionProjectionCache?.requireTable?.();
    if (table && typeof table.delete === 'function') {
      cacheDeleted = Boolean(await table.delete(id));
    }
    for (const name of records) {
      if (
        name === id + '.json' ||
        name.startsWith(id + '.json.bak.') ||
        name === encodedId + '.json' ||
        name.startsWith(encodedId + '.json.bak.')
      ) {
        const full = join(cacheDir, name);
        try {
          const st = await stat(full);
          if (st.isFile()) bytesFreed += st.size;
        } catch {
          // ignore
        }
        await rm(full, { force: true });
        cacheDeleted = true;
      }
    }

    // Remove log generations (older first, current generation last).
    let logDeleted = false;
    if (sessionDirPath) {
      for (const name of logs) {
        await rm(join(sessionDirPath, name), { force: true });
        logDeleted = true;
      }
      // Clean up POSIX session.lock so the session directory can be removed cleanly.
      await rm(join(sessionDirPath, SESSION_LOCK_FILE), { force: true });
      const removedSessionDir = await rmdirIfEmpty(sessionDirPath);
      if (removedSessionDir) {
        await rmdirIfEmpty(dirname(sessionDirPath));
      }
      this.digestIndex.dropPaths(removedLogPaths);
    }

    // Clean workspace registry state (archive, pin, workspace membership).
    const registry = ctx.workspaceRegistry;
    await registry.unarchiveSession(id);
    await registry.unpinSession(id);
    for (const workspace of registry.list()) {
      if (workspace.sessionIds.includes(id)) {
        await workspace.detachSession(id);
      }
    }

    // Clear optional internal caches AFTER detach/unarchive so deleted IDs don't stay stale in memory.
    try { ctx.sessionPersistence?.coldLogMemo?.delete?.(id); } catch { /* ignore */ }
    try {
      ctx.workspaceRegistry?.headers?.delete?.(id);
      ctx.workspaceRegistry?.sessionPaths?.delete?.(id);
      ctx.workspaceRegistry?.missingSessionPaths?.delete?.(id);
    } catch { /* ignore */ }

    // Notify clients so the sidebar list updates immediately.
    ctx.emit('api-session/removed', id);

    return {
      logDeleted,
      cacheDeleted,
      detached: true,
      clientNotified: true,
      bytesFreed,
      sampleLogPath: logPath ?? null,
    };
  }
}

Object.defineProperty(SessionDeleteService.prototype, REMOTE_METHODS_KEY, {
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'inspectSession', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'inspectWorkspace', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'deleteSession', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'deleteWorkspace', invocation: Object.freeze({ kind: 'direct' }) }),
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
    Object.defineProperty(service, 'typertRemote', {
      value: Object.freeze({ service, serviceKey: 'sessionDelete', namespace: 'sessionDelete' }),
      enumerable: false,
      writable: false,
      configurable: false,
    });
    ctx.reflect.provide('sessionDelete', service);
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => async () => { await service.flushBackgroundGc(); }, 'session-delete: drain background gc');
    }
  } catch (error) {
    console.error('[session-delete] apply failed', error);
    throw error;
  }
}
