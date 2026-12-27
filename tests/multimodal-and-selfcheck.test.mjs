import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { evaluatePreToolUse, isSafeOffloadedStepMediaRead, isSafeStagedAudioRead } from '../src/hooks/pre-tool-guard.mjs';
import { isAudioFileName, resolvePythonBinWithPysilk, stageAudioForInspection, sweepStagedAudioDir } from '../src/qq/file-parser.mjs';
import { ntRecordToOneBotEvent } from '../src/qq/native-ntqq/onebot-converter.mjs';
import { parseOneBotMessage } from '../src/qq/text-utils.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { renderManagementWebUi } from '../src/gateway/webui.mjs';

function makeTmpDir(prefix = 'qq-mm-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMinimalWav(filePath, { sampleRate = 24000, durationSec = 0.25 } = {}) {
  const numSamples = Math.max(1, Math.floor(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
  return filePath;
}

test('PreToolUse allows ONLY current-conv offloaded step image and staged audio read_file', () => {
  const tmpDir = makeTmpDir();
  try {
    const convId = '11111111-2222-3333-4444-555555555555';
    const otherConvId = '99999999-8888-7777-6666-555555555555';
    const ownMedia = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'steps', '6', 'media_0.jpg');
    const otherMedia = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', otherConvId, '.system_generated', 'steps', '6', 'media_0.jpg');
    const stageDir = path.join(tmpDir, 'media', 'audio-inspect');
    fs.mkdirSync(stageDir, { recursive: true });
    const hex = 'a'.repeat(32);
    const safeAudio = path.join(stageDir, `aud_${hex}.wav`);
    fs.writeFileSync(safeAudio, 'RIFFfake');

    // Symlink escape inside audio-inspect must be denied
    const outsideSecret = path.join(tmpDir, 'secret.wav');
    fs.writeFileSync(outsideSecret, 'secret');
    const evilLink = path.join(stageDir, `aud_${'b'.repeat(32)}.wav`);
    fs.symlinkSync(outsideSecret, evilLink);

    assert.equal(isSafeOffloadedStepMediaRead({ conversationId: convId, toolCall: { name: 'read_file', args: { Path: ownMedia } } }), true);
    assert.equal(isSafeOffloadedStepMediaRead({ conversationId: convId, toolCall: { name: 'read_file', args: { Path: otherMedia } } }), false);
    assert.equal(isSafeOffloadedStepMediaRead({ conversationId: convId, toolCall: { name: 'read_file', args: { Path: ownMedia, StartLine: 1 } } }), false);

    assert.equal(isSafeStagedAudioRead({ toolCall: { name: 'read_file', args: { Path: safeAudio } } }, { dataDir: tmpDir }), true);
    assert.equal(isSafeStagedAudioRead({ toolCall: { name: 'read_file', args: { Path: evilLink } } }, { dataDir: tmpDir }), false);
    assert.equal(isSafeStagedAudioRead({ toolCall: { name: 'read_file', args: { Path: safeAudio, StartLine: 1 } } }, { dataDir: tmpDir }), false);

    const managed = { managed: true, chatKey: 'group:200000001' };
    assert.equal(
      evaluatePreToolUse({ conversationId: convId, toolCall: { name: 'read_file', args: { Path: ownMedia } } }, { managedInfo: managed, dataDir: tmpDir }).decision,
      'allow'
    );
    assert.equal(
      evaluatePreToolUse({ conversationId: convId, toolCall: { name: 'read_file', args: { Path: safeAudio } } }, { managedInfo: managed, dataDir: tmpDir }).decision,
      'allow'
    );
    assert.equal(
      evaluatePreToolUse({ conversationId: convId, toolCall: { name: 'read_file', args: { Path: '/etc/passwd' } } }, { managedInfo: managed, dataDir: tmpDir }).decision,
      'deny'
    );
    assert.equal(
      evaluatePreToolUse(
        { conversationId: convId, toolCall: { name: 'read_file', args: { Path: ownMedia } } },
        { managedInfo: { managed: true, chatKey: 'consolidate:group:200000001' }, dataDir: tmpDir }
      ).decision,
      'deny'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stageAudioForInspection decodes real SILK_V3 via pysilk-mod, copies MP3, transcodes AIFF via afconvert, and sweeps expired files', () => {
  const tmpDir = makeTmpDir();
  try {
    const stageDir = path.join(tmpDir, 'audio-inspect');
    assert.equal(isAudioFileName('guitar-riff.mp3'), true);
    assert.equal(isAudioFileName('voice.amr'), true);
    assert.equal(isAudioFileName('report.xlsx'), false);

    // 1. Native MP3 direct copy
    const mp3Path = path.join(tmpDir, 'sample.mp3');
    fs.writeFileSync(mp3Path, Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(128, 0xaa)]));
    const mp3Res = stageAudioForInspection(mp3Path, { stageDir, originalName: 'sample.mp3' });
    assert.equal(mp3Res.ok, true);
    assert.equal(mp3Res.ext, '.mp3');
    assert.equal(mp3Res.transcoded, false);
    assert.equal(mp3Res.mimeType, 'audio/mpeg');

    // 2. Real WAV -> SILK_V3 via pysilk -> decode back to 24kHz WAV (or graceful fallback if pysilk is absent)
    const wavPath = makeMinimalWav(path.join(tmpDir, 'tone.wav'));
    const silkPath = path.join(tmpDir, 'voice.silk');
    const pyBin = resolvePythonBinWithPysilk();
    let silkRes = null;
    if (pyBin) {
      execFileSync(pyBin, [
        '-c',
        'import sys, pysilk, wave; w=wave.open(sys.argv[1],"rb"); pcm=w.readframes(w.getnframes()); s=pysilk.encode(pcm, data_rate=24000, sample_rate=24000); open(sys.argv[2],"wb").write(s)',
        wavPath,
        silkPath,
      ], { timeout: 10_000 });
      silkRes = stageAudioForInspection(silkPath, { stageDir, originalName: 'voice.amr' });
      assert.equal(silkRes.ok, true, `SILK decode failed: ${silkRes.error}`);
      assert.equal(silkRes.sourceFormat, 'silk_v3');
      assert.equal(silkRes.transcoded, true);
      assert.equal(silkRes.ext, '.wav');
      assert.ok(silkRes.durationSec > 0);
      const hdr = fs.readFileSync(silkRes.stagedPath).subarray(0, 12).toString('ascii');
      assert.equal(hdr.startsWith('RIFF') && hdr.endsWith('WAVE'), true);
    } else {
      fs.writeFileSync(silkPath, Buffer.from('\x02#!SILK_V3fakebody', 'latin1'));
      silkRes = stageAudioForInspection(silkPath, { stageDir, originalName: 'voice.amr' });
      assert.equal(silkRes.ok, false);
      assert.equal(silkRes.sourceFormat, 'silk_v3');
    }

    // 3. macOS afconvert fallback for AIFF -> WAV
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/afconvert')) {
      const aiffPath = path.join(tmpDir, 'tone.aiff');
      execFileSync('/usr/bin/afconvert', ['-f', 'AIFF', '-d', 'BEI16@24000', wavPath, aiffPath], { timeout: 10_000 });
      const aiffRes = stageAudioForInspection(aiffPath, { stageDir, originalName: 'tone.aiff' });
      assert.equal(aiffRes.ok, true, `AIFF transcode failed: ${aiffRes.error}`);
      assert.equal(aiffRes.ext, '.wav');
      assert.equal(aiffRes.transcoded, true);
    }

    // 4. TTL sweep deletes expired staged audio files
    const oldFile = path.join(stageDir, `aud_${'c'.repeat(32)}.mp3`);
    fs.writeFileSync(oldFile, 'old');
    const oldDate = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(oldFile, oldDate, oldDate);
    sweepStagedAudioDir(stageDir, { maxAgeMs: 30 * 60 * 1000 });
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(mp3Res.stagedPath), true);
    if (silkRes?.ok && silkRes.stagedPath) {
      assert.equal(fs.existsSync(silkRes.stagedPath), true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NTQQ converter and parseOneBotMessage handle pttElement voice bubbles and marketFaceElement stickers', () => {
  const evt = ntRecordToOneBotEvent({
    msgId: '7722000000000000001',
    chatType: 2,
    peerUid: '200000001',
    senderUin: '100000001',
    sendNickName: 'Alice',
    msgTime: '1798360000',
    elements: [
      {
        elementType: 4,
        elementId: 'el_ptt_1',
        pttElement: {
          fileName: 'hello.amr',
          md5HexStr: '0123456789abcdef0123456789abcdef',
          duration: 5,
          fileSize: '4096',
          text: '你好呀',
        },
      },
      {
        elementType: 11,
        marketFaceElement: {
          faceName: '大笑',
        },
      },
    ],
  }, { selfUin: '300000000' });

  assert.ok(evt);
  const parsed = parseOneBotMessage(evt, '300000000');
  assert.match(parsed.content, /\[语音 5s\]/);
  assert.match(parsed.content, /\[表情:大笑\]/);
  assert.equal(parsed.media[0].type, 'audio');
  assert.equal(parsed.media[0].duration, 5);
  assert.equal(parsed.media[0].text, '你好呀');
  assert.equal(parsed.media[0].ntMsgId, '7722000000000000001');
});

test('qq-hub MCP schema stays <1000 tokens with audio action, and Gateway handleMcpAudio + 5-layer selfcheck work', async () => {
  const tmpDir = makeTmpDir();
  const dbPath = path.join(tmpDir, 'memory.db');
  const cfgPath = path.join(tmpDir, 'config.json');
  const personaPath = path.join(tmpDir, 'persona.md');
  fs.writeFileSync(personaPath, '小助手');
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: [] },
    control: { host: '127.0.0.1', port: 0, token: 'test_token_1234567890' },
    memory: { dbPath },
    personaPath,
  });
  cfg._meta = { configPath: cfgPath, projectRoot: tmpDir, dbPath, dataDir: tmpDir, personaPath, resolvedTransport: 'reverse-ws' };
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, _meta: undefined }, null, 2));

  const mcpBundle = createQqHubMcpServer({ config: cfg });
  assert.equal(mcpBundle.schemaTokensEst < 1000, true, `Schema tokens ${mcpBundle.schemaTokensEst} exceeded 1000!`);

  const wavPath = makeMinimalWav(path.join(tmpDir, 'sample.wav'));
  const gw = new QqBotGateway({
    config: cfg,
    runtimeAdapter: { config: cfg, lsAddress: '127.0.0.1:9999', profileStats: null },
    logger: () => {},
  });
  try {
    gw.memory.ingestMessage({
      chatKey: 'group:200000001',
      msgId: 'aud_msg_1',
      userId: '100000001',
      senderName: 'Owner',
      content: '[语音 1s]',
      media: [{ type: 'audio', kind: 'voice', file: 'sample.wav', localPath: wavPath, duration: 1, text: '测试语音' }],
      isSelf: false,
    });
    const audioRes = await gw.handleMcpAudio({ chat_key: 'group:200000001', msg_id: 'aud_msg_1' });
    assert.equal(audioRes.ok, true);
    assert.equal(audioRes.transcript, '测试语音');
    assert.ok(audioRes.inspectPath && fs.existsSync(audioRes.inspectPath));
    assert.equal(audioRes.inspectPath.includes(path.join('media', 'audio-inspect', 'aud_')), true);

    const sc = await gw.runSelfCheck({ autoHeal: false, trigger: 'manual', probeNtqq: false });
    assert.equal(sc.ok, true);
    assert.equal(sc.checks.length, 5);
    const byId = Object.fromEntries(sc.checks.map((c) => [c.id, c]));
    assert.equal(byId.ai_runtime.status, 'ok');
    assert.equal(byId.memory_db.status, 'ok');
    assert.equal(byId.router_policy.status, 'ok');

    // WebUI script syntax and no stale refreshStatus() reference
    const html = renderManagementWebUi('group:200000001');
    const scriptMatch = /<script>([\s\S]*)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    assert.equal(scriptMatch[1].includes('refreshStatus('), false);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
  } finally {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
