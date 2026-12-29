#!/usr/bin/env node
// Dry run by default. Output is aggregate only, with no IDs or chat text.
import fs from 'node:fs';
import path from 'node:path';
import * as sqlite from 'node:sqlite';
import { loadConfig } from '../src/config.mjs';
import { applyFactRepairs, planFactRepairs } from '../src/memory/legacy-facts.mjs';

const options = process.argv.slice(2);
if (options.length > 1 || (options.length && options[0] !== '--apply')) {
  throw new Error('Usage: node scripts/repair-memory.mjs [--apply]');
}
const apply = options.includes('--apply');
const { dbPath } = loadConfig()._meta;
if (!fs.existsSync(dbPath)) throw new Error('Missing memory database');
const db = new sqlite.DatabaseSync(dbPath, { readOnly: !apply });
try {
  const { examined, unavailable, changes } = planFactRepairs(db);
  const result = { dryRun: !apply, examined, unavailable, eligible: changes.length, applied: 0 };
  if (apply && changes.length) {
    if (typeof sqlite.backup !== 'function') throw new Error('SQLite backup support required before changes');
    const directory = fs.mkdtempSync(path.join(path.dirname(dbPath), 'before-repair-'));
    fs.chmodSync(directory, 0o700);
    const target = path.join(directory, 'memory.db');
    await sqlite.backup(db, target);
    fs.chmodSync(target, 0o600);
    const snapshot = new sqlite.DatabaseSync(target, { readOnly: true });
    try {
      if (snapshot.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Backup verification failed');
      const old = snapshot.prepare('SELECT fingerprint FROM memories WHERE id = ? AND entity_id = scope AND valid_until_ms IS NULL');
      if (!changes.every((c) => old.get(c.id)?.fingerprint === c.prior)) throw new Error('Data changed during backup');
    } finally { snapshot.close(); }
    result.backup = path.basename(directory);
    result.applied = applyFactRepairs(db, changes);
  }
  console.log(JSON.stringify(result));
} finally { db.close(); }
