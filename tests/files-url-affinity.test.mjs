import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCleanSubprocessEnv, extractFileContent } from '../src/qq/file-parser.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { isPrivateIp, validatePublicUrl, extractHtmlReadableText, fetchReadableUrl } from '../src/qq/url-reader.mjs';
import { CognitiveMemoryEngine, computeAffinityStage } from '../src/memory/engine.mjs';
import { buildEpisodeFrame } from '../src/memory/prompt-packer.mjs';
import { ntRecordToOneBotEvent, MsgCache, UinUidMap } from '../src/qq/native-ntqq/onebot-converter.mjs';
import { parseOneBotMessage } from '../src/qq/text-utils.mjs';
import { SocialRouter } from '../src/qq/social-router.mjs';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';

function resolvePyBin() {
  const candidates = [
    path.join(os.homedir(), '.pyenv', 'shims', 'python3'),
    '/opt/homebrew/bin/python3',
    '/usr/bin/python3',
    'python3',
  ];
  for (const b of candidates) {
    if (b === 'python3' || fs.existsSync(b)) return b;
  }
  return 'python3';
}

test('extractFileContent parses TXT, MD, CSV, JSON, XLSX, and PDF cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-file-parser-'));
  try {
    // 1. TXT & MD & CSV
    const txtPath = path.join(tmpDir, 'notes.txt');
    fs.writeFileSync(txtPath, '周末出游备忘：周六出发，周日返回。\n记得带充电宝。', 'utf8');
    const txtRes = await extractFileContent(txtPath);
    assert.equal(txtRes.ok, true);
    assert.equal(txtRes.ext, '.txt');
    assert.match(txtRes.content, /周末出游备忘/);

    const mdPath = path.join(tmpDir, 'plan.md');
    fs.writeFileSync(mdPath, '# 出游日程\n- Day 1 植物园\n- Day 2 博物馆', 'utf8');
    const mdRes = await extractFileContent(mdPath);
    assert.equal(mdRes.ok, true);
    assert.match(mdRes.content, /植物园/);

    const csvPath = path.join(tmpDir, 'budget.csv');
    fs.writeFileSync(csvPath, '项目,金额\n机票,3200\n酒店,4800\n', 'utf8');
    const csvRes = await extractFileContent(csvPath);
    assert.equal(csvRes.ok, true);
    assert.match(csvRes.content, /机票,3200/);

    // 2. Real minimal XLSX created with Python stdlib zipfile
    const xlsxPath = path.join(tmpDir, 'sample.xlsx');
    const pyScript = `
import sys, zipfile
out = sys.argv[1]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('xl/workbook.xml', '''<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets><sheet name="行程表" sheetId="1" r:id="rId1"/></sheets>
      </workbook>''')
    z.writestr('xl/_rels/workbook.xml.rels', '''<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
      </Relationships>''')
    z.writestr('xl/sharedStrings.xml', '''<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <si><t>日期</t></si>
        <si><t>地点</t></si>
        <si><t>1月10日</t></si>
        <si><t>涩谷SKY</t></si>
      </sst>''')
    z.writestr('xl/worksheets/sheet1.xml', '''<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
          <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>
        </sheetData>
      </worksheet>''')
`;
    execFileSync(resolvePyBin(), ['-c', pyScript, xlsxPath], { timeout: 10_000 });
    const xlsxRes = await extractFileContent(xlsxPath);
    assert.equal(xlsxRes.ok, true, `xlsx parse failed: ${xlsxRes.error}`);
    assert.equal(xlsxRes.ext, '.xlsx');
    assert.match(xlsxRes.content, /行程表/);
    assert.match(xlsxRes.content, /涩谷SKY/);

    // 3. Minimal valid 1-page PDF containing ASCII text
    const pdfPath = path.join(tmpDir, 'sample.pdf');
    const objects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
      '4 0 obj\n<< /Length 49 >>\nstream\nBT /F1 18 Tf 20 80 Td (Tokyo Trip Guide 2026) Tj ET\nendstream\nendobj\n',
      '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    ];
    let pdfBuf = '%PDF-1.4\n';
    const offsets = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdfBuf, 'utf8'));
      pdfBuf += obj;
    }
    const xrefPos = Buffer.byteLength(pdfBuf, 'utf8');
    pdfBuf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i += 1) {
      pdfBuf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdfBuf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    fs.writeFileSync(pdfPath, pdfBuf, 'utf8');

    const pdfRes = await extractFileContent(pdfPath);
    assert.equal(pdfRes.ok, true, `pdf parse failed: ${pdfRes.error}`);
    assert.equal(pdfRes.ext, '.pdf');
    assert.match(pdfRes.content, /Tokyo Trip Guide 2026/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('URL reader blocks SSRF private targets and extracts readable HTML articles', async () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('192.168.1.10'), true);
  assert.equal(isPrivateIp('93.184.216.34'), false);

  const localRes = await fetchReadableUrl('http://127.0.0.1:3190/api/config');
  assert.equal(localRes.ok, false);
  assert.match(localRes.error, /Blocked/i);

  const metaRes = await fetchReadableUrl('http://169.254.169.254/latest/meta-data/');
  assert.equal(metaRes.ok, false);

  const fileProto = await validatePublicUrl('file:///etc/passwd');
  assert.equal(fileProto.ok, false);

  const html = `<!doctype html><html><head><title>美食攻略示例 - Demo</title>
    <meta name="description" content="周末探店拉面清单">
    <style>body{color:red}</style><script>alert(1)</script></head>
    <body><nav>导航栏</nav><article><h1>招牌拉面</h1><p>深夜也能吃到的豚骨拉面。</p></article></body></html>`;
  const extracted = extractHtmlReadableText(html);
  assert.equal(extracted.title, '美食攻略示例 - Demo');
  assert.match(extracted.text, /招牌拉面/);
  assert.doesNotMatch(extracted.text, /alert\(1\)/);

  const mocked = await fetchReadableUrl('https://example.org/guide', {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
  });
  assert.equal(mocked.ok, true);
  assert.equal(mocked.title, '美食攻略示例 - Demo');
  assert.match(mocked.content, /豚骨拉面/);
});

