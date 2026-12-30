import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { indexTextForFts } from './tokenizer.mjs';
import { BookError, describeBook, readBook } from './book-reader.mjs';
import { transaction } from './collection-db.mjs';

export const bookFields = 'id,title,format,chars,chunks,omitted,enabled,created_ms AS createdMs';
export function setupLibrary(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS library_state(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);' +
    'INSERT OR IGNORE INTO library_state VALUES (1,0);' +
    'CREATE TABLE IF NOT EXISTS books(id TEXT PRIMARY KEY,digest TEXT UNIQUE NOT NULL,title TEXT NOT NULL,' +
    'format TEXT NOT NULL,chars INTEGER NOT NULL,chunks INTEGER NOT NULL,omitted INTEGER NOT NULL,' +
    'enabled INTEGER NOT NULL,ready INTEGER NOT NULL,created_ms INTEGER NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS book_chunks(id INTEGER PRIMARY KEY,book_id TEXT NOT NULL REFERENCES books(id),' +
    'locator TEXT NOT NULL,body TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS idx_book_chunks ON book_chunks(book_id);' +
    'CREATE VIRTUAL TABLE IF NOT EXISTS book_fts USING fts5(terms, tokenize="unicode61");'
  );
}

export function bumpRevision(db) {
  db.exec('UPDATE library_state SET revision=revision+1 WHERE id=1');
}

export function asBook(row) {
  return { ...row, enabled: Boolean(row.enabled) };
}

// Index and discard in small transactions. Pending rows are always hidden
// from search, even after an interrupted worker or an unclean shutdown.
function purgeIncomplete(db) {
  const chunks = db.prepare('SELECT id FROM book_chunks WHERE book_id=? LIMIT 80');
  const drop = db.prepare('DELETE FROM book_fts WHERE rowid=?');
  const remove = db.prepare('DELETE FROM book_chunks WHERE id=?');
  for (const book of db.prepare('SELECT id FROM books WHERE ready=0').all()) {
    let batch;
    while ((batch = chunks.all(book.id)).length) {
      transaction(db, () => {
        for (const r of batch) {
          drop.run(r.id);
          remove.run(r.id);
        }
      });
    }
    db.prepare('DELETE FROM books WHERE id=? AND ready=0').run(book.id);
  }
}

function tokensFor(s) {
  // Avoid materializing a second copy of repeated CJK terms and unigrams.
  const tokens = indexTextForFts(s.normalize('NFKC')).split(' ').filter((t) => t.length >= 2 && t.length <= 80);
  return [...new Set(tokens)].join(' ');
}

async function ingest(db, job) {
  const bytes = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const get = () => db.prepare('SELECT ' + bookFields + ' FROM books WHERE digest=? AND ready=1').get(digest);
  const previous = get();
  if (previous) return { ok: true, duplicate: true, book: asBook(previous) };
  const { title, format } = describeBook(job.name);
  const { chunks, chars, omitted } = await readBook(bytes, format);
  const size = db.prepare('SELECT count(*) AS n,coalesce(sum(chars),0) AS chars FROM books').get();
  if (size.n >= 120 || size.chars + chars > 24_000_000) throw new BookError('书库已达到 120 本或 2400 万字，请先移除不需要的资料');
  const id = 'b_' + randomBytes(8).toString('hex');
  const used = new Set(db.prepare('SELECT title FROM books').all().map((r) => r.title));
  let name = title;
  let n = 1;
  while (used.has(name)) name = title + ' (' + ++n + ')';
  db.prepare('INSERT INTO books(id,digest,title,format,chars,chunks,omitted,enabled,ready,created_ms) VALUES (?,?,?,?,?,?,?,0,0,?)')
    .run(id, digest, name, format, chars, chunks.length, omitted, Date.now());
  const insert = db.prepare('INSERT INTO book_chunks(book_id,locator,body) VALUES (?,?,?)');
  const index = db.prepare('INSERT INTO book_fts(rowid,terms) VALUES (?,?)');
  for (let i = 0; i < chunks.length; i += 48) {
    const batch = chunks.slice(i, i + 48).map((c) => ({ ...c, terms: tokensFor(c.locator + '\n' + c.text) }));
    transaction(db, () => {
      for (const c of batch) {
        const row = insert.run(id, c.locator, c.text);
        index.run(row.lastInsertRowid, c.terms);
      }
    });
  }
  transaction(db, () => {
    db.prepare('UPDATE books SET ready=1,enabled=1 WHERE id=?').run(id);
    bumpRevision(db);
  });
  return { ok: true, duplicate: false, book: asBook(get()) };
}

export async function runBookJob(db, job) {
  try {
    purgeIncomplete(db);
    if (job.kind === 'purge') return { ok: true };
    return await ingest(db, job);
  } catch (err) {
    try { purgeIncomplete(db); } catch {}
    return { ok: false, error: err instanceof BookError ? err.message : '建索引失败，请检查剩余空间后重试' };
  }
}

if (!isMainThread && workerData?.type === 'qq-book-index') {
  const db = new DatabaseSync(workerData.filename);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000; PRAGMA synchronous=NORMAL;');
    parentPort.postMessage(await runBookJob(db, workerData.job));
  } finally { db.close(); }
}
