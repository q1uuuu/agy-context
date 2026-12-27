#!/usr/bin/env node
/**
 * @fileoverview Zero-token fs.watch listener for coordinator Agents.
 * Blocks silently with ~0 CPU until <workspaceRoot>/.agents/agy-orchestrator
 * signals a board change (approval, drag, comment, or task completion), then prints
 * a compact JSON wakeup event and exits 0.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {}

function parseArgs(argv) {
  const opts = { workspace: '', timeoutSec: 300, sinceRev: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--workspace' && argv[i + 1]) {
      opts.workspace = argv[++i];
    } else if (a.startsWith('--workspace=')) {
      opts.workspace = a.slice('--workspace='.length);
    } else if (a === '--timeout' && argv[i + 1]) {
      opts.timeoutSec = Math.max(0, Number(argv[++i]) || 0);
    } else if (a.startsWith('--timeout=')) {
      opts.timeoutSec = Math.max(0, Number(a.slice('--timeout='.length)) || 0);
    } else if (a === '--since-rev' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) opts.sinceRev = n;
    } else if (a.startsWith('--since-rev=')) {
      const n = Number(a.slice('--since-rev='.length));
      if (Number.isFinite(n)) opts.sinceRev = n;
    }
  }
  return opts;
}

function readSignal(sigPath) {
  try {
    if (!fs.existsSync(sigPath)) return null;
    const raw = fs.readFileSync(sigPath, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readDbRev(dbPath) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT value FROM board_metadata WHERE key = 'rev'").get();
    const n = Number(row?.value);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

const opts = parseArgs(process.argv.slice(2));
const root = path.resolve(
  opts.workspace || process.env.ANTIGRAVITY_WORKSPACE_ROOT || process.env.ANTIGRAVITY_PROJECT_ROOT || process.cwd()
);
const orchDir = path.join(root, '.agents', 'agy-orchestrator');
const sigPath = path.join(orchDir, '.orch-signal');
const dbPath = path.join(orchDir, 'tasks.sqlite');

if (!fs.existsSync(orchDir)) {
  fs.mkdirSync(orchDir, { recursive: true });
}

function getLatestState() {
  const sig = readSignal(sigPath);
  const dbRev = readDbRev(dbPath);
  const sigRev = Number.isFinite(Number(sig?.rev)) ? Number(sig.rev) : null;
  const rev = (sigRev !== null && dbRev !== null)
    ? Math.max(sigRev, dbRev)
    : (dbRev ?? sigRev);
  return { sig, rev };
}

// Catch race condition where a change landed right before watcher started
const initial = getLatestState();
if (opts.sinceRev !== null && initial.rev !== null && initial.rev > opts.sinceRev) {
  process.stdout.write(`${JSON.stringify({
    changed: true,
    reason: initial.sig?.reason || 'catchup',
    rev: initial.rev,
    at: initial.sig?.at || Date.now(),
    workspaceRoot: root
  })}\n`);
  process.exit(0);
}

let settled = false;
let debounceTimer = null;
let timeoutTimer = null;
let watcher = null;

function finish(payload) {
  if (settled) return;
  settled = true;
  if (debounceTimer) clearTimeout(debounceTimer);
  if (timeoutTimer) clearTimeout(timeoutTimer);
  if (watcher) {
    try { watcher.close(); } catch {}
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

watcher = fs.watch(orchDir, { persistent: true }, (_eventType, filename) => {
  const fname = String(filename || '');
  if (fname && !['.orch-signal', 'tasks.sqlite', 'tasks.sqlite-wal'].includes(fname)) {
    return;
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const { sig, rev } = getLatestState();
    if (opts.sinceRev !== null && rev !== null && rev <= opts.sinceRev) {
      return;
    }
    finish({
      changed: true,
      file: fname || '.orch-signal',
      reason: sig?.reason || 'fs_change',
      rev: rev ?? null,
      at: sig?.at || Date.now(),
      workspaceRoot: root
    });
  }, 160);
});

watcher.on('error', (err) => {
  finish({ changed: false, error: err?.message || 'watch_error', workspaceRoot: root });
});

if (opts.timeoutSec > 0) {
  timeoutTimer = setTimeout(() => {
    finish({ changed: false, timeout: true, workspaceRoot: root });
  }, opts.timeoutSec * 1000);
}

process.on('SIGINT', () => finish({ changed: false, interrupted: true, workspaceRoot: root }));
process.on('SIGTERM', () => finish({ changed: false, interrupted: true, workspaceRoot: root }));
