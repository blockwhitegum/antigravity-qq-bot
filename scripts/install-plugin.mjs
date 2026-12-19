#!/usr/bin/env node
// Installs / syncs the Antigravity Global Plugin (`qq-agent`) into
// `~/.gemini/config/plugins/qq-agent/` pointing cleanly to the workspace engine.
// Never touches `~/.gemini/config/config.json` (enable via Antigravity UI).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SRC_PLUGIN_DIR = path.join(PROJECT_ROOT, 'plugin');
const TARGET_PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'qq-agent');

function copyRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function writeWrapper(targetPath, moduleAbsPath, extraSetup = '') {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const modUrl = pathToFileURL(moduleAbsPath).href;
  const content = [
    `#!/usr/bin/env node`,
    `// Auto-generated launcher linking Antigravity plugin -> workspace engine`,
    `process.env.QQ_BOT_CONFIG = process.env.QQ_BOT_CONFIG || ${JSON.stringify(path.join(PROJECT_ROOT, 'config.json'))};`,
    extraSetup,
    `await import(${JSON.stringify(modUrl)});`,
    ``,
  ].filter(Boolean).join('\n');
  fs.writeFileSync(targetPath, content, 'utf8');
}

function validateManifest(pluginDir) {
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

copyRecursive(SRC_PLUGIN_DIR, TARGET_PLUGIN_DIR);

// Thin launchers delegating directly to the workspace source modules
writeWrapper(
  path.join(TARGET_PLUGIN_DIR, 'scripts', 'run-mcp.mjs'),
  path.join(PROJECT_ROOT, 'src', 'mcp', 'server.mjs')
);
writeWrapper(
  path.join(TARGET_PLUGIN_DIR, 'scripts', 'run-pre-tool-guard.mjs'),
  path.join(PROJECT_ROOT, 'src', 'hooks', 'pre-tool-guard.mjs')
);
writeWrapper(
  path.join(TARGET_PLUGIN_DIR, 'sidecars', 'qq-gateway', 'run-gateway.mjs'),
  path.join(PROJECT_ROOT, 'src', 'gateway', 'cli.mjs'),
  `if (process.argv.length <= 2) process.argv.push('start');`
);

const validated = validateManifest(TARGET_PLUGIN_DIR);
console.log(JSON.stringify({
  ok: true,
  pluginName: validated.manifest.name,
  installDir: TARGET_PLUGIN_DIR,
  workspaceRoot: PROJECT_ROOT,
  components: {
    mcpServers: Object.keys(validated.mcp.mcpServers),
    sidecars: ['qq-agent/qq-gateway'],
    agents: ['qq-responder', 'qq-consolidator'],
    skills: ['qq-bot-ops'],
    hooks: Object.keys(validated.hooks),
  },
}, null, 2));