test('Affinity system clamps LLM deltas, computes stages, merges tags, and injects into PromptPacker', () => {
  assert.equal(computeAffinityStage(10), '疏离');
  assert.equal(computeAffinityStage(30), '熟悉');
  assert.equal(computeAffinityStage(55), '亲近');
  assert.equal(computeAffinityStage(75), '信赖');
  assert.equal(computeAffinityStage(92), '羁绊');

  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    // Ingest group message -> auto-touches affinity interaction
    mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: 'm1',
      userId: '100000001',
      senderName: 'OwnerUser',
      content: '今晚一起吃火锅吗',
    });

    const initial = mem.getAffinity('100000001');
    assert.ok(initial);
    assert.equal(initial.score, 50);
    assert.equal(initial.interactionCount, 1);

    // LLM delta > 5 is clamped to +5
    const upd1 = mem.updateAffinity({
      userId: '100000001',
      delta: 20,
      mood: '开心',
      relationLabel: '好友',
      reason: '约吃火锅',
      source: 'llm',
      tagsPatch: { likesHotpot: true },
    });
    assert.equal(upd1.ok, true);
    assert.equal(upd1.affinity.score, 55);
    assert.equal(upd1.deltaApplied, 5);
    assert.equal(upd1.affinity.tags.likesHotpot, true);

    // Manual setScore bypasses delta clamp and updates stage
    const upd2 = mem.updateAffinity({
      userId: '100000001',
      setScore: 86,
      reason: '初始好友设定',
      source: 'seed',
      tagsPatch: { closeFriend: true },
    });
    assert.equal(upd2.affinity.score, 86);
    assert.equal(upd2.affinity.stage, '羁绊');
    assert.equal(upd2.affinity.tags.likesHotpot, true);
    assert.equal(upd2.affinity.tags.closeFriend, true);

    const events = mem.listAffinityEvents('100000001', 10);
    assert.equal(events.length, 2);

    // Private DM frame injects Affinities AND SharedGroupContext
    const frame = buildEpisodeFrame({
      chatKey: 'private:100000001',
      personaText: '我是测试助手。',
      sharedGroupCore: '主群正在规划周末出游行程，今晚约吃火锅',
      affinities: mem.getAffinitiesForUsers(['100000001']),
      allowedDmUsers: ['100000001', '100000002'],
      recentMessages: [{ seq: 1, tsMs: Date.now(), msgId: 'dm1', userId: '100000001', senderName: 'OwnerUser', content: '在干嘛呢' }],
      triggerSummary: 'private_dm',
    });
    assert.match(frame.text, /Affinities:/);
    assert.match(frame.text, /OwnerUser\(u100000001\): 86\/100\(羁绊·好友\)/);
    assert.match(frame.text, /SharedGroupContext:/);
    assert.match(frame.text, /周末出游行程/);
    assert.match(frame.text, /dm_allowed=\[100000001,100000002\]/);
  } finally {
    mem.close();
  }
});

