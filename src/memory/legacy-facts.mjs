// Repair only the old user_id-only write path. Never infer a person from
// a display name, a pronoun, or a text match across conversations.
import fs from 'node:fs';
import { canonicalEntityId, fingerprintText } from './engine.mjs';
import { decodeToolCall, resolveTranscriptPaths, sliceTurnSteps } from '../runtime/transcript-reader.mjs';

function loadSteps(id, appDataDir) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return [];
  try {
    return fs.readFileSync(resolveTranscriptPaths(id, appDataDir).compact, 'utf8')
      .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

export function planFactRepairs(db, { appDataDir } = {}) {
  const byId = db.prepare('SELECT * FROM memories WHERE id = ?');
  const witness = db.prepare(
    'SELECT 1 FROM messages WHERE chat_key = ? AND seq = ? AND user_id = ? AND is_self = 0 AND ts_ms <= ?'
  );
  const collision = db.prepare(
    'SELECT 1 FROM memories WHERE scope = ? AND entity_id IN (?, ?, ?) AND kind = ? AND content = ? AND valid_until_ms IS NULL'
  );
  const candidates = new Map();
  const conflicts = new Set();
  let examined = 0;
  let unavailable = 0;
  let prevId, steps;
  const traces = db.prepare(
    'SELECT chat_key, conversation_id, turn_index, prompt_sent FROM turn_traces ORDER BY conversation_id, turn_index'
  );
  for (const trace of traces.iterate()) {
    if (trace.conversation_id !== prevId) {
      prevId = trace.conversation_id;
      steps = loadSteps(prevId, appDataDir);
    }
    const turn = sliceTurnSteps(steps, trace.turn_index);
    if (!turn.length) { unavailable++; continue; }
    for (const [index, step] of turn.entries()) {
      if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
      for (const [offset, call] of step.tool_calls.entries()) {
        const { name, args, status, receipt } = decodeToolCall(call, turn[index + offset + 1]);
        if (name !== 'mcp_qq-agent_qq-hub_memory_mutate' || args.action !== 'upsert_fact' ||
            args.entity_id || !args.user_id) continue;
        examined++;
        if (status !== 'DONE' || receipt?.ok !== true || !receipt.id ||
            !['created', 'superseded'].includes(receipt.action)) continue;
        const fact = byId.get(receipt.id);
        const scope = trace.chat_key;
        const entity = canonicalEntityId(args.user_id);
        const uid = entity.slice(5);
        if (!/^user:[1-9]\d+$/.test(entity) || !fact || fact.valid_until_ms != null ||
            fact.scope !== scope || args.chat_key !== scope || fact.entity_id !== scope ||
            !/^(?:group|private):\d+$/.test(scope) || (scope.startsWith('private:') && scope !== 'private:' + uid) ||
            !['fact', 'preference', 'relationship', 'impression', 'event'].includes(fact.kind) ||
            fact.kind !== (args.kind || 'fact') || typeof args.content !== 'string' ||
            fact.content !== args.content.replace(/\s+/g, ' ').trim()) continue;
        const seqs = [...trace.prompt_sent.matchAll(/^\[#(\d+) [^\n\]]*\] .+?\(u(\d+)\):/gm)];
        if (!seqs.some(([, seq, user]) => user === uid && witness.get(scope, Number(seq), uid, fact.created_ms))) continue;
        if (collision.get(scope, entity, 'u' + uid, uid, fact.kind, fact.content)) continue;
        if (candidates.has(fact.id) && candidates.get(fact.id).entity !== entity) conflicts.add(fact.id);
        candidates.set(fact.id, {
          id: fact.id, scope, entity, kind: fact.kind, content: fact.content,
          prior: fact.fingerprint, next: fingerprintText(scope, entity, fact.kind, fact.content),
        });
      }
    }
  }
  const counts = new Map();
  for (const { next } of candidates.values()) counts.set(next, (counts.get(next) || 0) + 1);
  const changes = [...candidates.values()].filter((c) => !conflicts.has(c.id) && counts.get(c.next) === 1);
  return { examined, unavailable, changes };
}

// The caller takes a verified SQLite backup before requesting any writes.
// Compare-and-set prevents a concurrent correction from being overwritten.
export function applyFactRepairs(db, changes) {
  const update = db.prepare(
    'UPDATE memories SET entity_id = ?, fingerprint = ? ' +
    'WHERE id = ? AND scope = ? AND entity_id = scope AND kind = ? AND content = ? AND fingerprint = ? AND valid_until_ms IS NULL'
  );
  const updateIndex = db.prepare(
    'UPDATE memories_fts SET entity_id = ? WHERE memory_id = ? AND scope = ? AND entity_id = scope'
  );
  const exists = db.prepare('SELECT 1 FROM memories WHERE scope = ? AND fingerprint = ? AND valid_until_ms IS NULL');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const c of changes) {
      if (exists.get(c.scope, c.next) ||
          update.run(c.entity, c.next, c.id, c.scope, c.kind, c.content, c.prior).changes !== 1 ||
          updateIndex.run(c.entity, c.id, c.scope).changes !== 1) {
        throw new Error('Repair conflict. All changes rolled back.');
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return changes.length;
}
