import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePreToolUse } from '../src/hooks/pre-tool-guard.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { SafeOneBotHttpClient } from '../src/qq/onebot-http.mjs';
import { buildNtPicElementFromPath, oneBotSegmentsToNtElements, readImageInfo } from '../src/qq/native-ntqq/onebot-converter.mjs';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';

// Minimal valid 1x1 PNG binary
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d494844520000000200000003080600000072b60d240000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

test('PreToolUse enforces Owner DM & active Owner-@ group gate for Computer Use while hard-blocking others', () => {
  const now = 1_800_000_000_000;
  const owner = '100000001';

  // 1. Owner DM: allows computer-use subagent and computer-use_cua MCP tools
  const dmCtx = {
    managedInfo: { managed: true, chatKey: `private:${owner}` },
    allowComputerUse: true,
    computerUseAllowOwnerGroupAt: true,
    ownerQQ: owner,
    nowMs: now,
  };
  assert.equal(
    evaluatePreToolUse({ conversationId: 'dm-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'computer-use', Prompt: 'open notes' } } }, dmCtx).decision,
    'allow'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'dm-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'computer-use_cua', ToolName: 'cua_ax_tree' } } }, dmCtx).decision,
    'allow'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'dm-1', toolCall: { name: 'mcp_computer-use_cua_cua_screenshot', args: {} } }, dmCtx).decision,
    'allow'
  );
  // Still hard-blocks shell, local files, and non-CUA subagents even in Owner DM!
  assert.equal(
    evaluatePreToolUse({ conversationId: 'dm-1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }, dmCtx).decision,
    'deny'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'dm-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'shell' } } }, dmCtx).decision,
    'deny'
  );

  // 2. Non-owner DM: strictly DENIED
  const friendDmCtx = { ...dmCtx, managedInfo: { managed: true, chatKey: 'private:100000002' } };
  assert.equal(
    evaluatePreToolUse({ conversationId: 'dm-2', toolCall: { name: 'invoke_subagent', args: { TypeName: 'computer-use', Prompt: 'hi' } } }, friendDmCtx).decision,
    'deny'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'dm-2', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'computer-use_cua', ToolName: 'cua_status' } } }, friendDmCtx).decision,
    'deny'
  );

  // 3. Group chat WITHOUT active Owner-@ grant: strictly DENIED
  const grpNoGrant = {
    managedInfo: { managed: true, chatKey: 'group:200000001' },
    allowComputerUse: true,
    computerUseAllowOwnerGroupAt: true,
    ownerQQ: owner,
    cuaGrant: null,
    nowMs: now,
  };
  assert.equal(
    evaluatePreToolUse({ conversationId: 'grp-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'computer-use', Prompt: 'click' } } }, grpNoGrant).decision,
    'deny'
  );

  // 4. Group chat WITH unexpired Owner-@ grant: ALLOWED
  const grpGranted = {
    ...grpNoGrant,
    cuaGrant: { chatKey: 'group:200000001', grantedBy: owner, mode: 'owner_group_at', expiresAtMs: now + 60_000 },
  };
  assert.equal(
    evaluatePreToolUse({ conversationId: 'grp-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'computer-use', Prompt: 'screenshot' } } }, grpGranted).decision,
    'allow'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'grp-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'computer-use_cua', ToolName: 'cua_screenshot' } } }, grpGranted).decision,
    'allow'
  );

  // 5. Group chat with expired grant OR computerUseAllowOwnerGroupAt=false: DENIED
  assert.equal(
    evaluatePreToolUse(
      { conversationId: 'grp-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'computer-use' } } },
      { ...grpGranted, cuaGrant: { ...grpGranted.cuaGrant, expiresAtMs: now - 1 } }
    ).decision,
    'deny'
  );
  assert.equal(
    evaluatePreToolUse(
      { conversationId: 'grp-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'computer-use' } } },
      { ...grpGranted, computerUseAllowOwnerGroupAt: false }
    ).decision,
    'deny'
  );

  // 6. Sleep-time consolidator: ALWAYS DENIED
  assert.equal(
    evaluatePreToolUse(
      { conversationId: 'cons-1', lastUserInput: '[SLEEP_TIME_CONSOLIDATION]', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'computer-use_cua', ToolName: 'cua_status' } } },
      { ...dmCtx, managedInfo: { managed: true, chatKey: `consolidate:private:${owner}` } }
    ).decision,
    'deny'
  );
});

test('Gateway CUA eligibility and SQLite transient cua_grant enforce exact A2 policy', () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: ['100000001', '100000002'] },
    runtime: { allowComputerUse: true, computerUseAllowOwnerGroupAt: true },
    _meta: { dbPath: ':memory:', dataDir: os.tmpdir(), personaPath: '', configPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem });

  assert.equal(gw._evaluateComputerUseEligibility('private:100000001', { batch: [] }).allowed, true);
  assert.equal(gw._evaluateComputerUseEligibility('private:100000002', { batch: [] }).allowed, false);
  assert.equal(
    gw._evaluateComputerUseEligibility('group:200000001', {
      batch: [{ userId: '100000001', isSelf: false, atSelf: true }],
    }).allowed,
    true
  );
  assert.equal(
    gw._evaluateComputerUseEligibility('group:200000001', {
      batch: [{ userId: '100000001', isSelf: false, atSelf: false }],
    }).allowed,
    false
  );
  assert.equal(
    gw._evaluateComputerUseEligibility('group:200000001', {
      batch: [{ userId: '100000002', isSelf: false, atSelf: true }],
    }).allowed,
    false
  );

  // SQLite grant lifecycle
  const t0 = 1_800_000_000_000;
  mem.setComputerUseGrant('group:200000001', { grantedBy: '100000001', mode: 'owner_group_at', ttlMs: 30_000, nowMs: t0 });
  assert.equal(mem.getComputerUseGrant('group:200000001', t0 + 10_000)?.grantedBy, '100000001');
  assert.equal(mem.getComputerUseGrant('group:200000001', t0 + 40_000), null);

  gw.router.stopAll();
  mem.close();
});

