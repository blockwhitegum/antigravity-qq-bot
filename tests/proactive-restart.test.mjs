import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { SocialRouter } from '../src/qq/social-router.mjs';

const minute = 60000;
const userId = '100000001';
const dm = 'private:' + userId;
const group = 'group:200000001';
const midday = new Date(2026, 11, 10, 12).getTime();
function fixture(t, options = {}) {
  const config = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: [], private: [userId] },
    social: { proactiveEnabled: true, proactiveQuietHours: [0, 0], proactiveIdleMinutes: 5,
      proactiveCooldownMinutes: 90, proactiveMaxPerDay: 4, ...options },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-proactive-'));
  const file = path.join(dir, 'memory.db');
  let mem = new CognitiveMemoryEngine(file);
  let router;
  const calls = [];
  t.after(() => {
    router?.stopAll();
    mem.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    calls,
    add: (tsMs, chatKey = dm, isSelf = false) =>
      mem.ingestMessage({ chatKey, tsMs, isSelf, userId: isSelf ? 'self' : userId, content: 'fixture' }),
    trace: (at, latencyMs = 8000, chatKey = dm) => mem.saveTurnTrace({
      chatKey, triggerSummary: 'Reasons=[proactive_checkin] fixture', latencyMs, tsMs: at + latencyMs,
    }),
    checkpoint: () => mem.db.prepare('SELECT value FROM meta WHERE key = ?').get('proactive:' + dm),
    restart(onWake = async (key) => { calls.push(key); }) {
      router?.stopAll();
      mem.close();
      mem = new CognitiveMemoryEngine(file);
      router = new SocialRouter({ config, memoryEngine: mem, onWake });
      return router;
    },
  };
}

test('Prior check-in traces preserve the cooldown after a reply and a gateway restart', async (t) => {
  const f = fixture(t);
  f.trace(midday);
  f.add(midday + minute);
  const router = f.restart();
  assert.deepEqual(await router.checkProactiveChats(midday + 50 * minute), []);
  assert.equal(f.checkpoint(), undefined);
  assert.deepEqual(await router.checkProactiveChats(midday + 90 * minute), [dm]);
  assert.equal(JSON.parse(f.checkpoint().value).count, 2);
  assert.deepEqual(f.calls, [dm]);
});

test('A pending check-in survives a crash even without a trace. Group or bot activity is not a DM reply', async (t) => {
  const f = fixture(t);
  f.add(midday - 10 * minute);
  const router = f.restart(async () => { throw new Error('interruption'); });
  await assert.rejects(router.checkProactiveChats(midday), /interruption/);
  assert.deepEqual(Object.keys(JSON.parse(f.checkpoint().value)).sort(), ['at', 'count', 'seq']);
  f.add(midday + minute, dm, true);
  f.add(midday + 20 * minute, group);
  assert.deepEqual(await f.restart().checkProactiveChats(midday + 120 * minute), []);
  f.add(midday + 121 * minute);
  assert.deepEqual(await f.restart().checkProactiveChats(midday + 130 * minute), [dm]);
});

test('Crossing midnight resets the daily budget, keeping the cooldown and outstanding reply', async (t) => {
  const f = fixture(t, { proactiveMaxPerDay: 1 });
  const almostMidnight = midday + 12 * 60 * minute - 2000;
  f.add(almostMidnight - 10 * minute);
  f.trace(almostMidnight, 12000);
  assert.deepEqual(await f.restart().checkProactiveChats(almostMidnight + 100 * minute), []);
  f.add(almostMidnight + 15 * minute);
  const router = f.restart();
  assert.deepEqual(await router.checkProactiveChats(almostMidnight + 79 * minute), []);
  assert.deepEqual(await router.checkProactiveChats(almostMidnight + 95 * minute), [dm]);
  assert.equal(JSON.parse(f.checkpoint().value).count, 1);
  f.add(almostMidnight + 98 * minute);
  assert.deepEqual(await f.restart().checkProactiveChats(almostMidnight + 190 * minute), []);
});

test('Legacy daily quota is scoped to the current chat and survives a restart', async (t) => {
  const f = fixture(t, { proactiveMaxPerDay: 2 });
  f.trace(midday - 240 * minute);
  f.trace(midday - 120 * minute);
  f.add(midday - 10 * minute);
  const router = f.restart();
  assert.deepEqual(await router.checkProactiveChats(midday), []);
  assert.equal(router._getState(dm).proactiveCountToday, 2);
  assert.equal(router._getState(dm).awaitingProactiveReply, false);
  assert.deepEqual(f.calls, []);
});

test('Post-restart activity at the same timestamp is detected by message sequence, only in the right chat', async (t) => {
  const f = fixture(t);
  f.trace(midday - 20 * minute, 8000, group);
  f.add(midday - 10 * minute);
  assert.deepEqual(await f.restart().checkProactiveChats(midday), [dm]);
  f.add(midday);
  assert.deepEqual(await f.restart().checkProactiveChats(midday + 95 * minute), [dm]);
  assert.equal(JSON.parse(f.checkpoint().value).count, 2);
});
