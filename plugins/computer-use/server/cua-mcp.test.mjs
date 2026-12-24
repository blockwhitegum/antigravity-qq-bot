import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCuaMcpServer, formatCompactAxTree, pruneOldShots } from './cua-mcp.mjs';

test('formatCompactAxTree produces compact indented lines with refs and coordinates', () => {
  const txt = formatCompactAxTree({
    ok: true,
    app: 'Calculator',
    bundleId: 'com.apple.calculator',
    pid: 123,
    windowTitle: '计算器',
    nodeCount: 2,
    truncated: false,
    nodes: [
      { ref: 'e1', role: 'AXButton', depth: 1, title: '7', frame: { x: 100, y: 200, w: 50, h: 40 }, actions: ['AXPress'] },
      { ref: 'e2', role: 'AXStaticText', depth: 1, value: '123', focused: true },
    ],
  });
  assert.match(txt, /App: Calculator/);
  assert.match(txt, /e1 \[Button\] "7" \(100,200 50x40\) act=Press/);
  assert.match(txt, /e2 \[StaticText\] val="123" \*focused/);
});

test('createCuaMcpServer exposes 8 tools and returns multimodal screenshot with safe shot_id', async () => {
  const tmpShots = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-mcp-shots-'));
  const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
  const fakeBridge = {
    async call(method, params) {
      if (method === 'status') return { ok: true, permissions: { accessibility: true, screenRecording: true } };
      if (method === 'screenshot') {
        fs.writeFileSync(params.out_path, Buffer.from(fakeJpgB64, 'base64'));
        return { ok: true, target: 'Main Display', width: 1280, height: 800, bytes: 6, mimeType: 'image/jpeg', base64: fakeJpgB64 };
      }
      return { ok: true, method, params };
    },
    close() {},
  };

  try {
    const { server } = createCuaMcpServer({ bridge: fakeBridge, shotsDir: tmpShots });
    const tools = server.listToolsPayload();
    assert.equal(tools.length, 8);

    const shotResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'cua_screenshot', arguments: {} },
    });
    assert.equal(shotResp.result.isError, false);
    assert.equal(shotResp.result.content.length, 2);
    const meta = JSON.parse(shotResp.result.content[0].text);
    assert.equal(meta.ok, true);
    assert.match(meta.shot_id, /^shot-\d+-[0-9a-f]+\.jpg$/);
    assert.equal(shotResp.result.content[1].type, 'image');
    assert.equal(fs.existsSync(path.join(tmpShots, meta.shot_id)), true);

    // Pruning keeps newest files only
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(tmpShots, `shot-1000${i}-aa.jpg`), 'x');
    }
    pruneOldShots(tmpShots, 3);
    assert.equal(fs.readdirSync(tmpShots).length, 3);
  } finally {
    fs.rmSync(tmpShots, { recursive: true, force: true });
  }
});

test('cua_app(open_qq_file) calls Gateway /api/mcp/open-file, cua_ax_tree exposes window_id, and screenshot forwards lock state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-open-qq-file-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ control: { host: '127.0.0.1', port: 3190 }, memory: { dbPath: 'data/memory.db' } }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'gateway-endpoint.json'), JSON.stringify({ host: '127.0.0.1', port: 39190 }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'control-token'), 'mock_ctrl_tok_987654\n', 'utf8');

  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, opened: true, msgId: 'm100', fileName: '期末考试安排.xlsx', app: 'Microsoft Excel' };
      },
    };
  };

  const fakeBridge = {
    async call(method) {
      if (method === 'screenshot') {
        return { ok: false, screenLocked: true, displayAsleep: true, error: 'macOS is locked' };
      }
      return { ok: true };
    },
    close() {},
  };

  try {
    const { server } = createCuaMcpServer({
      bridge: fakeBridge,
      shotsDir: path.join(tmpDir, 'shots'),
      gatewayConfigPath: cfgPath,
      fetchImpl: fakeFetch,
    });

    const axTool = server.listToolsPayload().find((t) => t.name === 'cua_ax_tree');
    assert.equal(axTool?.inputSchema?.properties?.window_id?.type, 'integer');

    const openResp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'cua_app',
        arguments: {
          action: 'open_qq_file',
          chat_key: 'private:100000001',
          msg_id: 'm100',
          app: 'Microsoft Excel',
        },
      },
    });
    const openJson = JSON.parse(openResp.result.content[0].text);
    assert.equal(openJson.ok, true);
    assert.equal(openJson.fileName, '期末考试安排.xlsx');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'http://127.0.0.1:39190/api/mcp/open-file');
    assert.equal(fetchCalls[0].init.headers['x-qq-control-token'], 'mock_ctrl_tok_987654');
    assert.deepEqual(JSON.parse(fetchCalls[0].init.body), {
      chat_key: 'private:100000001',
      msg_id: 'm100',
      index: 0,
      app: 'Microsoft Excel',
    });

    const lockShot = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'cua_screenshot', arguments: {} },
    });
    const lockJson = JSON.parse(lockShot.result.content[0].text);
    assert.equal(lockJson.ok, false);
    assert.equal(lockJson.screenLocked, true);
    assert.equal(lockJson.displayAsleep, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
