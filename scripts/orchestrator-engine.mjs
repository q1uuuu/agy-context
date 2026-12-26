/**
 * @fileoverview Zero-native-build Orchestrator Engine powered by Node built-in `node:sqlite`.
 * Manages project-scoped task DAGs, cycle detection, file-scope conflict avoidance,
 * UI design->impl split enforcement, supervised/autonomous workflow gates,
 * structured comments/attachments, and Git-friendly product.yaml product trees.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { listKnownWorkspaces } from './task-monitor.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

export const ORCH_STATUSES = ['todo', 'in_progress', 'review', 'done', 'archived'];
export const ORCH_PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
export const ORCH_SIZES = ['small', 'medium', 'large'];
export const ORCH_TYPES = ['epic', 'feature', 'ui_design', 'ui_impl', 'bugfix', 'refactor', 'test', 'migration'];
export const COMMENT_KINDS = ['plan', 'walkthrough', 'review', 'question', 'permission', 'note', 'system'];
export const REVIEW_VERDICTS = ['pass', 'changes_requested'];
export const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_INLINE_ATTACHMENT_BYTES = 2 * 1024 * 1024;

function requireDatabaseSync() {
  if (!DatabaseSync) {
    throw new Error('当前 Node 运行时不支持内置 node:sqlite，请使用 Antigravity 内置 runtime 或 Node >= 22。');
  }
  return DatabaseSync;
}

function normalizeFsPath(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      try {
        s = decodeURIComponent(s.replace(/^file:\/\//i, ''));
      } catch {
        s = s.replace(/^file:\/\//i, '');
      }
      if (/^\/[a-zA-Z]:/.test(s)) {
        s = s.slice(1);
      }
    }
  }
  return path.resolve(s);
}

/**
 * Resolve target workspace root cleanly for both Agent calls and global Dashboard UI.
 * @param {string} [explicitRoot]
 * @returns {string}
 */
export function resolveWorkspaceRoot(explicitRoot = '') {
  const explicit = normalizeFsPath(explicitRoot);
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }

  for (const envKey of ['ANTIGRAVITY_WORKSPACE_ROOT', 'ANTIGRAVITY_PROJECT_ROOT', 'WORKSPACE_ROOT']) {
    const val = normalizeFsPath(process.env[envKey]);
    if (val && fs.existsSync(val)) return val;
  }

  const known = listKnownWorkspaces(64);
  const withActiveTasks = known.find(w => (w.activeTaskCount || 0) > 0);
  if (withActiveTasks) return path.resolve(withActiveTasks.workspacePath);
  const withDb = known.find(w => w.hasOrchDb);
  if (withDb) return path.resolve(withDb.workspacePath);
  if (known.length > 0) return path.resolve(known[0].workspacePath);

  const cwd = path.resolve(process.cwd());
  return fs.existsSync(cwd) ? cwd : PLUGIN_ROOT;
}

export function getOrchDir(workspaceRoot) {
  return path.join(resolveWorkspaceRoot(workspaceRoot), '.agents', 'agy-orchestrator');
}

export function getDbPath(workspaceRoot) {
  return path.join(getOrchDir(workspaceRoot), 'tasks.sqlite');
}

export function getSignalPath(workspaceRoot) {
  return path.join(getOrchDir(workspaceRoot), '.orch-signal');
}

function getAttachmentsDir(workspaceRoot) {
  return path.join(getOrchDir(workspaceRoot), 'attachments');
}

function ensureOrchDirs(workspaceRoot) {
  const dir = getOrchDir(workspaceRoot);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function touchSignal(workspaceRoot, rev, reason = 'mutation', { preserveRev = false } = {}) {
  try {
    ensureOrchDirs(workspaceRoot);
    const sigPath = getSignalPath(workspaceRoot);
    let effectiveRev = Number(rev) || 0;
    if (preserveRev) {
      let existingRev = 0;
      try {
        if (fs.existsSync(sigPath)) {
          const parsed = JSON.parse(fs.readFileSync(sigPath, 'utf8'));
          existingRev = Number(parsed?.rev) || 0;
        }
      } catch {}
      effectiveRev = Math.max(effectiveRev, existingRev);
    }
    const payload = JSON.stringify({
      rev: effectiveRev,
      reason: String(reason || 'mutation'),
      at: Date.now()
    });
    const tmpPath = `${sigPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, sigPath);
    } catch {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      fs.writeFileSync(sigPath, payload, 'utf8');
    }
  } catch {
    // Non-fatal if signal touch fails
  }
}

const initializedDbPaths = new Set();

function isSchemaOrReadOnlyRecoverableError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('no such table') || msg.includes('readonly') || msg.includes('read-only');
}

function openDb(workspaceRoot, { createIfMissing = true, readOnly = false } = {}) {
  const Db = requireDatabaseSync();
  const root = resolveWorkspaceRoot(workspaceRoot);
  const dbPath = getDbPath(root);
  const exists = fs.existsSync(dbPath);
  if ((!createIfMissing || readOnly) && !exists) {
    return { db: null, workspaceRoot: root, dbPath };
  }
  if (readOnly) {
    const db = new Db(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
    } catch (err) {
      try { db.close(); } catch {}
      throw err;
    }
    return { db, workspaceRoot: root, dbPath };
  }
  ensureOrchDirs(root);
  const db = new Db(dbPath);
  try {
    if (exists && initializedDbPaths.has(dbPath)) {
      db.exec(`
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
      `);
    } else {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
      `);
      initSchema(db);
      initializedDbPaths.add(dbPath);
    }
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }
  return { db, workspaceRoot: root, dbPath };
}

