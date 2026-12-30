import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { inspectTrack, listeningCue, listeningGuide, measureWav } from '../src/qq/music-listening.mjs';

const chatKey = 'group:200000001';
const userId = '100000001';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-listening-'));
  const memory = new CognitiveMemoryEngine(':memory:');
  const config = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'] },
    control: { token: 'isolated_test_only' },
    _meta: { dbPath: ':memory:', dataDir: dir, personaPath: '' },
  });
  const gw = new QqBotGateway({ config, memoryEngine: memory, logger: () => {} });
  t.after(() => { memory.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, memory, config, gw };
}

// A calibration signal with one level change. No melody or network needed.
function tone(file, { seconds = 10, changeAt = 4, quiet = false } = {}) {
  const rate = 24000;
  const n = seconds * rate;
  const b = Buffer.alloc(44 + 2 * n);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(2 * n, 40);
  if (!quiet) for (let i = 0; i < n; i++) {
    b.writeInt16LE(Math.round((i < rate * changeAt ? 500 : 14000) * Math.sin(2 * Math.PI * i * 440 / rate)), 44 + 2 * i);
  }
  fs.writeFileSync(file, b);
  return file;
}

test('Measured level transitions are local listening cues, never claims of dissonance or pitch', async (t) => {
  const { dir } = fixture(t);
  const f = tone(path.join(dir, 'meter.wav'));
  const measured = await inspectTrack(f);
  assert.equal(measured.durationSec, 10);
  assert.deepEqual(measured.cues, ['0:04 变强']);
  tone(f, { quiet: true });
  assert.deepEqual((await measureWav(f)).cues, []);
  fs.truncateSync(f, 40);
  assert.equal(await measureWav(f), null);
  assert.match(listeningGuide(375, measured.cues), /AudioOptions.*330000.*375000.*0:04 变强/);
  assert.match(listeningGuide(100, []), /偏好.*不同意.*刻意张力/);
  assert.doesNotMatch(listeningGuide(100, []), /AudioOptions/);
  assert.doesNotMatch(listeningGuide(10, [], { voice: true }), /若要乐评/);
  assert.equal(listeningCue([{ content: '我们吃什么' }], 'antigravity'), '');
  assert.match(listeningCue([{ media: [{ type: 'file', name: 'take.mp3' }] }], 'antigravity'), /先听原音/);
  assert.match(listeningCue([{ content: '这段混音如何' }], 'direct'), /没有实际音频/);
});

test('Mixed attachments use the selected file once. The original, not a meter copy, reaches native hearing', async (t) => {
  const { dir, gw, memory, config } = fixture(t);
  const first = tone(path.join(dir, 'first.wav'));
  const second = tone(path.join(dir, 'second.wav'), { seconds: 7 });
  const msg = { chat_key: chatKey, msg_id: 'mixed' };
  memory.ingestMessage({ chatKey, userId, msgId: 'mixed', media: [
    { type: 'file', name: 'notes.txt' }, { type: 'file', name: 'first.wav' }, { type: 'file', name: 'second.wav' },
  ] });
  let calls = 0;
  gw.onebotHttp.call = async (action, args) => {
    calls++;
    assert.equal(action, 'get_msg_file');
    return { ok: true, localPath: args.index === 1 ? first : second };
  };
  const a = await gw.handleMcpAudio(msg);
  assert.equal(a.durationSec, 10);
  assert.equal(a.kind, 'audio_file');
  assert.match(a.hint, /read_file.*0:04/);
  assert.deepEqual(fs.readFileSync(a.inspectPath), fs.readFileSync(first));
  const b = await gw.handleMcpFile({ ...msg, index: 2 });
  assert.equal(b.durationSec, 7);
  assert.deepEqual(fs.readFileSync(b.inspectPath), fs.readFileSync(second));
  assert.equal((await gw.handleMcpAudio({ ...msg, index: 3 })).ok, false);
  assert.equal(calls, 2);
  config.runtime.mode = 'direct';
  const fallback = await gw.handleMcpAudio(msg);
  assert.equal(fallback.inspectPath, undefined);
  assert.equal(fallback.audioWaveformAvailable, false);
  assert.doesNotMatch(fallback.hint, /read_file/);
});

test('Native AAC metering cleans temporary PCM without altering the track', { skip: process.platform !== 'darwin' }, async (t) => {
  const { dir } = fixture(t);
  const wav = tone(path.join(dir, 'source.wav'));
  const aac = path.join(dir, 'track.m4a');
  execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', wav, aac]);
  const original = fs.readFileSync(aac);
  const result = await inspectTrack(aac);
  assert.ok(Math.abs(result.durationSec - 10) < 0.1);
  assert.match(result.cues.join(), /0:0[345] 变强/);
  assert.deepEqual(fs.readFileSync(aac), original);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['source.wav', 'track.m4a']);
});
