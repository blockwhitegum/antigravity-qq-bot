import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isChatAllowed, parseChatKey } from '../qq/onebot-http.mjs';

export function canUseCollection(config, chatKey) {
  const chat = parseChatKey(chatKey);
  if (!chat || !isChatAllowed(config, chatKey)) return false;
  return chat.kind === 'group' ? config.allow?.groups?.includes(chat.id) === true
    : chat.id === config.ownerQQ || config.allow?.private?.includes(chat.id) === true;
}

// Gateway-only data. Keep large, explicitly shared resources outside the
// personal message archive, its backups and the read-only permission hook.
export function openCollectionDatabase(dataDir, { ephemeral = false } = {}) {
  let filename = ':memory:';
  if (!ephemeral) {
    const root = path.resolve(dataDir, 'collections');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(root) !== path.join(fs.realpathSync(dataDir), 'collections')) throw Error('Invalid collection directory');
    filename = path.join(root, 'collection.db');
    if (fs.lstatSync(filename, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Invalid collection file');
  }
  const db = new DatabaseSync(filename);
  if (!ephemeral) fs.chmodSync(filename, 0o600);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA synchronous=NORMAL;');
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}
