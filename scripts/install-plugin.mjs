#!/usr/bin/env node
// Installs / syncs the Antigravity Global Plugins (`qq-agent` and `computer-use`)
// into `~/.gemini/config/plugins/{qq-agent,computer-use}/`.
// Never touches `~/.gemini/config/config.json` (enable via Antigravity UI).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const SRC_PLUGIN_DIR = path.join(PROJECT_ROOT, 'plugin');
export const TARGET_PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'qq-agent');
export const SRC_CUA_DIR = path.join(PROJECT_ROOT, 'plugins', 'computer-use');
export const TARGET_CUA_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'computer-use');

export const CUA_COPY_EXCLUDES = new Set(['shots', 'bin', '.DS_Store']);

export function copyRecursive(src, dst, { excludeNames = new Set() } = {}) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excludeNames.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, dstPath, { excludeNames });
    } else {
      const mode = fs.statSync(srcPath).mode & 0o777;
      if (fs.existsSync(dstPath) && fs.readFileSync(srcPath).equals(fs.readFileSync(dstPath))) {
        if ((fs.statSync(dstPath).mode & 0o777) !== mode && process.platform !== 'win32') fs.chmodSync(dstPath, mode);
        continue;
      }
      const temp = dstPath + '.tmp-' + crypto.randomUUID();
      try {
        fs.copyFileSync(srcPath, temp, fs.constants.COPYFILE_EXCL);
        try { fs.chmodSync(temp, mode); } catch {}
        fs.renameSync(temp, dstPath);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  }
}

export function resolveNodeBinary() {
  if (process.platform === 'darwin' && process.execPath.includes('/Cellar/node/') && fs.existsSync('/opt/homebrew/bin/node')) {
    return '/opt/homebrew/bin/node';
  }
  return process.execPath || 'node';
}

export function pinNodeBinaryInInstalledPlugin(pluginDir, nodeBin) {
  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  if (mcp?.mcpServers?.['qq-hub']?.command === 'node') {
    mcp.mcpServers['qq-hub'].command = nodeBin;
    fs.writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + '\n', 'utf8');
  }

  const hooksPath = path.join(pluginDir, 'hooks.json');
  const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  for (const group of Object.values(hooks || {})) {
    for (const matcher of group?.PreToolUse || []) {
      for (const hook of matcher?.hooks || []) {
        if (typeof hook?.command === 'string' && hook.command.startsWith('node ')) {
          const cmdBin = /\s/.test(nodeBin) ? JSON.stringify(nodeBin) : nodeBin;
          hook.command = `${cmdBin} ${hook.command.slice('node '.length)}`;
        }
      }
    }
  }
  fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2) + '\n', 'utf8');

  const sidecarPath = path.join(pluginDir, 'sidecars', 'qq-gateway', 'sidecar.json');
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
  if (sidecar?.command === 'node') {
    sidecar.command = nodeBin;
    fs.writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2) + '\n', 'utf8');
  }
}

export function pinNodeBinaryInCuaPlugin(targetCuaDir, nodeBin, workspaceRoot = PROJECT_ROOT) {
  const mcpPath = path.join(targetCuaDir, 'mcp_config.json');
  const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  let changed = false;
  if (mcp?.mcpServers?.cua) {
    if (mcp.mcpServers.cua.command === 'node') {
      mcp.mcpServers.cua.command = nodeBin;
      changed = true;
    }
    const existingEnv = (mcp.mcpServers.cua.env && typeof mcp.mcpServers.cua.env === 'object')
      ? mcp.mcpServers.cua.env
      : {};
    const cfgPath = path.join(workspaceRoot, 'config.json');
    if (existingEnv.QQ_BOT_CONFIG !== cfgPath) {
      mcp.mcpServers.cua.env = { ...existingEnv, QQ_BOT_CONFIG: cfgPath };
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + '\n', 'utf8');
  }
}

export function writeWrapper(targetPath, moduleAbsPath, extraSetup = '', workspaceRoot = PROJECT_ROOT) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const modUrl = pathToFileURL(moduleAbsPath).href;
  const content = [
    `#!/usr/bin/env node`,
    `// Auto-generated launcher linking Antigravity plugin -> workspace engine`,
    `process.env.QQ_BOT_CONFIG = process.env.QQ_BOT_CONFIG || ${JSON.stringify(path.join(workspaceRoot, 'config.json'))};`,
    `process.argv[1] = ${JSON.stringify(moduleAbsPath)};`,
    extraSetup,
    `await import(${JSON.stringify(modUrl)});`,
    ``,
  ].filter(Boolean).join('\n');
  fs.writeFileSync(targetPath, content, 'utf8');
  try { fs.chmodSync(targetPath, 0o755); } catch {}
}