test('Safe image_shot sending blocks path traversal and unauthorized chats while delivering valid screenshots', async () => {
  const tmpShots = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cua-shots-'));
  const shotName = 'shot-1700000001-ab12.png';
  const shotFile = path.join(tmpShots, shotName);
  fs.writeFileSync(shotFile, TINY_PNG);

  const prevEnv = process.env.QQ_BOT_CUA_SHOTS_DIR;
  process.env.QQ_BOT_CUA_SHOTS_DIR = tmpShots;
  try {
    const cfg = deepMerge(DEFAULT_CONFIG, {
      ownerQQ: '100000001',
      allow: { groups: ['200000001'], private: ['100000001', '100000002'] },
      runtime: { allowComputerUse: true, computerUseAllowOwnerGroupAt: true },
      _meta: { dbPath: ':memory:', dataDir: os.tmpdir(), personaPath: '', configPath: '' },
    });
    const mem = new CognitiveMemoryEngine(':memory:');
    const sentPayloads = [];
    const onebot = new SafeOneBotHttpClient({
      config: cfg,
      paceMs: 0,
      wsActionCaller: async (action, params) => {
        sentPayloads.push({ action, params });
        return { handled: true, data: { message_id: 500 + sentPayloads.length } };
      },
    });
    const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, onebotHttp: onebot });

    // Path traversal blocked
    const bad1 = await gw.handleMcpSend({ chat_key: 'private:100000001', messages: 'hi', image_shot: '../secret.png' });
    assert.equal(bad1.ok, false);
    assert.equal(bad1.blockedBySecurity, true);

    // Non-owner DM blocked
    const bad2 = await gw.handleMcpSend({ chat_key: 'private:100000002', messages: 'hi', image_shot: shotName });
    assert.equal(bad2.ok, false);
    assert.equal(bad2.blockedBySecurity, true);

    // Owner DM succeeds with text + image
    const okDm = await gw.handleMcpSend({ chat_key: 'private:100000001', messages: '截图发你啦', image_shot: shotName });
    assert.equal(okDm.ok, true);
    assert.equal(okDm.sentImage, true);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[0].action, 'send_private_msg');
    assert.equal(sentPayloads[1].params.message[0].type, 'image');
    assert.equal(sentPayloads[1].params.message[0].data.path, shotFile);

    // Verify NTQQ PicElement conversion reads real PNG dimensions (2x3), md5, and all required 6.9.71 fields
    const info = readImageInfo(TINY_PNG, shotFile);
    assert.equal(info.picWidth, 2);
    assert.equal(info.picHeight, 3);
    assert.equal(info.picType, 1001);
    const elems = oneBotSegmentsToNtElements(sentPayloads[1].params.message);
    assert.equal(elems.length, 1);
    assert.equal(elems[0].elementType, 2);
    assert.equal(elems[0].picElement.picWidth, 2);
    assert.equal(elems[0].picElement.picHeight, 3);
    assert.equal(elems[0].picElement.md5HexStr, info.md5HexStr);
    assert.equal(elems[0].picElement.originImageMd5, info.md5HexStr);
    assert.equal(elems[0].picElement.storeID, 0);
    assert.equal(elems[0].picElement.isFlashPic, false);
    assert.equal(elems[0].picElement.thumbPath instanceof Map, true);
    assert.equal('import_rich_media_context' in elems[0].picElement, false);
    const picWithThumb = buildNtPicElementFromPath(`file://${shotFile}`, { thumbPaths: shotFile, thumbFileSize: TINY_PNG.length });
    assert.ok(picWithThumb);
    assert.equal(picWithThumb.picElement.thumbPath.get(720), path.resolve(shotFile));
    assert.equal(picWithThumb.picElement.thumbFileSize, TINY_PNG.length);

    gw.router.stopAll();
    mem.close();
  } finally {
    if (prevEnv === undefined) delete process.env.QQ_BOT_CUA_SHOTS_DIR;
    else process.env.QQ_BOT_CUA_SHOTS_DIR = prevEnv;
    fs.rmSync(tmpShots, { recursive: true, force: true });
  }
});