test('NTQQ converter and parseOneBotMessage preserve elementType=3 file metadata', () => {
  const msgCache = new MsgCache();
  const uinUidMap = new UinUidMap();
  const ntRecord = {
    msgId: '777777777777',
    msgSeq: '42',
    chatType: 2,
    peerUid: '200000001',
    senderUin: '100000002',
    senderUid: 'u_friend',
    sendNickName: 'FriendUser',
    msgTime: '1766330000',
    elements: [
      {
        elementType: 3,
        elementId: 'el_999',
        fileElement: {
          fileName: '周末出游预算.xlsx',
          fileSize: '42180',
          filePath: '/tmp/budget.xlsx',
          fileUuid: 'uuid-abc-123',
        },
      },
    ],
  };

  const obEvent = ntRecordToOneBotEvent(ntRecord, {
    selfUin: '900000001',
    msgCache,
    uinUidMap,
  });
  assert.ok(obEvent);
  assert.equal(obEvent.message[0].type, 'file');
  assert.equal(obEvent.message[0].data.name, '周末出游预算.xlsx');
  assert.equal(obEvent.message[0].data.fileUuid, 'uuid-abc-123');
  assert.equal(obEvent.message[0].data.ntMsgId, '777777777777');

  const parsed = parseOneBotMessage(obEvent, '900000001');
  assert.match(parsed.content, /\[文件:周末出游预算\.xlsx\]/);
  assert.equal(parsed.media.length, 1);
  assert.equal(parsed.media[0].type, 'file');
  assert.equal(parsed.media[0].name, '周末出游预算.xlsx');
  assert.equal(parsed.media[0].fileUuid, 'uuid-abc-123');
  assert.equal(parsed.media[0].elementId, 'el_999');
});

test('SocialRouter checkProactiveChats can proactively DM allowlisted private user via cross-group activity', async () => {
  const mem = new CognitiveMemoryEngine(':memory:');
  const midday = new Date('2026-12-21T15:00:00+08:00').getTime();
  // Group had a recent human message 10 minutes ago, while private:100000001 has zero DM history
  mem.ingestMessage({
    chatKey: 'group:200000001',
    msgId: 'g1',
    userId: '100000001',
    senderName: 'OwnerUser',
    content: '今天上班好累啊',
    tsMs: midday - 10 * 60_000,
  });

  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: ['100000001'] },
    allowAllWhenEmpty: false,
    social: {
      proactiveEnabled: true,
      proactiveIdleMinutes: 5,
      proactiveCooldownMinutes: 15,
      proactiveQuietHours: [0, 8],
      rateLimit: { maxWakesPerHour: 60, minWakeIntervalMs: 5 },
    },
  });

  const wakes = [];
  const router = new SocialRouter({
    config: cfg,
    memoryEngine: mem,
    rng: () => 0.05,
    onWake: async (chatKey, ctx) => {
      wakes.push({ chatKey, reasons: ctx.reasons });
    },
  });

  await router.checkProactiveChats(midday);
  const dmWake = wakes.find((w) => w.chatKey === 'private:100000001');
  assert.ok(dmWake, 'Expected proactive wake for allowlisted private:100000001');
  assert.equal(dmWake.reasons.includes('proactive_checkin'), true);

  router.stopAll();
  mem.close();
});

test('ingestMessage deduplicates true echoes but never drops recycled msg_ids with different content/time', () => {
  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    const oldTs = Date.now() - 86_400_000 * 10; // 10 days ago
    const r1 = mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: '100004',
      userId: '100000002',
      senderName: 'FriendUser',
      content: '十天前的老消息',
      tsMs: oldTs,
    });
    assert.equal(r1.deduplicated, false);

    // True duplicate within 5 minutes (same sender + same content)
    const rDup = mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: '100004',
      userId: '100000002',
      senderName: 'FriendUser',
      content: '十天前的老消息',
      tsMs: oldTs + 5_000,
    });
    assert.equal(rDup.deduplicated, true);
    assert.equal(rDup.seq, r1.seq);

    // Recycled msg_id from a worker restart with new content & current timestamp must NOT be dropped!
    const rNew = mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: '100004',
      userId: '100000001',
      senderName: 'OwnerUser',
      content: '@ME 你看看这个文件',
      tsMs: Date.now(),
    });
    assert.equal(rNew.deduplicated, false);
    assert.ok(rNew.seq > r1.seq);

    const latest = mem.getMessageByMsgId('group:200000001', '100004');
    assert.equal(latest.content, '@ME 你看看这个文件');
  } finally {
    mem.close();
  }
});

