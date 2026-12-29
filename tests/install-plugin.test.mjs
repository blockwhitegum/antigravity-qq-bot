import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROJECT_ROOT,
  SRC_CUA_DIR,
  SRC_PLUGIN_DIR,
  computeFileSha256,
  installComputerUsePlugin,
  installPlugins,
  validateCuaManifest,
} from '../scripts/install-plugin.mjs';

test('vendored plugins/computer-use/mcp_config.json uses normalized node command', () => {
  const mcpPath = path.join(PROJECT_ROOT, 'plugins', 'computer-use', 'mcp_config.json');
  const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  assert.equal(mcp?.mcpServers?.cua?.command, 'node');
  assert.deepEqual(mcp?.mcpServers?.cua?.args, ['${PLUGIN_ROOT}/server/cua-mcp.mjs']);
});

test('installComputerUsePlugin validates manifests and pins nodeBinary in target mcp_config.json', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-install-pin-'));
  const targetCuaDir = path.join(tmpRoot, 'computer-use');
  const fakeNodeBin = '/custom/homebrew/bin/node';

  try {
    const res = installComputerUsePlugin({
      srcCuaDir: SRC_CUA_DIR,
      targetCuaDir,
      nodeBin: fakeNodeBin,
      platform: 'linux', // skip native swiftc compilation while testing install & pin
    });

    assert.equal(res.installed, true);
    assert.equal(res.installDir, targetCuaDir);
    assert.equal(res.helperRebuilt, false);
    assert.equal(res.adoptedExisting, false);
    assert.equal(res.skippedPlatform, true);
    assert.equal(fs.existsSync(path.join(targetCuaDir, 'shots')), true);

    const validated = validateCuaManifest(targetCuaDir);
    assert.equal(validated.manifest.name, 'computer-use');
    assert.equal(validated.mcp.mcpServers.cua.command, fakeNodeBin);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Repeat installs leave the installed sidecar, hooks, MCP and native plugin unchanged', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-install-repeat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const targetPluginDir = path.join(dir, 'qq-agent');
  const targetCuaDir = path.join(dir, 'computer-use');
  const args = { targetPluginDir, targetCuaDir, platform: 'linux', nodeBin: process.execPath };
  installPlugins(args);
  const files = fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile());
  for (const file of files) fs.utimesSync(file, 100000, 100000);
  const agent = path.join(targetPluginDir, 'agents', 'qq-responder.md');
  fs.writeFileSync(agent, 'old');
  installPlugins(args);
  assert.equal(computeFileSha256(agent), computeFileSha256(path.join(SRC_PLUGIN_DIR, 'agents', 'qq-responder.md')));
  for (const file of files) {
    if (file !== agent) assert.equal(fs.statSync(file).mtimeMs, 100000000, path.relative(dir, file));
  }
});

test('installPlugins preserves existing shots/ and adopts existing MacCuaHelper with zero binary modification', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-install-adopt-'));
  const targetQqDir = path.join(tmpRoot, 'qq-agent');
  const targetCuaDir = path.join(tmpRoot, 'computer-use');
  const shotsDir = path.join(targetCuaDir, 'shots');
  const binDir = path.join(targetCuaDir, 'bin');
  const existingShot = path.join(shotsDir, 'shot-existing.jpg');
  const fakeHelperBin = path.join(binDir, 'MacCuaHelper');
  const stampPath = path.join(binDir, '.source-sha256');
  const fakeNodeBin = '/opt/homebrew/bin/node';

  fs.mkdirSync(shotsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(existingShot, 'existing-jpeg-bytes', 'utf8');
  fs.writeFileSync(fakeHelperBin, 'FAKE_EXISTING_MAC_CUA_HELPER_BINARY_v1', 'utf8');
  // Pin a distinct past mtime so any rewrite is immediately caught
  const pastTime = new Date(Date.now() - 120_000);
  fs.utimesSync(fakeHelperBin, pastTime, pastTime);
  const beforeStat = fs.statSync(fakeHelperBin);
  const beforeContent = fs.readFileSync(fakeHelperBin, 'utf8');

  try {
    const first = installPlugins({
      srcPluginDir: SRC_PLUGIN_DIR,
      targetPluginDir: targetQqDir,
      srcCuaDir: SRC_CUA_DIR,
      targetCuaDir,
      workspaceRoot: PROJECT_ROOT,
      nodeBin: fakeNodeBin,
    });

    assert.equal(first.ok, true);
    assert.equal(first.pluginName, 'qq-agent');
    assert.equal(first.computerUse.installed, true);
    assert.equal(first.computerUse.adoptedExisting, true);
    assert.equal(first.computerUse.helperRebuilt, false);
    assert.equal(first.computerUse.helperBinary, fakeHelperBin);

    // Existing screenshot untouched
    assert.equal(fs.existsSync(existingShot), true);
    assert.equal(fs.readFileSync(existingShot, 'utf8'), 'existing-jpeg-bytes');

    // Stamp written with exact Swift source hash
    const expectedHash = computeFileSha256(path.join(SRC_CUA_DIR, 'native', 'MacCuaHelper.swift'));
    assert.equal(fs.existsSync(stampPath), true);
    assert.equal(fs.readFileSync(stampPath, 'utf8').trim(), expectedHash);

    // Binary content and mtimeMs 0-byte untouched
    const afterStat = fs.statSync(fakeHelperBin);
    assert.equal(fs.readFileSync(fakeHelperBin, 'utf8'), beforeContent);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

    // Target mcp_config.json pinned to nodeBin
    const cuaMcp = JSON.parse(fs.readFileSync(path.join(targetCuaDir, 'mcp_config.json'), 'utf8'));
    assert.equal(cuaMcp.mcpServers.cua.command, fakeNodeBin);

    // Second run with matching stamp skips rebuild and reports adoptedExisting=false
    const second = installComputerUsePlugin({
      srcCuaDir: SRC_CUA_DIR,
      targetCuaDir,
      nodeBin: fakeNodeBin,
    });
    assert.equal(second.installed, true);
    assert.equal(second.adoptedExisting, false);
    assert.equal(second.helperRebuilt, false);
    assert.equal(fs.statSync(fakeHelperBin).mtimeMs, beforeStat.mtimeMs);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