function withReadOnlyDb(workspaceRoot, fn) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const dbPath = getDbPath(root);
  if (!fs.existsSync(dbPath)) {
    return fn(null, root);
  }
  let roDb = null;
  try {
    ({ db: roDb } = openDb(root, { createIfMissing: false, readOnly: true }));
    return fn(roDb, root);
  } catch (err) {
    if (!isSchemaOrReadOnlyRecoverableError(err)) {
      throw err;
    }
    if (roDb) {
      try { roDb.close(); } catch {}
      roDb = null;
    }
    initializedDbPaths.delete(dbPath);
    const { db: rwDb } = openDb(root, { createIfMissing: false, readOnly: false });
    try {
      return fn(rwDb, root);
    } finally {
      if (rwDb) rwDb.close();
    }
  } finally {
    if (roDb) {
      try { roDb.close(); } catch {}
    }
  }
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      parent_id TEXT DEFAULT '',
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      task_type TEXT NOT NULL DEFAULT 'feature',
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'P2',
      size TEXT NOT NULL DEFAULT 'medium',
      model_hint TEXT DEFAULT '',
      depends_on TEXT NOT NULL DEFAULT '[]',
      scope TEXT NOT NULL DEFAULT '[]',
      verification_cmd TEXT DEFAULT '',
      acceptance_criteria TEXT DEFAULT '',
      plan_md TEXT DEFAULT '',
      walkthrough_md TEXT DEFAULT '',
      followups_json TEXT NOT NULL DEFAULT '[]',
      subagent_id TEXT DEFAULT '',
      subagent_role TEXT DEFAULT '',
      worktree_branch TEXT DEFAULT 'branch',
      locked_scope INTEGER NOT NULL DEFAULT 0,
      approved_by_user INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL DEFAULT 0,
      review_at INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'note',
      author TEXT NOT NULL DEFAULT 'agent',
      body TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_comments_task ON comments(task_id, created_at);

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      byte_size INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_attachments_task ON attachments(task_id);
  `);

  // Idempotent schema migration for existing DBs
  const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name));
  if (!cols.has('started_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0;');
  }
  if (!cols.has('review_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN review_at INTEGER NOT NULL DEFAULT 0;');
  }

  const defaults = [
    ['rev', '1'],
    ['mode', 'supervised'],
    ['max_concurrency', '4'],
    ['max_review_rounds', '3'],
    ['next_epic_seq', '1'],
    ['next_task_seq', '1'],
    ['updated_at', String(Date.now())]
  ];
  const stmt = db.prepare('INSERT OR IGNORE INTO board_metadata (key, value) VALUES (?, ?)');
  for (const [k, v] of defaults) {
    stmt.run(k, v);
  }
}

function getMetaValue(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM board_metadata WHERE key = ?').get(key);
  return row ? String(row.value) : fallback;
}

function setMetaValue(db, key, value) {
  db.prepare(`
    INSERT INTO board_metadata (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function bumpRevision(db) {
  const nextRev = (parseInt(getMetaValue(db, 'rev', '1'), 10) || 1) + 1;
  setMetaValue(db, 'rev', String(nextRev));
  setMetaValue(db, 'updated_at', String(Date.now()));
  return nextRev;
}

function allocTaskId(db, isEpic = false, reservedIds = null) {
  const seqKey = isEpic ? 'next_epic_seq' : 'next_task_seq';
  const prefix = isEpic ? 'E' : 'T';
  let seq = parseInt(getMetaValue(db, seqKey, '1'), 10) || 1;
  const checkStmt = db.prepare('SELECT 1 FROM tasks WHERE id = ?');
  while (reservedIds?.has(`${prefix}-${seq}`) || checkStmt.get(`${prefix}-${seq}`)) {
    seq++;
  }
  const allocated = `${prefix}-${seq}`;
  if (reservedIds) reservedIds.add(allocated);
  setMetaValue(db, seqKey, String(seq + 1));
  return allocated;
}

function sanitizeId(raw) {
  const s = String(raw || '').trim();
  if (!s || !/^[a-zA-Z0-9_-]{1,48}$/.test(s)) return '';
  return s;
}

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeStringArray(val) {
  if (!val) return [];
  const arr = Array.isArray(val)
    ? val
    : (typeof val === 'string' ? val.split(/[,\n]/).map(s => s.trim()) : []);
  return Array.from(new Set(arr.map(s => String(s || '').trim()).filter(Boolean)));
}

export function normalizeScopePath(p) {
  let s = String(p || '').trim().replace(/\\/g, '/');
  if (!s) return '';
  s = s.replace(/^\.\//, '').replace(/\/\*+$/, '').replace(/\*+$/, '').replace(/\/+$/, '');
  return s.toLowerCase();
}

export function scopesOverlap(scopeA, scopeB) {
  const aList = normalizeStringArray(scopeA).map(normalizeScopePath).filter(Boolean);
  const bList = normalizeStringArray(scopeB).map(normalizeScopePath).filter(Boolean);
  if (aList.length === 0 || bList.length === 0) return false;
  for (const a of aList) {
    for (const b of bList) {
      if (a === b || a === '.' || b === '.') return true;
      if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
    }
  }
  return false;
}

function findOverlapPeers(candidateScope, otherScopesList) {
  const conflicts = [];
  for (const entry of otherScopesList) {
    if (scopesOverlap(candidateScope, entry.scope)) {
      conflicts.push(entry.id);
    }
  }
  return conflicts;
}

/**
 * Verify that all changed file paths stay within declared scope prefixes.
 */
export function verifyTaskScope(scope, changedFiles) {
  const scopeList = normalizeStringArray(scope).map(normalizeScopePath).filter(Boolean);
  const files = normalizeStringArray(changedFiles);
  if (scopeList.length === 0 || files.length === 0) {
    return { ok: true, outOfScopeFiles: [], checkedCount: files.length };
  }
  const outOfScopeFiles = [];
  for (const rawFile of files) {
    const f = normalizeScopePath(rawFile);
    if (!f) continue;
    const matched = scopeList.some(s => s === '.' || f === s || f.startsWith(`${s}/`));
    if (!matched) outOfScopeFiles.push(rawFile);
  }
  return {
    ok: outOfScopeFiles.length === 0,
    outOfScopeFiles,
    checkedCount: files.length
  };
}

function hydrateTaskRow(row, commentCountMap = null, attachmentCountMap = null, reviewSummaryMap = null) {
  const dependsOn = normalizeStringArray(safeJsonParse(row.depends_on, []));
  const scope = normalizeStringArray(safeJsonParse(row.scope, []));
  const parsedFollowups = safeJsonParse(row.followups_json, []);
  const followups = Array.isArray(parsedFollowups) ? parsedFollowups.slice(0, 3) : [];
  return {
    id: row.id,
    parentId: row.parent_id || '',
    title: row.title,
    description: row.description || '',
    taskType: row.task_type || 'feature',
    status: row.status || 'todo',
    priority: row.priority || 'P2',
    size: row.size || 'medium',
    modelHint: row.model_hint || '',
    dependsOn,
    scope,
    verificationCmd: row.verification_cmd || '',
    acceptanceCriteria: row.acceptance_criteria || '',
    planMd: row.plan_md || '',
    walkthroughMd: row.walkthrough_md || '',
    followups,
    subagentId: row.subagent_id || '',
    subagentRole: row.subagent_role || '',
    worktreeBranch: row.worktree_branch || 'branch',
    lockedScope: Boolean(row.locked_scope),
    approvedByUser: Boolean(row.approved_by_user),
    position: Number(row.position) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    startedAt: Number(row.started_at) || 0,
    reviewAt: Number(row.review_at) || 0,
    completedAt: Number(row.completed_at) || 0,
    commentCount: commentCountMap ? (commentCountMap.get(row.id) || 0) : 0,
    attachmentCount: attachmentCountMap ? (attachmentCountMap.get(row.id) || 0) : 0,
    reviewSummary: reviewSummaryMap ? (reviewSummaryMap.get(row.id) || null) : null
  };
}

/**
 * Detect cycles in the task dependency graph using 3-color DFS.
 * @param {Map<string, string[]>} adjMap taskId -> dependsOn[]
 * @returns {{ hasCycle: boolean, cyclePath: string[] }}
 */
export function detectDependencyCycle(adjMap) {
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    const deps = adjMap.get(node) || [];
    for (const dep of deps) {
      if (!adjMap.has(dep)) continue;
      const st = state.get(dep) || 0;
      if (st === 1) {
        const idx = stack.indexOf(dep);
        return [...stack.slice(idx), dep];
      }
      if (st === 0) {
        const found = dfs(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  }

  for (const id of adjMap.keys()) {
    if ((state.get(id) || 0) === 0) {
      const cycle = dfs(id);
      if (cycle) return { hasCycle: true, cyclePath: cycle };
    }
  }
  return { hasCycle: false, cyclePath: [] };
}

function buildAdjMap(tasks, overrides = new Map()) {
  const map = new Map();
  for (const t of tasks) {
    map.set(t.id, normalizeStringArray(t.dependsOn));
  }
  for (const [id, deps] of overrides.entries()) {
    map.set(id, normalizeStringArray(deps));
  }
  return map;
}

/**
 * Enrich tasks with dependency gate states, topological layers, and critical path markers.
 */
export function computeDagInsights(tasks) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const doneStatuses = new Set(['done', 'archived']);
  const layerMemo = new Map();
  const visiting = new Set();

  function getLayer(id) {
    if (layerMemo.has(id)) return layerMemo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const t = byId.get(id);
    let maxParentLayer = -1;
    for (const depId of (t?.dependsOn || [])) {
      if (byId.has(depId)) {
        maxParentLayer = Math.max(maxParentLayer, getLayer(depId));
      }
    }
    visiting.delete(id);
    const layer = maxParentLayer + 1;
    layerMemo.set(id, layer);
    return layer;
  }

  // Compute size-weighted longest path per Epic group for critical path highlighting
  const SIZE_WEIGHT = { small: 1, medium: 2, large: 4 };
  const criticalPathIds = new Set();
  const nonEpicTasks = tasks.filter(t => t.taskType !== 'epic');
  const groups = new Map();
  for (const t of nonEpicTasks) {
    const gKey = t.parentId || '__root__';
    if (!groups.has(gKey)) groups.set(gKey, []);
    groups.get(gKey).push(t);
  }

  for (const groupTasks of groups.values()) {
    const groupIds = new Set(groupTasks.map(t => t.id));
    const dependents = new Map(groupTasks.map(t => [t.id, []]));
    for (const t of groupTasks) {
      for (const depId of t.dependsOn) {
        if (groupIds.has(depId)) dependents.get(depId).push(t.id);
      }
    }

    const memo = new Map();
    const nextOnChain = new Map();
    const longestDownstream = (id, seen = new Set()) => {
      if (memo.has(id)) return memo.get(id);
      if (seen.has(id)) return { weight: 0, count: 0 };
      seen.add(id);
      let bestWeight = 0;
      let bestCount = 0;
      let bestChild = '';
      for (const cid of (dependents.get(id) || [])) {
        const cand = longestDownstream(cid, seen);
        if (cand.weight > bestWeight || (cand.weight === bestWeight && cand.count > bestCount)) {
          bestWeight = cand.weight;
          bestCount = cand.count;
          bestChild = cid;
        }
      }
      seen.delete(id);
      const nodeW = SIZE_WEIGHT[byId.get(id)?.size] || 2;
      const res = { weight: nodeW + bestWeight, count: 1 + bestCount };
      memo.set(id, res);
      if (bestChild) nextOnChain.set(id, bestChild);
      return res;
    };

    let bestRoot = '';
    let bestRootWeight = 0;
    let bestRootCount = 0;
    for (const t of groupTasks) {
      const hasGroupParent = t.dependsOn.some(d => groupIds.has(d));
      if (hasGroupParent) continue;
      const res = longestDownstream(t.id);
      if (res.count >= 2 && (res.weight > bestRootWeight || (res.weight === bestRootWeight && res.count > bestRootCount))) {
        bestRootWeight = res.weight;
        bestRootCount = res.count;
        bestRoot = t.id;
      }
    }
    if (bestRoot) {
      let cur = bestRoot;
      const visited = new Set();
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        criticalPathIds.add(cur);
        cur = nextOnChain.get(cur) || '';
      }
    }
  }

  // Parent epic rollup (aligned with active non-archived <=5d board window)
  const cutoff = Date.now() - FIVE_DAYS_MS;
  const childrenByParent = new Map();
  for (const t of tasks) {
    const isOldDone = t.status === 'done' && t.completedAt > 0 && t.completedAt < cutoff;
    if (t.status === 'archived' || isOldDone) continue;
    if (t.parentId) {
      if (!childrenByParent.has(t.parentId)) childrenByParent.set(t.parentId, []);
      childrenByParent.get(t.parentId).push(t);
    }
  }

  const enriched = tasks.map(t => {
    const validDeps = t.dependsOn.filter(d => byId.has(d));
    const blockedBy = validDeps.filter(d => !doneStatuses.has(byId.get(d)?.status));
    const totalDeps = validDeps.length;
    const doneDeps = totalDeps - blockedBy.length;
    const hasVerification = Boolean((t.verificationCmd || '').trim() || (t.acceptanceCriteria || '').trim());
    const children = childrenByParent.get(t.id) || [];
    const childDone = children.filter(c => doneStatuses.has(c.status)).length;
    return {
      ...t,
      depStatus: {
        totalDeps,
        doneDeps,
        blockedBy,
        isBlocked: blockedBy.length > 0
      },
      hasVerification,
      dagLayer: getLayer(t.id),
      isCriticalPath: criticalPathIds.has(t.id),
      childSummary: children.length > 0
        ? {
            total: children.length,
            done: childDone,
            running: children.filter(c => c.status === 'in_progress').length,
            review: children.filter(c => c.status === 'review').length
          }
        : null
    };
  });

  return {
    tasks: enriched,
    criticalPathIds: Array.from(criticalPathIds)
  };
}

function loadAllTasksRaw(db) {
  const rows = db.prepare('SELECT * FROM tasks ORDER BY position ASC, created_at ASC').all();
  const cRows = db.prepare('SELECT task_id, COUNT(*) AS cnt FROM comments GROUP BY task_id').all();
  const commentCountMap = new Map(cRows.map(r => [r.task_id, Number(r.cnt) || 0]));
  const aRows = db.prepare('SELECT task_id, COUNT(*) AS cnt FROM attachments GROUP BY task_id').all();
  const attachmentCountMap = new Map(aRows.map(r => [r.task_id, Number(r.cnt) || 0]));
  const revRows = db.prepare(
    "SELECT task_id, meta_json, created_at FROM comments WHERE kind = 'review' ORDER BY created_at ASC, id ASC"
  ).all();
  const reviewSummaryMap = new Map();
  for (const r of revRows) {
    const prev = reviewSummaryMap.get(r.task_id);
    const meta = safeJsonParse(r.meta_json, {});
    const count = (prev?.count || 0) + 1;
    const round = Number.isInteger(meta?.round) && meta.round > 0 ? meta.round : count;
    const verdict = REVIEW_VERDICTS.includes(meta?.verdict) ? meta.verdict : (prev?.verdict || '');
    reviewSummaryMap.set(r.task_id, {
      count,
      round,
      verdict,
      updatedAt: Number(r.created_at) || 0
    });
  }
  return rows.map(r => hydrateTaskRow(r, commentCountMap, attachmentCountMap, reviewSummaryMap));
}

function buildEmptyBoard(root) {
  return {
    exists: false,
    workspaceRoot: root,
    workspaceName: path.basename(root),
    version: 0,
    mode: 'supervised',
    maxConcurrency: 4,
    tasks: [],
    archivedTasks: [],
    epics: [],
    counts: {
      todo: 0,
      in_progress: 0,
      review: 0,
      done: 0,
      archived: 0,
      blocked: 0,
      total: 0
    },
    criticalPathIds: []
  };
}

/**
 * Get current board snapshot (fast path for unchanged version).
 */
export function getBoardState(workspaceRoot, { sinceVersion = null, includeArchived = false } = {}) {
  return withReadOnlyDb(workspaceRoot, (db, root) => {
    if (!db) {
      if (sinceVersion === 0) {
        return { unchanged: true, version: 0, workspaceRoot: root };
      }
      return buildEmptyBoard(root);
    }

    const rev = parseInt(getMetaValue(db, 'rev', '1'), 10) || 1;
    if (sinceVersion !== null && sinceVersion !== undefined && Number(sinceVersion) === rev) {
      return { unchanged: true, version: rev, workspaceRoot: root };
    }

    const mode = getMetaValue(db, 'mode', 'supervised') === 'autonomous' ? 'autonomous' : 'supervised';
    const maxConcurrency = Math.max(1, Math.min(8, parseInt(getMetaValue(db, 'max_concurrency', '4'), 10) || 4));
    const rawTasks = loadAllTasksRaw(db);
    const { tasks: enriched, criticalPathIds } = computeDagInsights(rawTasks);
    const cutoff = Date.now() - FIVE_DAYS_MS;

    const activeTasks = [];
    const archivedTasks = [];
    for (const t of enriched) {
      const isOldDone = t.status === 'done' && t.completedAt > 0 && t.completedAt < cutoff;
      if (t.status === 'archived' || isOldDone) {
        archivedTasks.push({ ...t, autoArchivedByAge: isOldDone });
      } else {
        activeTasks.push(t);
      }
    }

    const epics = activeTasks.filter(t => t.taskType === 'epic');
    const counts = {
      todo: activeTasks.filter(t => t.status === 'todo').length,
      in_progress: activeTasks.filter(t => t.status === 'in_progress').length,
      review: activeTasks.filter(t => t.status === 'review').length,
      done: activeTasks.filter(t => t.status === 'done').length,
      archived: archivedTasks.length,
      blocked: activeTasks.filter(t => t.status === 'todo' && t.depStatus.isBlocked).length,
      total: activeTasks.length
    };

    return {
      exists: true,
      unchanged: false,
      workspaceRoot: root,
      workspaceName: path.basename(root),
      version: rev,
      mode,
      maxConcurrency,
      tasks: activeTasks,
      archivedTasks: includeArchived ? archivedTasks : [],
      epics,
      counts,
      criticalPathIds
    };
  });
}

function appendCommentStmt(db, { taskId, kind = 'note', author = 'system', body, meta = {} }) {
  const cleanKind = COMMENT_KINDS.includes(kind) ? kind : 'note';
  db.prepare(`
    INSERT INTO comments (task_id, kind, author, body, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(taskId, cleanKind, String(author || 'agent'), String(body || ''), JSON.stringify(meta || {}), Date.now());
}

/**
 * Create a single task or Epic.
 */
export function createTask(workspaceRoot, input = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw new Error('任务标题不能为空');

  const taskType = ORCH_TYPES.includes(input.taskType) ? input.taskType : 'feature';
  const status = ORCH_STATUSES.includes(input.status) ? input.status : 'todo';
  const priority = ORCH_PRIORITIES.includes(input.priority) ? input.priority : 'P2';
  const size = ORCH_SIZES.includes(input.size) ? input.size : 'medium';
  const dependsOn = normalizeStringArray(input.dependsOn);
  const scope = normalizeStringArray(input.scope);
  const verificationCmd = String(input.verificationCmd || '').trim();
  const acceptanceCriteria = String(input.acceptanceCriteria || '').trim();

  if ((status === 'in_progress' || status === 'review' || status === 'done') && taskType !== 'epic' && !verificationCmd && !acceptanceCriteria) {
    throw new Error('前置验证门禁未满足：进入执行、待查收或完成前必须填写验证命令（verification_cmd）或验收标准。');
  }

  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const existing = loadAllTasksRaw(db);
    const id = sanitizeId(input.id) || allocTaskId(db, taskType === 'epic');
    if (existing.some(t => t.id === id)) {
      throw new Error(`任务 ID 已存在: ${id}`);
    }

    const existingIdSet = new Set(existing.map(t => t.id));
    const missingDeps = dependsOn.filter(d => d !== id && !existingIdSet.has(d));
    if (missingDeps.length > 0) {
      throw new Error(`前置依赖不存在: ${missingDeps.join(', ')}`);
    }

    const adj = buildAdjMap(existing, new Map([[id, dependsOn]]));
    const cycle = detectDependencyCycle(adj);
    if (cycle.hasCycle) {
      throw new Error(`检测到依赖循环: ${cycle.cyclePath.join(' -> ')}`);
    }

    if (status === 'in_progress') {
      const doneSet = new Set(existing.filter(t => t.status === 'done' || t.status === 'archived').map(t => t.id));
      const unfinished = dependsOn.filter(d => existing.some(t => t.id === d) && !doneSet.has(d));
      if (unfinished.length > 0) {
        throw new Error(`前置依赖未完成: ${unfinished.join(', ')}`);
      }
    }

    const now = Date.now();
    const maxPosRow = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM tasks WHERE status = ?').get(status);
    const pos = (Number(maxPosRow?.m) || 0) + 1;
    const followups = Array.isArray(input.followups) ? input.followups.slice(0, 3) : [];

    db.prepare(`
      INSERT INTO tasks (
        id, parent_id, title, description, task_type, status, priority, size,
        model_hint, depends_on, scope, verification_cmd, acceptance_criteria,
        plan_md, walkthrough_md, followups_json, subagent_id, subagent_role,
        worktree_branch, locked_scope, approved_by_user, position, created_at, updated_at,
        started_at, review_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      String(input.parentId || '').trim(),
      title,
      String(input.description || '').trim(),
      taskType,
      status,
      priority,
      size,
      String(input.modelHint || '').trim(),
      JSON.stringify(dependsOn),
      JSON.stringify(scope),
      verificationCmd,
      acceptanceCriteria,
      String(input.planMd || ''),
      String(input.walkthroughMd || ''),
      JSON.stringify(followups),
      String(input.subagentId || '').trim(),
      String(input.subagentRole || '').trim(),
      String(input.worktreeBranch || (taskType === 'epic' ? 'inherit' : 'branch')).trim(),
      status === 'review' ? 1 : 0,
      status === 'done' ? 1 : 0,
      pos,
      now,
      now,
      status === 'in_progress' || status === 'review' || status === 'done' ? now : 0,
      status === 'review' ? now : 0,
      status === 'done' ? now : 0
    );

    if (input.planMd) {
      appendCommentStmt(db, { taskId: id, kind: 'plan', author: input.author || 'user', body: input.planMd });
    }
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `create:${id}`);
    return getTaskDetail(root, id, db);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Batch decompose an Epic and/or subtasks with UI Design->Impl split & DAG cycle checks.
 */
export function decomposeTasks(workspaceRoot, { epic = null, tasks = [], parentId = '', author = 'coordinator' } = {}) {
  if (!epic && (!Array.isArray(tasks) || tasks.length === 0)) {
    throw new Error('请提供 epic 或 tasks 列表');
  }

  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const existing = loadAllTasksRaw(db);
    const existingIds = new Set(existing.map(t => t.id));
    const now = Date.now();
    let effectiveParentId = sanitizeId(parentId);
    const createdIds = [];

    if (epic && epic.title) {
      const epicId = sanitizeId(epic.id) || allocTaskId(db, true);
      if (existingIds.has(epicId)) throw new Error(`Epic ID 已存在: ${epicId}`);
      existingIds.add(epicId);
      effectiveParentId = epicId;
      const epicPos = (Number(db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM tasks WHERE status = ?').get('todo')?.m) || 0) + 1;
      db.prepare(`
        INSERT INTO tasks (
          id, parent_id, title, description, task_type, status, priority, size,
          model_hint, depends_on, scope, verification_cmd, acceptance_criteria,
          plan_md, worktree_branch, position, created_at, updated_at
        ) VALUES (?, '', ?, ?, 'epic', 'todo', ?, 'large', ?, '[]', ?, ?, ?, ?, 'inherit', ?, ?, ?)
      `).run(
        epicId,
        String(epic.title).trim(),
        String(epic.description || '').trim(),
        ORCH_PRIORITIES.includes(epic.priority) ? epic.priority : 'P1',
        String(epic.modelHint || '').trim(),
        JSON.stringify(normalizeStringArray(epic.scope)),
        String(epic.verificationCmd || '').trim(),
        String(epic.acceptanceCriteria || '').trim(),
        String(epic.planMd || ''),
        epicPos,
        now,
        now
      );
      if (epic.planMd) {
        appendCommentStmt(db, { taskId: epicId, kind: 'plan', author, body: epic.planMd });
      }
      createdIds.push(epicId);
    }

    // Step 1: Expand UI tasks into Design -> Implementation chain and map tempIds
    const expandedItems = [];
    const tempIdResolution = new Map(); // tempId -> final tail ID (impl ID for split UI tasks)

    for (const rawItem of (tasks || [])) {
      const title = String(rawItem?.title || '').trim();
      if (!title) throw new Error('拆解子任务中存在空标题');
      const verificationCmd = String(rawItem.verificationCmd || '').trim();
      const acceptanceCriteria = String(rawItem.acceptanceCriteria || '').trim();
      if (!verificationCmd && !acceptanceCriteria) {
        throw new Error(`前置验证门禁未满足：任务「${title}」必须提供 verificationCmd 或 acceptanceCriteria`);
      }

      const rawType = String(rawItem.taskType || 'feature').trim();
      const needsUiSplit = Boolean(rawItem.isUi || rawType === 'ui');
      const baseTempId = String(rawItem.tempId || rawItem.id || '').trim();

      if (needsUiSplit) {
        const designId = allocTaskId(db, false, existingIds);
        const implId = allocTaskId(db, false, existingIds);
        const origDeps = normalizeStringArray(rawItem.dependsOn);
        expandedItems.push({
          ...rawItem,
          _allocatedId: designId,
          _rawDeps: origDeps,
          title: title.startsWith('[设计]') ? title : `[设计] ${title}`,
          taskType: 'ui_design',
          size: 'small',
          verificationCmd: rawItem.designVerificationCmd || `完成交互与样式设计规格确认: ${verificationCmd || acceptanceCriteria}`,
          acceptanceCriteria: rawItem.designAcceptance || '明确组件结构、状态流转与视觉 Token 约束'
        });
        expandedItems.push({
          ...rawItem,
          _allocatedId: implId,
          _rawDeps: [designId],
          title: title.startsWith('[实现]') ? title : `[实现] ${title}`,
          taskType: 'ui_impl',
          verificationCmd,
          acceptanceCriteria
        });
        if (baseTempId) {
          tempIdResolution.set(baseTempId, implId);
          tempIdResolution.set(`${baseTempId}:design`, designId);
          tempIdResolution.set(`${baseTempId}:impl`, implId);
        }
      } else {
        const taskType = ORCH_TYPES.includes(rawType) ? rawType : 'feature';
        const explicitId = sanitizeId(rawItem.id);
        const finalId = (explicitId && !existingIds.has(explicitId))
          ? (existingIds.add(explicitId), explicitId)
          : allocTaskId(db, taskType === 'epic', existingIds);
        expandedItems.push({
          ...rawItem,
          _allocatedId: finalId,
          _rawDeps: normalizeStringArray(rawItem.dependsOn),
          title,
          taskType,
          verificationCmd,
          acceptanceCriteria
        });
        if (baseTempId) {
          tempIdResolution.set(baseTempId, finalId);
        }
      }
    }

    // Step 2: Resolve dependencies across tempIds, validate existence, and check DAG cycles
    const allKnownIds = new Set(existing.map(t => t.id));
    if (effectiveParentId) allKnownIds.add(effectiveParentId);
    for (const item of expandedItems) allKnownIds.add(item._allocatedId);

    const overrideDeps = new Map();
    const resolvedItems = expandedItems.map(item => {
      const deps = item._rawDeps.map(d => tempIdResolution.get(d) || d);
      const missing = deps.filter(d => !allKnownIds.has(d));
      if (missing.length > 0) {
        throw new Error(`拆解任务「${item.title}」引用了不存在的前置依赖: ${missing.join(', ')}`);
      }
      overrideDeps.set(item._allocatedId, deps);
      return { ...item, _resolvedDeps: deps };
    });

    const adj = buildAdjMap(existing, overrideDeps);
    const cycle = detectDependencyCycle(adj);
    if (cycle.hasCycle) {
      throw new Error(`拆解任务存在依赖循环: ${cycle.cyclePath.join(' -> ')}`);
    }

    // Step 3: Insert all expanded tasks
    let pos = (Number(db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM tasks WHERE status = ?').get('todo')?.m) || 0) + 1;
    const insertStmt = db.prepare(`
      INSERT INTO tasks (
        id, parent_id, title, description, task_type, status, priority, size,
        model_hint, depends_on, scope, verification_cmd, acceptance_criteria,
        plan_md, worktree_branch, position, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const item of resolvedItems) {
      const pid = sanitizeId(item.parentId) || effectiveParentId || '';
      const prio = ORCH_PRIORITIES.includes(item.priority) ? item.priority : 'P2';
      const size = ORCH_SIZES.includes(item.size) ? item.size : 'medium';
      const branchMode = String(item.worktreeBranch || 'branch').trim();
      insertStmt.run(
        item._allocatedId,
        pid,
        item.title,
        String(item.description || '').trim(),
        item.taskType,
        prio,
        size,
        String(item.modelHint || '').trim(),
        JSON.stringify(item._resolvedDeps),
        JSON.stringify(normalizeStringArray(item.scope)),
        item.verificationCmd,
        item.acceptanceCriteria,
        String(item.planMd || ''),
        branchMode,
        pos++,
        now,
        now
      );
      if (item.planMd) {
        appendCommentStmt(db, {
          taskId: item._allocatedId,
          kind: 'plan',
          author,
          body: item.planMd
        });
      }
      createdIds.push(item._allocatedId);
    }

    // Collect non-fatal scope warnings to guide the coordinator
    const warnings = [];
    const atomicCreated = resolvedItems.filter(it => it.taskType !== 'epic');
    for (const it of atomicCreated) {
      const sc = normalizeStringArray(it.scope);
      if (sc.length === 0) {
        warnings.push(`任务 ${it._allocatedId}「${it.title}」未声明 scope，调度时将按独占串行处理以防文件冲突`);
      }
    }
    for (let i = 0; i < atomicCreated.length; i++) {
      const a = atomicCreated[i];
      const scA = normalizeStringArray(a.scope);
      if (scA.length === 0) continue;
      for (let j = i + 1; j < atomicCreated.length; j++) {
        const b = atomicCreated[j];
        const scB = normalizeStringArray(b.scope);
        if (scB.length === 0) continue;
        const linked = a._resolvedDeps.includes(b._allocatedId) || b._resolvedDeps.includes(a._allocatedId);
        if (!linked && scopesOverlap(scA, scB)) {
          warnings.push(`任务 ${a._allocatedId} 与 ${b._allocatedId} 的 scope 存在重叠且无依赖顺序，调度器将自动串行防冲突`);
        }
      }
    }

    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `decompose:${createdIds.length}`);
    return {
      success: true,
      workspaceRoot: root,
      epicId: effectiveParentId || null,
      createdIds,
      warnings,
      board: getBoardState(root)
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Update fields or transition status on an existing task.
 */
export function updateTask(workspaceRoot, taskId, patch = {}, { author = 'agent', approvedByUser = false, extraComment = null } = {}) {
  const cleanId = sanitizeId(taskId);
  if (!cleanId) throw new Error('非法的任务 ID');

  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const existing = loadAllTasksRaw(db);
    const current = existing.find(t => t.id === cleanId);
    if (!current) throw new Error(`未找到任务: ${cleanId}`);

    const mode = getMetaValue(db, 'mode', 'supervised') === 'autonomous' ? 'autonomous' : 'supervised';
    const nextTitle = patch.title !== undefined ? String(patch.title).trim() : current.title;
    if (!nextTitle) throw new Error('任务标题不能为空');

    const nextType = patch.taskType && ORCH_TYPES.includes(patch.taskType) ? patch.taskType : current.taskType;
    const nextPriority = patch.priority && ORCH_PRIORITIES.includes(patch.priority) ? patch.priority : current.priority;
    const nextSize = patch.size && ORCH_SIZES.includes(patch.size) ? patch.size : current.size;
    const nextDeps = patch.dependsOn !== undefined ? normalizeStringArray(patch.dependsOn) : current.dependsOn;
    const nextScope = patch.scope !== undefined ? normalizeStringArray(patch.scope) : current.scope;
    const nextVerCmd = patch.verificationCmd !== undefined ? String(patch.verificationCmd).trim() : current.verificationCmd;
    const nextAcc = patch.acceptanceCriteria !== undefined ? String(patch.acceptanceCriteria).trim() : current.acceptanceCriteria;
    const nextDesc = patch.description !== undefined ? String(patch.description).trim() : current.description;
    const nextModel = patch.modelHint !== undefined ? String(patch.modelHint).trim() : current.modelHint;
    const nextParent = patch.parentId !== undefined ? String(patch.parentId).trim() : current.parentId;
    const nextPlan = patch.planMd !== undefined ? String(patch.planMd) : current.planMd;
    const nextWalk = patch.walkthroughMd !== undefined ? String(patch.walkthroughMd) : current.walkthroughMd;
    const nextFollowups = patch.followups !== undefined
      ? (Array.isArray(patch.followups) ? patch.followups.slice(0, 3) : current.followups)
      : current.followups;
    const nextSubId = patch.subagentId !== undefined ? String(patch.subagentId).trim() : current.subagentId;
    const nextSubRole = patch.subagentRole !== undefined ? String(patch.subagentRole).trim() : current.subagentRole;
    const nextBranch = patch.worktreeBranch !== undefined ? String(patch.worktreeBranch).trim() : current.worktreeBranch;

    if (patch.dependsOn !== undefined) {
      const existingIdSet = new Set(existing.map(t => t.id));
      const missingDeps = nextDeps.filter(d => d !== cleanId && !existingIdSet.has(d));
      if (missingDeps.length > 0) {
        throw new Error(`前置依赖不存在: ${missingDeps.join(', ')}`);
      }
      const adj = buildAdjMap(existing, new Map([[cleanId, nextDeps]]));
      const cycle = detectDependencyCycle(adj);
      if (cycle.hasCycle) {
        throw new Error(`检测到依赖循环: ${cycle.cyclePath.join(' -> ')}`);
      }
    }

    let requestedStatus = patch.status && ORCH_STATUSES.includes(patch.status) ? patch.status : current.status;
    const isStatusTransition = requestedStatus !== current.status;

    // Supervised review lock protection: agents cannot alter locked scope or bypass review without user approval
    if (mode === 'supervised' && current.status === 'review' && current.lockedScope && !approvedByUser) {
      if (patch.scope !== undefined) {
        const curScopeSig = [...current.scope].map(normalizeScopePath).sort().join('|');
        const nextScopeSig = [...nextScope].map(normalizeScopePath).sort().join('|');
        if (curScopeSig !== nextScopeSig) {
          throw new Error('监督模式锁定保护：待查收 (Review) 期间禁止修改任务 scope');
        }
      }
      if (patch.status !== undefined && requestedStatus !== 'review') {
        throw new Error('监督模式锁定保护：任务处于待查收锁定状态，需人工批准或退回后才能变更状态');
      }
    }

    // Pre-execution & completion verification gate for non-epic atomic tasks
    if (
      isStatusTransition &&
      nextType !== 'epic' &&
      (requestedStatus === 'in_progress' || requestedStatus === 'review' || requestedStatus === 'done') &&
      !nextVerCmd &&
      !nextAcc
    ) {
      throw new Error('前置验证门禁未通过：启动、待查收或完成前必须填写验证命令或验收标准');
    }

    // Dependency gate when moving into in_progress
    if (requestedStatus === 'in_progress' && current.status !== 'in_progress' && nextType !== 'epic' && !patch.force) {
      const doneSet = new Set(existing.filter(t => t.status === 'done' || t.status === 'archived').map(t => t.id));
      const unfinished = nextDeps.filter(d => existing.some(t => t.id === d) && !doneSet.has(d));
      if (unfinished.length > 0) {
        throw new Error(`前置依赖未完成 (${unfinished.join(', ')})，暂不可开始执行`);
      }
    }

    // Supervised mode gate: re-opening/moving back resets prior approval; agent marking done holds at review
    let nextApproved = (requestedStatus === 'todo' || requestedStatus === 'in_progress' || requestedStatus === 'review')
      ? 0
      : (approvedByUser ? 1 : (current.approvedByUser ? 1 : 0));

    let heldForReview = false;
    if (requestedStatus === 'done' && mode === 'supervised' && !approvedByUser && !current.approvedByUser) {
      requestedStatus = 'review';
      heldForReview = true;
      nextApproved = 0;
    } else if (requestedStatus === 'done' && approvedByUser) {
      nextApproved = 1;
    }

    const nextLocked = requestedStatus === 'review' ? (mode === 'supervised' ? 1 : 0) : 0;

    const now = Date.now();
    const nextStartedAt = requestedStatus === 'in_progress'
      ? (current.startedAt || now)
      : (current.startedAt || ((requestedStatus === 'review' || requestedStatus === 'done') ? now : 0));
    const nextReviewAt = requestedStatus === 'review'
      ? (current.status === 'review' && current.reviewAt ? current.reviewAt : now)
      : ((requestedStatus === 'todo' || requestedStatus === 'in_progress') ? 0 : current.reviewAt);
    const nextCompletedAt = requestedStatus === 'done'
      ? (current.completedAt || now)
      : (requestedStatus === 'archived' ? current.completedAt : 0);
    const nextPos = patch.position !== undefined ? Number(patch.position) || 0 : current.position;

    // Optional automated scope boundary check when changedFiles is provided
    const scopeCheck = (Array.isArray(patch.changedFiles) && patch.changedFiles.length > 0 && nextScope.length > 0)
      ? verifyTaskScope(nextScope, patch.changedFiles)
      : { ok: true, outOfScopeFiles: [], checkedCount: 0 };

    db.prepare(`
      UPDATE tasks SET
        parent_id = ?, title = ?, description = ?, task_type = ?, status = ?,
        priority = ?, size = ?, model_hint = ?, depends_on = ?, scope = ?,
        verification_cmd = ?, acceptance_criteria = ?, plan_md = ?, walkthrough_md = ?,
        followups_json = ?, subagent_id = ?, subagent_role = ?, worktree_branch = ?,
        locked_scope = ?, approved_by_user = ?, position = ?, updated_at = ?,
        started_at = ?, review_at = ?, completed_at = ?
      WHERE id = ?
    `).run(
      nextParent, nextTitle, nextDesc, nextType, requestedStatus,
      nextPriority, nextSize, nextModel, JSON.stringify(nextDeps), JSON.stringify(nextScope),
      nextVerCmd, nextAcc, nextPlan, nextWalk,
      JSON.stringify(nextFollowups), nextSubId, nextSubRole, nextBranch,
      nextLocked, nextApproved, nextPos, now,
      nextStartedAt, nextReviewAt, nextCompletedAt,
      cleanId
    );

    if (!scopeCheck.ok) {
      appendCommentStmt(db, {
        taskId: cleanId,
        kind: 'permission',
        author: 'system',
        body: `检测到 ${scopeCheck.outOfScopeFiles.length} 个越出声明 scope 的改动文件：${scopeCheck.outOfScopeFiles.join(', ')}`,
        meta: { outOfScopeFiles: scopeCheck.outOfScopeFiles }
      });
    }

    if (patch.planMd !== undefined && patch.planMd !== current.planMd && patch.planMd.trim()) {
      appendCommentStmt(db, { taskId: cleanId, kind: 'plan', author, body: patch.planMd });
    }
    if (patch.walkthroughMd !== undefined && patch.walkthroughMd !== current.walkthroughMd && patch.walkthroughMd.trim()) {
      appendCommentStmt(db, {
        taskId: cleanId,
        kind: 'walkthrough',
        author,
        body: patch.walkthroughMd,
        meta: { followups: nextFollowups }
      });
    }
    if (heldForReview) {
      appendCommentStmt(db, {
        taskId: cleanId,
        kind: 'permission',
        author: 'system',
        body: '当前处于「监督模式」，任务已流转至「待查收 (Review)」并锁定对应 scope 文件路径，等待人工批准通过。'
      });
    }
    if (extraComment && String(extraComment.body || '').trim()) {
      appendCommentStmt(db, {
        taskId: cleanId,
        kind: extraComment.kind || 'system',
        author: extraComment.author || author,
        body: String(extraComment.body).trim(),
        meta: extraComment.meta || {}
      });
    }

    // Automatic parent Epic lifecycle rollup
    let autoClosedEpicId = null;
    let reopenedEpicId = null;
    if (nextType !== 'epic' && nextParent) {
      const parentEpic = db.prepare("SELECT id, status, completed_at FROM tasks WHERE id = ? AND task_type = 'epic'").get(nextParent);
      if (parentEpic) {
        if (requestedStatus === 'in_progress' && parentEpic.status === 'todo') {
          db.prepare("UPDATE tasks SET status = 'in_progress', started_at = CASE WHEN started_at > 0 THEN started_at ELSE ? END, updated_at = ? WHERE id = ?").run(now, now, parentEpic.id);
        } else if (requestedStatus === 'done' && parentEpic.status !== 'done' && parentEpic.status !== 'archived') {
          const siblings = db.prepare('SELECT id, status FROM tasks WHERE parent_id = ?').all(parentEpic.id);
          if (siblings.length > 0 && siblings.every(s => s.status === 'done' || s.status === 'archived')) {
            db.prepare(`
              UPDATE tasks
              SET status = 'done', locked_scope = 0, approved_by_user = 1,
                  completed_at = CASE WHEN completed_at > 0 THEN completed_at ELSE ? END,
                  updated_at = ?
              WHERE id = ?
            `).run(now, now, parentEpic.id);
            appendCommentStmt(db, {
              taskId: parentEpic.id,
              kind: 'system',
              author: 'system',
              body: `所有 ${siblings.length} 个子任务已完成，父 Epic 已自动收敛完成。`
            });
            autoClosedEpicId = parentEpic.id;
          }
        } else if (
          (requestedStatus === 'todo' || requestedStatus === 'in_progress' || requestedStatus === 'review') &&
          parentEpic.status === 'done'
        ) {
          db.prepare(`
            UPDATE tasks SET status = 'in_progress', completed_at = 0, approved_by_user = 0, updated_at = ?
            WHERE id = ?
          `).run(now, parentEpic.id);
          appendCommentStmt(db, {
            taskId: parentEpic.id,
            kind: 'system',
            author: 'system',
            body: `子任务 ${cleanId} 已回到 ${requestedStatus}，父 Epic 自动重新打开为执行中。`
          });
          reopenedEpicId = parentEpic.id;
        }
      }
    }

    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `update:${cleanId}:${requestedStatus}`);

    // Bidirectional sync to product.yaml when an Epic completes or reopens
    try {
      if (autoClosedEpicId) syncProductFeatureStatusForEpic(root, autoClosedEpicId, 'done');
      else if (nextType === 'epic' && requestedStatus === 'done' && current.status !== 'done') {
        syncProductFeatureStatusForEpic(root, cleanId, 'done');
      }
      if (reopenedEpicId) syncProductFeatureStatusForEpic(root, reopenedEpicId, 'in_progress');
      else if (nextType === 'epic' && requestedStatus === 'in_progress' && current.status === 'done') {
        syncProductFeatureStatusForEpic(root, cleanId, 'in_progress');
      }
    } catch {}

    return {
      success: true,
      heldForReview,
      autoClosedEpicId,
      outOfScopeFiles: scopeCheck.outOfScopeFiles,
      task: getTaskDetail(root, cleanId, db),
      version: rev
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

export function approveTask(workspaceRoot, taskId, { note = '' } = {}) {
  const res = updateTask(
    workspaceRoot,
    taskId,
    { status: 'done' },
    {
      author: 'user',
      approvedByUser: true,
      extraComment: note
        ? { kind: 'note', author: 'user', body: `批准通过：${note}` }
        : { kind: 'system', author: 'user', body: '人工批准通过，任务已完成并解除文件锁定。' }
    }
  );
  return res.task;
}

export function approveAllReviewTasks(workspaceRoot, { epicId = '', note = '' } = {}) {
  const board = getBoardState(workspaceRoot, { includeArchived: false });
  const cleanEpic = sanitizeId(epicId);
  const targets = (board.tasks || []).filter(t =>
    t.status === 'review'
    && t.taskType !== 'epic'
    && (!cleanEpic || t.parentId === cleanEpic)
  );
  const approvedIds = [];
  const autoClosedEpicIds = [];
  for (const t of targets) {
    const res = updateTask(
      board.workspaceRoot,
      t.id,
      { status: 'done' },
      {
        author: 'user',
        approvedByUser: true,
        extraComment: note
          ? { kind: 'note', author: 'user', body: `批量批准通过：${note}` }
          : { kind: 'system', author: 'user', body: '批量人工批准通过，任务已完成并解除文件锁定。' }
      }
    );
    approvedIds.push(t.id);
    if (res.autoClosedEpicId && !autoClosedEpicIds.includes(res.autoClosedEpicId)) {
      autoClosedEpicIds.push(res.autoClosedEpicId);
    }
  }
  return {
    success: true,
    count: approvedIds.length,
    approvedIds,
    autoClosedEpicIds
  };
}

export function rejectTask(workspaceRoot, taskId, { reason = '', targetStatus = 'todo' } = {}) {
  const cleanTarget = targetStatus === 'in_progress' ? 'in_progress' : 'todo';
  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT id, parent_id FROM tasks WHERE id = ?').get(sanitizeId(taskId));
    if (!row) throw new Error(`未找到任务: ${taskId}`);
    const now = Date.now();
    db.prepare(`
      UPDATE tasks SET status = ?, locked_scope = 0, approved_by_user = 0, updated_at = ?
      WHERE id = ?
    `).run(cleanTarget, now, row.id);
    appendCommentStmt(db, {
      taskId: row.id,
      kind: 'note',
      author: 'user',
      body: reason ? `已退回 (${cleanTarget})：${reason}` : `已退回至 ${cleanTarget}，解除文件锁。`,
      meta: { rejected: true, targetStatus: cleanTarget, reason: String(reason || '').trim() }
    });
    let reopenedEpicId = null;
    if (row.parent_id) {
      const parentEpic = db.prepare("SELECT id, status FROM tasks WHERE id = ? AND task_type = 'epic'").get(row.parent_id);
      if (parentEpic && parentEpic.status === 'done') {
        db.prepare("UPDATE tasks SET status = 'in_progress', completed_at = 0, approved_by_user = 0, updated_at = ? WHERE id = ?")
          .run(now, parentEpic.id);
        appendCommentStmt(db, {
          taskId: parentEpic.id,
          kind: 'system',
          author: 'system',
          body: `子任务 ${row.id} 已被退回，父 Epic 自动重新打开为执行中。`
        });
        reopenedEpicId = parentEpic.id;
      }
    }
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `reject:${row.id}`);
    if (reopenedEpicId) {
      try { syncProductFeatureStatusForEpic(root, reopenedEpicId, 'in_progress'); } catch {}
    }
    return getTaskDetail(root, row.id, db);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

export function requeueTask(workspaceRoot, taskId) {
  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT id, subagent_id, parent_id FROM tasks WHERE id = ?').get(sanitizeId(taskId));
    if (!row) throw new Error(`未找到任务: ${taskId}`);
    const now = Date.now();
    db.prepare(`
      UPDATE tasks SET status = 'todo', subagent_id = '', locked_scope = 0, approved_by_user = 0, updated_at = ?
      WHERE id = ?
    `).run(now, row.id);
    appendCommentStmt(db, {
      taskId: row.id,
      kind: 'system',
      author: 'user',
      body: `已重置并重新放回待执行队列（原绑定会话: ${row.subagent_id || '无'}）。`
    });
    let reopenedEpicId = null;
    if (row.parent_id) {
      const parentEpic = db.prepare("SELECT id, status FROM tasks WHERE id = ? AND task_type = 'epic'").get(row.parent_id);
      if (parentEpic && parentEpic.status === 'done') {
        db.prepare("UPDATE tasks SET status = 'in_progress', completed_at = 0, approved_by_user = 0, updated_at = ? WHERE id = ?")
          .run(now, parentEpic.id);
        appendCommentStmt(db, {
          taskId: parentEpic.id,
          kind: 'system',
          author: 'system',
          body: `子任务 ${row.id} 已重置待执行，父 Epic 自动重新打开为执行中。`
        });
        reopenedEpicId = parentEpic.id;
      }
    }
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `requeue:${row.id}`);
    if (reopenedEpicId) {
      try { syncProductFeatureStatusForEpic(root, reopenedEpicId, 'in_progress'); } catch {}
    }
    return getTaskDetail(root, row.id, db);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

export function deleteTask(workspaceRoot, taskId) {
  const cleanId = sanitizeId(taskId);
  if (!cleanId) throw new Error('非法的任务 ID');
  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const atts = db.prepare('SELECT rel_path FROM attachments WHERE task_id = ?').all(cleanId);
    const info = db.prepare('DELETE FROM tasks WHERE id = ?').run(cleanId);
    if (info.changes === 0) throw new Error(`未找到任务: ${cleanId}`);
    // Clean orphaned dependency references
    const all = db.prepare('SELECT id, depends_on, parent_id FROM tasks').all();
    const updDeps = db.prepare('UPDATE tasks SET depends_on = ? WHERE id = ?');
    const clrParent = db.prepare("UPDATE tasks SET parent_id = '' WHERE id = ?");
    for (const r of all) {
      const deps = safeJsonParse(r.depends_on, []);
      if (Array.isArray(deps) && deps.includes(cleanId)) {
        updDeps.run(JSON.stringify(deps.filter(d => d !== cleanId)), r.id);
      }
      if (r.parent_id === cleanId) {
        clrParent.run(r.id);
      }
    }
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    for (const a of atts) {
      const full = path.join(getOrchDir(root), a.rel_path);
      try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch {}
    }
    try { unlinkEpicFromProductTree(root, cleanId); } catch {}
    touchSignal(root, rev, `delete:${cleanId}`);
    return { success: true, deletedId: cleanId, version: rev };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

export function assignSubagent(workspaceRoot, { taskId, subagentId, role = '', worktreeBranch = 'branch', modelHint = '', model = '', startRunning = true } = {}) {
  const cleanId = sanitizeId(taskId);
  const cleanSub = sanitizeId(subagentId);
  if (!cleanId || !cleanSub) throw new Error('必须提供有效的 taskId 与 subagentId');
  const resolvedModel = String(modelHint || model || '').trim();
  const patch = {
    subagentId: cleanSub,
    subagentRole: String(role || '').trim(),
    worktreeBranch: String(worktreeBranch || 'branch').trim()
  };
  if (resolvedModel) patch.modelHint = resolvedModel;
  if (startRunning) patch.status = 'in_progress';
  const modelText = resolvedModel ? `，模型: ${resolvedModel}` : '';
  return updateTask(workspaceRoot, cleanId, patch, {
    author: 'coordinator',
    extraComment: {
      kind: 'system',
      author: 'coordinator',
      body: `已派发子代理 ${role || cleanSub}（会话 ${cleanSub.slice(0, 8)}${modelText}，隔离模式: ${patch.worktreeBranch}）`
    }
  });
}

export function addComment(workspaceRoot, { taskId, kind = 'note', author = 'agent', body = '', meta = {} } = {}) {
  const cleanId = sanitizeId(taskId);
  const cleanBody = String(body || '').trim();
  if (!cleanId || !cleanBody) throw new Error('评论任务 ID 与内容不能为空');

  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const exists = db.prepare('SELECT id FROM tasks WHERE id = ?').get(cleanId);
    if (!exists) throw new Error(`未找到任务: ${cleanId}`);
    const nextMeta = (meta && typeof meta === 'object') ? { ...meta } : {};
    if (kind === 'review') {
      if (nextMeta.verdict && !REVIEW_VERDICTS.includes(nextMeta.verdict)) {
        delete nextMeta.verdict;
      }
      const existingCnt = Number(
        db.prepare("SELECT COUNT(*) AS cnt FROM comments WHERE task_id = ? AND kind = 'review'").get(cleanId)?.cnt
      ) || 0;
      const parsedRound = Number(nextMeta.round);
      nextMeta.round = Number.isInteger(parsedRound) && parsedRound > 0 ? parsedRound : (existingCnt + 1);
    }
    appendCommentStmt(db, { taskId: cleanId, kind, author, body: cleanBody, meta: nextMeta });
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now(), cleanId);
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `comment:${cleanId}:${kind}`);
    return getTaskDetail(root, cleanId, db);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

export function addAttachment(workspaceRoot, { taskId, filename = 'paste.png', mimeType = 'image/png', base64Data = '' } = {}) {
  const cleanId = sanitizeId(taskId);
  if (!cleanId) throw new Error('非法的任务 ID');

  let b64 = String(base64Data || '').trim();
  let resolvedMime = String(mimeType || 'image/png').toLowerCase();
  const dataUriMatch = b64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (dataUriMatch) {
    resolvedMime = dataUriMatch[1].toLowerCase();
    b64 = dataUriMatch[2];
  }
  const extMap = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif'
  };
  const ext = extMap[resolvedMime];
  if (!ext) throw new Error(`不支持的图片格式: ${resolvedMime}`);
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) {
    throw new Error('图片体积必须在 1B ~ 5MB 之间');
  }

  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  let writtenFilePath = '';
  try {
    db.exec('BEGIN IMMEDIATE');
    const exists = db.prepare('SELECT id FROM tasks WHERE id = ?').get(cleanId);
    if (!exists) throw new Error(`未找到任务: ${cleanId}`);

    const attId = `att-${crypto.randomUUID().slice(0, 12)}`;
    const attDir = getAttachmentsDir(root);
    if (!fs.existsSync(attDir)) fs.mkdirSync(attDir, { recursive: true });
    const safeName = `${attId}.${ext}`;
    const relPath = path.join('attachments', safeName);
    writtenFilePath = path.join(attDir, safeName);
    fs.writeFileSync(writtenFilePath, buf);

    db.prepare(`
      INSERT INTO attachments (id, task_id, filename, mime_type, rel_path, byte_size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(attId, cleanId, String(filename || safeName).slice(0, 80), resolvedMime, relPath, buf.length, Date.now());
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `attachment:${cleanId}`);
    return getTaskDetail(root, cleanId, db);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    if (writtenFilePath) {
      try { if (fs.existsSync(writtenFilePath)) fs.unlinkSync(writtenFilePath); } catch {}
    }
    throw err;
  } finally {
    db.close();
  }
}

export function deleteAttachment(workspaceRoot, { taskId, attachmentId } = {}) {
  const cleanTaskId = sanitizeId(taskId);
  const cleanAttId = sanitizeId(attachmentId);
  if (!cleanTaskId || !cleanAttId) throw new Error('非法的任务 ID 或附件 ID');

  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT id, rel_path FROM attachments WHERE id = ? AND task_id = ?').get(cleanAttId, cleanTaskId);
    if (!row) throw new Error(`未找到附件: ${cleanAttId}`);
    db.prepare('DELETE FROM attachments WHERE id = ?').run(cleanAttId);
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now(), cleanTaskId);
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    const full = path.join(getOrchDir(root), row.rel_path);
    try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch {}
    touchSignal(root, rev, `attachment_delete:${cleanTaskId}`);
    return getTaskDetail(root, cleanTaskId, db);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

function readTaskDetailFromDb(db, cleanId, root = '') {
  const allTasks = loadAllTasksRaw(db);
  const { tasks: enriched } = computeDagInsights(allTasks);
  const task = enriched.find(t => t.id === cleanId);
  if (!task) throw new Error(`未找到任务: ${cleanId}`);

  const comments = db.prepare('SELECT * FROM comments WHERE task_id = ? ORDER BY created_at ASC, id ASC').all(cleanId).map(c => ({
    id: c.id,
    taskId: c.task_id,
    kind: c.kind,
    author: c.author,
    body: c.body,
    meta: safeJsonParse(c.meta_json, {}),
    createdAt: Number(c.created_at) || 0
  }));

  const orchDir = root ? getOrchDir(root) : '';
  const attachments = db.prepare('SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at ASC, id ASC').all(cleanId).map(a => {
    const byteSize = Number(a.byte_size) || 0;
    const mimeType = a.mime_type || 'image/png';
    let dataUrl = '';
    let missing = false;
    if (orchDir && a.rel_path) {
      const fullPath = path.resolve(orchDir, a.rel_path);
      if (fullPath.startsWith(path.resolve(orchDir))) {
        if (fs.existsSync(fullPath)) {
          if (byteSize <= MAX_INLINE_ATTACHMENT_BYTES) {
            try {
              const buf = fs.readFileSync(fullPath);
              if (buf.length <= MAX_INLINE_ATTACHMENT_BYTES) {
                dataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
              }
            } catch {}
          }
        } else {
          missing = true;
        }
      }
    }
    return {
      id: a.id,
      taskId: a.task_id,
      filename: a.filename,
      mimeType,
      relPath: a.rel_path,
      byteSize,
      createdAt: Number(a.created_at) || 0,
      dataUrl,
      missing
    };
  });

  const dependents = enriched.filter(t => t.dependsOn.includes(cleanId)).map(t => ({
    id: t.id, title: t.title, status: t.status
  }));
  const dependencies = task.dependsOn
    .map(d => enriched.find(t => t.id === d))
    .filter(Boolean)
    .map(t => ({ id: t.id, title: t.title, status: t.status }));
  const children = enriched.filter(t => t.parentId === cleanId).map(t => ({
    id: t.id, title: t.title, status: t.status, taskType: t.taskType, priority: t.priority
  }));

  return {
    ...task,
    comments,
    attachments,
    dependencies,
    dependents,
    children
  };
}

export function getTaskDetail(workspaceRoot, taskId, existingDb = null) {
  const cleanId = sanitizeId(taskId);
  if (!cleanId) throw new Error('非法的任务 ID');
  const root = resolveWorkspaceRoot(workspaceRoot);
  if (existingDb) {
    return readTaskDetailFromDb(existingDb, cleanId, root);
  }
  return withReadOnlyDb(root, (db, resolvedRoot) => {
    if (!db) throw new Error('当前工作区尚未初始化编排任务库');
    return readTaskDetailFromDb(db, cleanId, resolvedRoot);
  });
}

export function setBoardMode(workspaceRoot, { mode, maxConcurrency } = {}) {
  const { db, workspaceRoot: root } = openDb(workspaceRoot);
  try {
    db.exec('BEGIN IMMEDIATE');
    if (mode === 'supervised' || mode === 'autonomous') {
      setMetaValue(db, 'mode', mode);
    }
    if (maxConcurrency !== undefined) {
      const n = Math.max(1, Math.min(8, parseInt(maxConcurrency, 10) || 4));
      setMetaValue(db, 'max_concurrency', String(n));
    }
    const rev = bumpRevision(db);
    db.exec('COMMIT');
    touchSignal(root, rev, `mode:${mode || 'unchanged'}`);
    return {
      success: true,
      mode: getMetaValue(db, 'mode', 'supervised'),
      maxConcurrency: parseInt(getMetaValue(db, 'max_concurrency', '4'), 10) || 4,
      version: rev
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Compute parallelizable batch for coordinator Agent (no quota throttling;
 * strictly enforces dependency gate, verification gate, file-scope locks,
 * and serialization for `large` / `migration` tasks).
 */
export function pollOrchestrator(workspaceRoot) {
  const board = getBoardState(workspaceRoot, { includeArchived: true });
  const tasks = board.tasks || [];
  const allById = new Map([...tasks, ...(board.archivedTasks || [])].map(t => [t.id, t]));
  const mode = board.mode || 'supervised';
  const maxConcurrency = board.maxConcurrency || 4;
  let maxReviewRounds = 3;

  // Exclude Epics from concurrency slots and exclusive locks (Epics are containers with size='large')
  const running = tasks.filter(t => t.status === 'in_progress' && t.taskType !== 'epic');
  const reviewPending = tasks.filter(t => t.status === 'review' && t.taskType !== 'epic');
  const hasExclusiveRunning = running.some(t => t.size === 'large' || t.taskType === 'migration');

  // Active file-scope locks: running atomic tasks + supervised review atomic tasks
  const lockedScopes = [];
  const unscopedLockIds = [];
  for (const t of running) {
    if (t.scope.length > 0) lockedScopes.push({ id: t.id, scope: t.scope });
    else unscopedLockIds.push(t.id);
  }
  if (mode === 'supervised') {
    for (const t of reviewPending) {
      if (t.scope.length > 0) lockedScopes.push({ id: t.id, scope: t.scope });
      else unscopedLockIds.push(t.id);
    }
  }
  const hasUnscopedLock = unscopedLockIds.length > 0;

  // Fetch latest rejection feedback, review comment, and max_review_rounds in one read-only pass
  const latestRejectByTask = new Map();
  const latestReviewByTask = new Map();
  if (board.exists) {
    withReadOnlyDb(board.workspaceRoot, (db) => {
      if (!db) return;
      maxReviewRounds = Math.max(1, parseInt(getMetaValue(db, 'max_review_rounds', '3'), 10) || 3);
      const rows = db.prepare(`
        SELECT task_id, kind, author, body, meta_json, created_at
        FROM comments
        WHERE kind IN ('note', 'review')
        ORDER BY created_at DESC, id DESC
      `).all();
      for (const r of rows) {
        if (r.kind === 'review' && !latestReviewByTask.has(r.task_id)) {
          const meta = safeJsonParse(r.meta_json, {});
          latestReviewByTask.set(r.task_id, {
            round: meta?.round || 1,
            verdict: meta?.verdict || '',
            author: r.author,
            body: r.body,
            createdAt: Number(r.created_at) || 0
          });
        }
        if (r.kind === 'note' && !latestRejectByTask.has(r.task_id)) {
          const meta = safeJsonParse(r.meta_json, {});
          const isReject = Boolean(meta?.rejected) || (r.author === 'user' && String(r.body || '').startsWith('已退回'));
          if (isReject) {
            latestRejectByTask.set(r.task_id, {
              author: r.author,
              body: r.body,
              reason: meta?.reason || '',
              createdAt: Number(r.created_at) || 0
            });
          }
        }
      }
    });
  }

  const buildUpstreamContext = (deps) => (deps || [])
    .map(d => allById.get(d))
    .filter(dep => dep && (dep.status === 'done' || dep.status === 'archived'))
    .map(dep => {
      const rawWalk = String(dep.walkthroughMd || '').trim();
      return {
        id: dep.id,
        title: dep.title,
        scope: dep.scope,
        walkthroughSummary: rawWalk.length > 600 ? `${rawWalk.slice(0, 600)}...` : rawWalk
      };
    });

  const prioRank = { P0: 0, P1: 1, P2: 2, P3: 3 };
  const candidates = tasks
    .filter(t => t.status === 'todo' && t.taskType !== 'epic')
    .sort((a, b) => (prioRank[a.priority] ?? 2) - (prioRank[b.priority] ?? 2) || a.createdAt - b.createdAt);

  const parallelBatch = [];
  const skipped = [];
  const slotsAvailable = (hasExclusiveRunning || hasUnscopedLock) ? 0 : Math.max(0, maxConcurrency - running.length);
  const batchScopes = [];

  for (const cand of candidates) {
    if (hasUnscopedLock) {
      skipped.push({ id: cand.id, title: cand.title, reason: 'unscoped_task_locks_workspace', lockedBy: unscopedLockIds });
      continue;
    }
    if (parallelBatch.length >= slotsAvailable) break;

    if (cand.depStatus.isBlocked) {
      skipped.push({ id: cand.id, title: cand.title, reason: 'blocked_by_dependencies', blockedBy: cand.depStatus.blockedBy });
      continue;
    }
    if (!cand.hasVerification) {
      skipped.push({ id: cand.id, title: cand.title, reason: 'missing_verification_gate' });
      continue;
    }

    const isUnscoped = cand.scope.length === 0;
    const isExclusive = cand.size === 'large' || cand.taskType === 'migration';
    if (isUnscoped && (running.length > 0 || parallelBatch.length > 0 || (mode === 'supervised' && reviewPending.length > 0))) {
      skipped.push({ id: cand.id, title: cand.title, reason: 'empty_scope_requires_exclusive' });
      continue;
    }
    if (isExclusive && (running.length > 0 || parallelBatch.length > 0)) {
      skipped.push({ id: cand.id, title: cand.title, reason: 'exclusive_task_waits_for_idle' });
      continue;
    }

    if (!isUnscoped) {
      const conflicts = findOverlapPeers(cand.scope, [...lockedScopes, ...batchScopes]);
      if (conflicts.length > 0) {
        skipped.push({ id: cand.id, title: cand.title, reason: 'scope_conflict', conflictsWith: conflicts });
        continue;
      }
    }

    const revSum = latestReviewByTask.get(cand.id) || null;
    const reviewRounds = revSum?.round || 0;
    const needsEscalation = Boolean(revSum && revSum.verdict === 'changes_requested' && reviewRounds >= maxReviewRounds);

    parallelBatch.push({
      id: cand.id,
      parentId: cand.parentId,
      title: cand.title,
      description: cand.description,
      taskType: cand.taskType,
      priority: cand.priority,
      size: cand.size,
      modelHint: cand.modelHint,
      scope: cand.scope,
      verificationCmd: cand.verificationCmd,
      acceptanceCriteria: cand.acceptanceCriteria,
      worktreeBranch: cand.worktreeBranch || 'branch',
      subagentId: cand.subagentId || '',
      subagentRole: cand.subagentRole || '',
      walkthroughMd: cand.walkthroughMd || '',
      lastRejectComment: latestRejectByTask.get(cand.id) || null,
      reviewSummary: revSum,
      reviewRounds,
      needsEscalation,
      upstreamContext: buildUpstreamContext(cand.dependsOn)
    });
    if (!isUnscoped) {
      batchScopes.push({ id: cand.id, scope: cand.scope });
    }
    if (isExclusive || isUnscoped) break;
  }

  const epicsReadyToClose = tasks
    .filter(t =>
      t.taskType === 'epic'
      && t.status !== 'done'
      && t.status !== 'archived'
      && t.childSummary
      && t.childSummary.total > 0
      && t.childSummary.done === t.childSummary.total
    )
    .map(e => ({ id: e.id, title: e.title, totalChildren: e.childSummary.total }));

  let productSummary = null;
  try {
    const pt = getProductTree(board.workspaceRoot);
    productSummary = {
      hasFile: pt.exists,
      product: pt.tree.product,
      featureCount: pt.stats.total
    };
  } catch {}

  return {
    workspaceRoot: board.workspaceRoot,
    workspaceName: board.workspaceName,
    version: board.version,
    mode,
    maxConcurrency,
    maxReviewRounds,
    counts: board.counts,
    hasExclusiveRunning,
    hasUnscopedLock,
    inProgress: running.map(t => {
      const revSum = latestReviewByTask.get(t.id) || null;
      const reviewRounds = revSum?.round || 0;
      return {
        id: t.id,
        title: t.title,
        subagentId: t.subagentId,
        subagentRole: t.subagentRole,
        modelHint: t.modelHint,
        scope: t.scope,
        reviewSummary: revSum,
        reviewRounds,
        needsEscalation: Boolean(revSum && revSum.verdict === 'changes_requested' && reviewRounds >= maxReviewRounds),
        startedAt: t.startedAt,
        updatedAt: t.updatedAt
      };
    }),
    reviewPending: reviewPending.map(t => ({
      id: t.id,
      title: t.title,
      subagentId: t.subagentId,
      modelHint: t.modelHint,
      scope: t.scope,
      lockedScope: t.lockedScope,
      walkthroughMd: t.walkthroughMd,
      reviewSummary: latestReviewByTask.get(t.id) || null,
      reviewAt: t.reviewAt
    })),
    zombies: [],
    epicsReadyToClose,
    parallelBatch,
    skipped,
    productSummary
  };
}

// ============================================================================
// Lightweight Zero-Dependency Product Tree YAML Parser & Serializer
// ============================================================================
function resolveProductYamlPath(workspaceRoot) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const preferred = path.join(root, '.agents', 'product.yaml');
  const alt = path.join(root, 'product.yaml');
  if (fs.existsSync(preferred)) return preferred;
  if (fs.existsSync(alt)) return alt;
  return preferred;
}

function unquoteYaml(val) {
  const s = String(val || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(.)/g, (_, ch) => (ch === 'n' ? '\n' : ch));
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function quoteYaml(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (!s) return '""';
  if (/[:#[\]{}&*!|>'"%@`\\]/.test(s) || /^\s|\s$/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

function stripYamlCommentOutsideQuotes(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function normalizeProductTree(rawTree, fallbackProduct = 'Project') {
  let seq = 1;
  const normalizeNodes = (nodes) => (Array.isArray(nodes) ? nodes : []).map(n => ({
    id: String(n?.id || `feat-${seq++}`).trim(),
    name: String(n?.name || '未命名功能').trim(),
    status: ['planned', 'in_progress', 'done'].includes(n?.status) ? n.status : 'planned',
    epic_id: String(n?.epic_id || '').trim(),
    description: String(n?.description || '').trim(),
    children: normalizeNodes(n?.children)
  }));
  return {
    product: String(rawTree?.product || fallbackProduct).trim() || fallbackProduct,
    vision: String(rawTree?.vision || '').trim(),
    features: normalizeNodes(rawTree?.features)
  };
}

export function parseProductYaml(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const tree = { product: '', vision: '', features: [] };
  const listStack = [{ indent: -1, list: tree.features }];
  let currentItem = null;
  let blockScalar = null; // { target, key, baseIndent, folded, lines }

  const flushBlockScalar = () => {
    if (!blockScalar) return;
    const joined = blockScalar.folded
      ? blockScalar.lines.join(' ').replace(/\s+/g, ' ').trim()
      : blockScalar.lines.join('\n').trim();
    blockScalar.target[blockScalar.key] = joined;
    blockScalar = null;
  };

  for (const rawLine of lines) {
    if (blockScalar) {
      const nonSpace = rawLine.search(/\S/);
      if (nonSpace === -1) {
        blockScalar.lines.push('');
        continue;
      }
      if (nonSpace > blockScalar.baseIndent) {
        blockScalar.lines.push(rawLine.slice(blockScalar.baseIndent + 1).trim());
        continue;
      }
      flushBlockScalar();
    }

    const strippedComment = stripYamlCommentOutsideQuotes(rawLine);
    if (!strippedComment.trim() || strippedComment.trim().startsWith('#')) continue;
    const indent = strippedComment.search(/\S/);
    const trimmed = strippedComment.trim();

    if (indent === 0 && !trimmed.startsWith('-')) {
      const m = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
      if (m) {
        const [, key, rest] = m;
        if (key === 'product') tree.product = unquoteYaml(rest);
        else if (key === 'vision') {
          if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
            blockScalar = { target: tree, key: 'vision', baseIndent: indent, folded: rest.startsWith('>'), lines: [] };
          } else {
            tree.vision = unquoteYaml(rest);
          }
        } else if (key === 'features') {
          listStack.length = 1;
          currentItem = null;
        }
      }
      continue;
    }

    if (trimmed.startsWith('- ')) {
      while (listStack.length > 1 && listStack[listStack.length - 1].indent >= indent) {
        listStack.pop();
      }
      const targetList = listStack[listStack.length - 1].list;
      const item = {
        id: '',
        name: '',
        status: 'planned',
        epic_id: '',
        description: '',
        children: []
      };
      targetList.push(item);
      currentItem = item;

      const rest = trimmed.slice(2).trim();
      const kv = rest.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
      if (kv) {
        const [, k, v] = kv;
        if (k === 'id' || k === 'name' || k === 'status' || k === 'epic_id' || k === 'description') {
          item[k] = unquoteYaml(v);
        }
      } else if (rest) {
        item.name = unquoteYaml(rest);
      }
      continue;
    }

    const kv = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
    if (kv && currentItem) {
      const [, k, v] = kv;
      if (k === 'children') {
        if (!Array.isArray(currentItem.children)) currentItem.children = [];
        if (v.trim() !== '[]') {
          listStack.push({ indent, list: currentItem.children });
        }
      } else if (k === 'description' && (v === '|' || v === '>' || v === '|-' || v === '>-')) {
        blockScalar = { target: currentItem, key: 'description', baseIndent: indent, folded: v.startsWith('>'), lines: [] };
      } else if (k === 'id' || k === 'name' || k === 'status' || k === 'epic_id' || k === 'description') {
        currentItem[k] = unquoteYaml(v);
      }
    }
  }

  flushBlockScalar();
  return normalizeProductTree(tree, '');
}

export function serializeProductYaml(tree) {
  const out = [
    `product: ${quoteYaml(tree.product || 'Project')}`,
    `vision: ${quoteYaml(tree.vision || '')}`,
    'features:'
  ];

  const writeNodes = (nodes, depth) => {
    const pad = '  '.repeat(depth);
    const childPad = '  '.repeat(depth + 1);
    for (const n of (nodes || [])) {
      out.push(`${pad}- id: ${quoteYaml(n.id || '')}`);
      out.push(`${childPad}name: ${quoteYaml(n.name || '')}`);
      out.push(`${childPad}status: ${quoteYaml(n.status || 'planned')}`);
      if (n.epic_id) out.push(`${childPad}epic_id: ${quoteYaml(n.epic_id)}`);
      if (n.description) out.push(`${childPad}description: ${quoteYaml(n.description)}`);
      if (Array.isArray(n.children) && n.children.length > 0) {
        out.push(`${childPad}children:`);
        writeNodes(n.children, depth + 2);
      }
    }
  };

  writeNodes(tree.features || [], 1);
  return `${out.join('\n')}\n`;
}

function unlinkEpicFromProductTree(workspaceRoot, epicId) {
  const cleanEpicId = sanitizeId(epicId);
  if (!cleanEpicId) return false;
  const root = resolveWorkspaceRoot(workspaceRoot);
  const yamlPath = resolveProductYamlPath(root);
  if (!fs.existsSync(yamlPath)) return false;

  const tree = parseProductYaml(fs.readFileSync(yamlPath, 'utf8'));
  let changed = false;
  const clearRefs = (nodes) => {
    for (const n of (nodes || [])) {
      if (n.epic_id === cleanEpicId) {
        n.epic_id = '';
        changed = true;
      }
      if (Array.isArray(n.children) && n.children.length > 0) {
        clearRefs(n.children);
      }
    }
  };
  clearRefs(tree.features);
  if (changed) {
    fs.writeFileSync(yamlPath, serializeProductYaml(tree), 'utf8');
  }
  return changed;
}

export function getProductTree(workspaceRoot) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const yamlPath = resolveProductYamlPath(root);
  const exists = fs.existsSync(yamlPath);
  const rawYamlContent = exists ? fs.readFileSync(yamlPath, 'utf8') : '';
  const tree = exists
    ? parseProductYaml(rawYamlContent)
    : { product: path.basename(root), vision: '', features: [] };

  const board = getBoardState(root, { includeArchived: true });
  const allTasks = [...(board.tasks || []), ...(board.archivedTasks || [])];
  const taskById = new Map(allTasks.map(t => [t.id, t]));
  const stats = { total: 0, planned: 0, in_progress: 0, done: 0 };

  const annotate = (nodes) => (nodes || []).map(n => {
    stats.total++;
    stats[n.status] = (stats[n.status] || 0) + 1;
    const hasLinkedTask = Boolean(n.epic_id && taskById.has(n.epic_id));
    let linkedProgress = null;
    if (hasLinkedTask) {
      const epic = taskById.get(n.epic_id);
      linkedProgress = epic.childSummary || {
        total: 1,
        done: epic.status === 'done' ? 1 : 0,
        running: epic.status === 'in_progress' ? 1 : 0,
        review: epic.status === 'review' ? 1 : 0
      };
    }
    return {
      ...n,
      epic_id: hasLinkedTask ? n.epic_id : '',
      linkedProgress,
      children: annotate(n.children)
    };
  });

  return {
    exists,
    yamlPath,
    workspaceRoot: root,
    tree: {
      ...tree,
      features: annotate(tree.features)
    },
    rawYaml: exists ? rawYamlContent : serializeProductYaml(tree),
    stats
  };
}

function syncProductFeatureStatusForEpic(workspaceRoot, epicId, targetStatus) {
  const cleanEpicId = sanitizeId(epicId);
  if (!cleanEpicId || !['planned', 'in_progress', 'done'].includes(targetStatus)) return false;
  const root = resolveWorkspaceRoot(workspaceRoot);
  const yamlPath = resolveProductYamlPath(root);
  if (!fs.existsSync(yamlPath)) return false;

  const tree = parseProductYaml(fs.readFileSync(yamlPath, 'utf8'));
  let changed = false;
  const updateNodes = (nodes) => {
    for (const n of (nodes || [])) {
      if (n.epic_id === cleanEpicId && n.status !== targetStatus) {
        n.status = targetStatus;
        changed = true;
      }
      if (Array.isArray(n.children) && n.children.length > 0) {
        updateNodes(n.children);
      }
    }
  };
  updateNodes(tree.features);
  if (changed) {
    fs.writeFileSync(yamlPath, serializeProductYaml(tree), 'utf8');
  }
  return changed;
}

export function saveProductTree(workspaceRoot, payload = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const yamlPath = resolveProductYamlPath(root);
  const dir = path.dirname(yamlPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const tree = typeof payload.rawYaml === 'string'
    ? parseProductYaml(payload.rawYaml)
    : normalizeProductTree(payload.tree || payload, path.basename(root));

  fs.writeFileSync(yamlPath, serializeProductYaml(tree), 'utf8');
  let currentRev = 0;
  try {
    currentRev = withReadOnlyDb(root, (db) => (db ? (parseInt(getMetaValue(db, 'rev', '0'), 10) || 0) : 0));
  } catch {}
  touchSignal(root, currentRev, 'product_tree_saved', { preserveRev: true });
  return getProductTree(root);
}

export function spawnEpicFromFeature(workspaceRoot, featureId) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const current = getProductTree(root);

  let matched = null;
  const findNode = (nodes) => {
    for (const n of nodes) {
      if (n.id === featureId) { matched = n; return true; }
      if (findNode(n.children || [])) return true;
    }
    return false;
  };
  findNode(current.tree.features);
  if (!matched) throw new Error(`未找到产品节点: ${featureId}`);
  if (matched.epic_id) {
    return { alreadyLinked: true, epicId: matched.epic_id, product: current };
  }

  const desc = matched.description || `来自产品树节点 ${matched.id}`;
  const created = createTask(root, {
    title: matched.name,
    description: desc,
    planMd: `### 产品特性目标\n\n${desc}`,
    taskType: 'epic',
    priority: 'P1',
    size: 'large',
    verificationCmd: `验证产品特性「${matched.name}」所有子任务验收通过`,
    acceptanceCriteria: desc
  });

  matched.epic_id = created.id;
  if (matched.status === 'planned') matched.status = 'in_progress';
  const saved = saveProductTree(root, { tree: current.tree });
  return { alreadyLinked: false, epicId: created.id, epic: created, product: saved };
}