test('extractFileContent query searches all rows past 150-row cap in large XLSX spreadsheets', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-xlsx-query-'));
  try {
    const xlsxPath = path.join(tmpDir, 'exam-200rows.xlsx');
    const pyScript = `
import sys, zipfile
out = sys.argv[1]
rows = ['<row r="1"><c r="A1" t="inlineStr"><is><t>考试时间</t></is></c><c r="B1" t="inlineStr"><is><t>课程</t></is></c><c r="C1" t="inlineStr"><is><t>班级</t></is></c></row>']
for i in range(2, 202):
    if i == 185:
        rows.append(f'<row r="{i}"><c r="A{i}" t="inlineStr"><is><t>第10周周二</t></is></c><c r="B{i}" t="inlineStr"><is><t>数据结构</t></is></c><c r="C{i}" t="inlineStr"><is><t>示例一班</t></is></c></row>')
    else:
        rows.append(f'<row r="{i}"><c r="A{i}" t="inlineStr"><is><t>第18周</t></is></c><c r="B{i}" t="inlineStr"><is><t>课程{i}</t></is></c><c r="C{i}" t="inlineStr"><is><t>其他班级{i}</t></is></c></row>')
sheet_xml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + ''.join(rows) + '</sheetData></worksheet>'
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="考试表" sheetId="1" r:id="rId1"/></sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
    z.writestr('xl/worksheets/sheet1.xml', sheet_xml)
`;
    execFileSync(resolvePyBin(), ['-c', pyScript, xlsxPath], { timeout: 10_000 });
    const filtered = await extractFileContent(xlsxPath, { query: '示例一班' });
    assert.equal(filtered.ok, true);
    assert.match(filtered.content, /考试时间 \| 课程 \| 班级/);
    assert.match(filtered.content, /第10周周二 \| 数据结构 \| 示例一班/);
    assert.equal(filtered.meta.matchedRows, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractFileContent strips poisoned DYLD_INSERT_LIBRARIES before spawning Python/system tools', () => {
  const clean = buildCleanSubprocessEnv({
    PATH: '/usr/bin:/bin',
    DYLD_INSERT_LIBRARIES: '/tmp/fake_arm64_libqq_magic.dylib',
    DYLD_LIBRARY_PATH: '/Applications/QQ.app/Contents/Resources/app',
    DYLD_FRAMEWORK_PATH: '/Applications/QQ.app/Contents/Resources/app',
    NATIVE_NTQQ_CONFIG: '{"secret":1}',
    HOME: os.homedir(),
  });
  assert.equal('DYLD_INSERT_LIBRARIES' in clean, false);
  assert.equal('DYLD_LIBRARY_PATH' in clean, false);
  assert.equal('DYLD_FRAMEWORK_PATH' in clean, false);
  assert.equal('NATIVE_NTQQ_CONFIG' in clean, false);
  assert.equal(clean.PATH, '/usr/bin:/bin');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-xlsx-dyld-'));
  const prevDyld = process.env.DYLD_INSERT_LIBRARIES;
  try {
    const xlsxPath = path.join(tmpDir, 'dyld-test.xlsx');
    const pyScript = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
    z.writestr('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>DYLD隔离验证通过</t></is></c></row></sheetData></worksheet>')
`;
    execFileSync(resolvePyBin(), ['-c', pyScript, xlsxPath], { timeout: 10_000, env: buildCleanSubprocessEnv() });
    // Poison current process env just like NTQQ worker.mjs does!
    process.env.DYLD_INSERT_LIBRARIES = '/nonexistent/arm64_only_libqq_magic.dylib';
    const res = extractFileContent(xlsxPath);
    assert.equal(res.ok, true, `Expected DYLD-safe XLSX parse to succeed, got: ${res.error}`);
    assert.match(res.content, /DYLD隔离验证通过/);
  } finally {
    if (prevDyld === undefined) delete process.env.DYLD_INSERT_LIBRARIES;
    else process.env.DYLD_INSERT_LIBRARIES = prevDyld;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cross-chat DM bridge respects shared-group membership, injects SharedGroupFiles, and parses group XLSX without leaking localPath', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cross-chat-'));
  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    const xlsxPath = path.join(tmpDir, 'exam.xlsx');
    const pyScript = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="安排" sheetId="1" r:id="rId1"/></sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
    z.writestr('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>时间</t></is></c><c r="B1" t="inlineStr"><is><t>科目</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>第10周周一</t></is></c><c r="B2" t="inlineStr"><is><t>高等数学</t></is></c></row></sheetData></worksheet>')
`;
    execFileSync(resolvePyBin(), ['-c', pyScript, xlsxPath], { timeout: 10_000, env: buildCleanSubprocessEnv() });

    // Group 200000001 has both Owner (100000001) and FriendUser (100000002) + file
    mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: '7000000000000000001',
      userId: '100000002',
      senderName: 'FriendUser',
      content: '[文件:示例课程表.xlsx]',
      media: [{ type: 'file', name: '示例课程表.xlsx', fileSize: 1024, localPath: xlsxPath }],
    });
    mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: '7000000000000000002',
      userId: '100000001',
      senderName: 'OwnerUser',
      content: '收到啦',
    });
    // Group 222222222 has ONLY Owner, NOT FriendUser
    mem.ingestMessage({
      chatKey: 'group:222222222',
      msgId: '9001',
      userId: '100000001',
      senderName: 'OwnerUser',
      content: '私密测试群消息',
    });
    mem.upsertFact({
      scope: 'group:222222222',
      entityId: 'group:222222222',
      kind: 'fact',
      content: '只有管理员知道的秘密计划',
      salience: 0.9,
    });

    const ownerGroups = mem.resolveSharedGroupsForUser('100000001', ['200000001', '222222222'], { ownerQQ: '100000001' });
    assert.deepEqual(ownerGroups.sort(), ['group:200000001', 'group:222222222']);

    const friendGroups = mem.resolveSharedGroupsForUser('100000002', ['200000001', '222222222'], { ownerQQ: '100000001' });
    assert.deepEqual(friendGroups, ['group:200000001']);

    // FriendUser recall must NOT see group:222222222 facts
    const friendRec = mem.recall({
      chatKey: 'private:100000002',
      extraScopes: friendGroups,
      query: '秘密计划',
      includeRawMessages: true,
    });
    assert.equal(friendRec.facts.some((f) => /秘密计划/.test(f.content)), false);

    // Frame includes shared_groups, SharedGroupContext(group:...), and SharedGroupFiles
    const filesIdx = mem.getRecentMediaIndex(friendGroups, { types: ['file'], limit: 5 });
    const frame = buildEpisodeFrame({
      chatKey: 'private:100000001',
      personaText: '我是测试助手',
      sharedGroups: ['group:200000001'],
      sharedGroupCores: [{ chatKey: 'group:200000001', content: '主群周末出游计划' }],
      sharedGroupFiles: filesIdx,
      recentMessages: [{ seq: 1, tsMs: Date.now(), msgId: 'dm1', userId: '100000001', senderName: 'OwnerUser', content: '帮我看看群里那个表' }],
    });
    assert.match(frame.text, /shared_groups=\[group:200000001\]/);
    assert.match(frame.text, /SharedGroupContext\(group:200000001\):/);
    assert.match(frame.text, /SharedGroupFiles:/);
    assert.match(frame.text, /m:7000000000000000001/);

    // Gateway handleMcpFile from DM resolves group file, parses locally in Gateway, and strips localPath
    const cfg = deepMerge(DEFAULT_CONFIG, {
      ownerQQ: '100000001',
      allow: { groups: ['200000001'], private: ['100000001'] },
      _meta: { dbPath: ':memory:', dataDir: tmpDir, personaPath: '', configPath: '' },
    });
    const gw = new QqBotGateway({ config: cfg, memoryEngine: mem });
    const parsed = await gw.handleMcpFile({
      chat_key: 'private:100000001',
      msg_id: '7000000000000000001',
      query: '高等数学',
    });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.sourceChatKey, 'group:200000001');
    assert.match(parsed.content, /高等数学/);
    assert.equal('localPath' in parsed, false);
    gw.router.stopAll();
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
