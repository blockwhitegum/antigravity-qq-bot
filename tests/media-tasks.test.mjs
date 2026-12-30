import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processAttachment } from '../src/qq/media-tasks.mjs';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';

test('a slow failed converter does not block Gateway health checks or present a partial waveform', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-local-convert-'));
  const userId = '100000001';
  const chatKey = 'private:' + userId;
  const config = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: userId, control: { host: '127.0.0.1', port: 0, token: 'isolated_test_only' },
    _meta: { dbPath: ':memory:', dataDir: dir, personaPath: '' },
  });
  const gw = new QqBotGateway({ config, logger: () => {} });
  const previous = process.env.PATH;
  t.after(async () => { process.env.PATH = previous; await gw.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const port = (await gw.controlServer.start()).port;
  const stub = path.join(dir, 'ffmpeg');
  fs.writeFileSync(stub, [
    '#!/bin/sh',
    'for out do :; done',
    'head -c 128 /dev/zero > "$out"',
    'touch "$0.started"',
    'sleep 0.8',
    'touch "$0.ended"',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o700 });
  process.env.PATH = dir + path.delimiter + previous;
  const localPath = path.join(dir, 'test.wma');
  fs.writeFileSync(localPath, 'This document has no audio data');
  gw.memory.ingestMessage({ chatKey, userId, msgId: 'fake', media: [{ type: 'file', name: 'test.wma', localPath }] });
  const result = gw.handleMcpAudio({ chat_key: chatKey, msg_id: 'fake' });
  for (let i = 0; i < 200 && !fs.existsSync(stub + '.started'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(stub + '.started'));
  const res = await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(2000) });
  assert.equal((await res.json()).ok, true);
  assert.equal(fs.existsSync(stub + '.ended'), false);
  const audio = await result;
  assert.equal(audio.ok, false);
  assert.equal(audio.inspectPath, undefined);
  assert.ok(fs.existsSync(stub + '.ended'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'media/audio-inspect')), []);
});

test('media worker pressure is bounded, stale jobs expire, and normal parsing recovers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-worker-pressure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.txt');
  fs.writeFileSync(file, '资料内容');
  const read = (timeoutMs) => processAttachment('document', file, {}, { timeoutMs });
  const first = await Promise.all(Array.from({ length: 10 }, (_, i) => read(i < 2 ? 3000 : 1)));
  assert.ok(first.some((r) => /稍后/.test(r.error)));
  assert.ok(first.some((r) => /超时/.test(r.error)));
  assert.ok(first.some((r) => /其他附件/.test(r.error)));
  const response = await read(3000);
  assert.equal(response.ok, true);
  assert.match(response.content, /资料内容/);
});