export function validateManifest(pluginDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  const sidecar = JSON.parse(fs.readFileSync(path.join(pluginDir, 'sidecars', 'qq-gateway', 'sidecar.json'), 'utf8'));

  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name)) {
    throw new Error(`Invalid plugin name: ${manifest.name}`);
  }
  if (!mcp?.mcpServers?.['qq-hub']) throw new Error('Missing qq-hub MCP server');
  if (!hooks?.['qq-sandbox-guard']?.PreToolUse) throw new Error('Missing PreToolUse security hook');
  if (!sidecar?.command || !sidecar?.agent_permissions) throw new Error('Invalid sidecar.json');
  return { manifest, mcp, hooks, sidecar };
}

export function validateCuaManifest(targetCuaDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(targetCuaDir, 'plugin.json'), 'utf8'));
  const mcp = JSON.parse(fs.readFileSync(path.join(targetCuaDir, 'mcp_config.json'), 'utf8'));

  if (manifest.name !== 'computer-use') {
    throw new Error(`Invalid computer-use plugin name: ${manifest.name}`);
  }
  if (!mcp?.mcpServers?.cua) {
    throw new Error('Missing cua MCP server in computer-use mcp_config.json');
  }
  const requiredFiles = [
    path.join('agents', 'computer-use.md'),
    path.join('skills', 'computer-use', 'SKILL.md'),
    path.join('server', 'cua-mcp.mjs'),
  ];
  for (const rel of requiredFiles) {
    const abs = path.join(targetCuaDir, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required computer-use file: ${rel}`);
    }
  }
  return { manifest, mcp };
}

export function computeFileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function ensureCuaHelperBinary(
  srcCuaDir,
  targetCuaDir,
  { forceRebuild = false, platform = process.platform } = {}
) {
  const swiftSrc = path.join(srcCuaDir, 'native', 'MacCuaHelper.swift');
  const srcHash = computeFileSha256(swiftSrc);
  const binDir = path.join(targetCuaDir, 'bin');
  const binPath = path.join(binDir, 'MacCuaHelper');
  const stampPath = path.join(binDir, '.source-sha256');

  const binExists = fs.existsSync(binPath);
  const stampExists = fs.existsSync(stampPath);

  // First-migration zero-touch rule: adopt pre-existing binary without modifying it
  if (binExists && !stampExists && !forceRebuild) {
    fs.writeFileSync(stampPath, `${srcHash}\n`, 'utf8');
    return { helperBinary: binPath, helperRebuilt: false, adoptedExisting: true };
  }

  if (binExists && stampExists && !forceRebuild) {
    const readStamp = fs.readFileSync(stampPath, 'utf8').trim();
    if (readStamp === srcHash) {
      return { helperBinary: binPath, helperRebuilt: false, adoptedExisting: false };
    }
  }

  if (platform !== 'darwin') {
    return {
      helperBinary: binPath,
      helperRebuilt: false,
      adoptedExisting: false,
      skippedPlatform: true,
    };
  }

  fs.mkdirSync(binDir, { recursive: true });
  const buildScript = path.join(srcCuaDir, 'native', 'build.sh');
  execFileSync('/bin/bash', [buildScript], {
    cwd: srcCuaDir,
    env: { ...process.env, CUA_BIN_DIR: binDir },
    stdio: 'pipe',
  });
  fs.writeFileSync(stampPath, `${srcHash}\n`, 'utf8');
  return { helperBinary: binPath, helperRebuilt: true, adoptedExisting: false };
}

// Pin paths and validate away from the live plugin directory. Re-running
// the installer should never rewrite an unchanged watcher or launcher.
function syncPreparedPlugin(destination, prepare) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-plugin-'));
  try {
    const result = prepare(stage);
    copyRecursive(stage, destination);
    return result;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function installQqAgentPlugin({
  srcPluginDir = SRC_PLUGIN_DIR,
  targetPluginDir = TARGET_PLUGIN_DIR,
  workspaceRoot = PROJECT_ROOT,
  nodeBin = resolveNodeBinary(),
} = {}) {
  const validated = syncPreparedPlugin(targetPluginDir, (stage) => {
    copyRecursive(srcPluginDir, stage, { excludeNames: new Set(['.DS_Store']) });
    pinNodeBinaryInInstalledPlugin(stage, nodeBin);

    // Thin launchers delegating directly to the workspace source modules
    writeWrapper(
      path.join(stage, 'scripts', 'run-mcp.mjs'),
      path.join(workspaceRoot, 'src', 'mcp', 'server.mjs'),
      '',
      workspaceRoot
    );
    writeWrapper(
      path.join(stage, 'scripts', 'run-pre-tool-guard.mjs'),
      path.join(workspaceRoot, 'src', 'hooks', 'pre-tool-guard.mjs'),
      '',
      workspaceRoot
    );
    writeWrapper(
      path.join(stage, 'sidecars', 'qq-gateway', 'run-gateway.mjs'),
      path.join(workspaceRoot, 'src', 'gateway', 'cli.mjs'),
      `if (process.argv.length <= 2) process.argv.push('start');`,
      workspaceRoot
    );

    return validateManifest(stage);
  });
  return {
    pluginName: validated.manifest.name,
    installDir: targetPluginDir,
    components: {
      mcpServers: Object.keys(validated.mcp.mcpServers),
      sidecars: ['qq-agent/qq-gateway'],
      agents: ['qq-responder', 'qq-consolidator'],
      skills: ['qq-bot-ops'],
      hooks: Object.keys(validated.hooks),
    },
  };
}

export function installComputerUsePlugin({
  srcCuaDir = SRC_CUA_DIR,
  targetCuaDir = TARGET_CUA_DIR,
  workspaceRoot = PROJECT_ROOT,
  nodeBin = resolveNodeBinary(),
  forceRebuild = false,
  platform = process.platform,
} = {}) {
  // Never rm -rf targetCuaDir; overwrite source files only and preserve bin/ & shots/
  syncPreparedPlugin(targetCuaDir, (stage) => {
    copyRecursive(srcCuaDir, stage, { excludeNames: CUA_COPY_EXCLUDES });
    pinNodeBinaryInCuaPlugin(stage, nodeBin, workspaceRoot);
    validateCuaManifest(stage);
  });
  fs.mkdirSync(path.join(targetCuaDir, 'shots'), { recursive: true });
  const helperInfo = ensureCuaHelperBinary(srcCuaDir, targetCuaDir, { forceRebuild, platform });
  validateCuaManifest(targetCuaDir);

  return {
    installed: true,
    installDir: targetCuaDir,
    helperBinary: helperInfo.helperBinary,
    helperRebuilt: helperInfo.helperRebuilt,
    adoptedExisting: Boolean(helperInfo.adoptedExisting),
    ...(helperInfo.skippedPlatform ? { skippedPlatform: true } : {}),
  };
}

export function installPlugins({
  qqOnly = false,
  cuaOnly = false,
  rebuildCua = false,
  srcPluginDir = SRC_PLUGIN_DIR,
  targetPluginDir = TARGET_PLUGIN_DIR,
  srcCuaDir = SRC_CUA_DIR,
  targetCuaDir = TARGET_CUA_DIR,
  workspaceRoot = PROJECT_ROOT,
  nodeBin = resolveNodeBinary(),
  platform = process.platform,
} = {}) {
  if (qqOnly && cuaOnly) {
    throw new Error('Cannot combine --qq-only and --cua-only');
  }

  const installQq = !cuaOnly;
  const installCua = !qqOnly;

  const result = {
    ok: true,
    workspaceRoot,
    nodeBinary: nodeBin,
  };

  if (installQq) {
    const qqResult = installQqAgentPlugin({
      srcPluginDir,
      targetPluginDir,
      workspaceRoot,
      nodeBin,
    });
    result.pluginName = qqResult.pluginName;
    result.installDir = qqResult.installDir;
    result.components = qqResult.components;
  }

  if (installCua) {
    result.computerUse = installComputerUsePlugin({
      srcCuaDir,
      targetCuaDir,
      workspaceRoot,
      nodeBin,
      forceRebuild: rebuildCua,
      platform,
    });
  } else {
    result.computerUse = {
      installed: false,
      installDir: targetCuaDir,
      helperBinary: path.join(targetCuaDir, 'bin', 'MacCuaHelper'),
      helperRebuilt: false,
      adoptedExisting: false,
    };
  }

  return result;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const args = new Set(argv);
  return {
    qqOnly: args.has('--qq-only'),
    cuaOnly: args.has('--cua-only'),
    rebuildCua: args.has('--rebuild-cua'),
  };
}

if (fileURLToPath(import.meta.url) === path.resolve(process.argv[1] || '')) {
  const opts = parseCliArgs(process.argv.slice(2));
  const summary = installPlugins(opts);
  console.log(JSON.stringify(summary, null, 2));
}
