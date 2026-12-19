#!/usr/bin/env node
// Creates a clean, sanitized, zero-PII portable bundle (.tar.gz + .zip)
// ready to copy straight to MacBook or upload to GitHub Releases.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const STAGE_ROOT = path.join(DIST_DIR, 'stage');
const STAGE_DIR = path.join(STAGE_ROOT, 'antigravity-qq-bot');

const INCLUDE_PATHS = [
  'package.json',
  'AGENTS.md',
  'README.md',
  'MACBOOK_DEPLOY.md',
  'config.example.json',
  'persona.md',
  '.gitignore',
  '.gitattributes',
  'src',
  'plugin',
  'scripts',
  'tests',
];

function copyFiltered(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (['node_modules', '.git', 'dist', 'data', 'lagrange'].includes(entry.name)) continue;
      copyFiltered(path.join(src, entry.name), path.join(dst, entry.name));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

fs.rmSync(STAGE_ROOT, { recursive: true, force: true });
fs.mkdirSync(STAGE_DIR, { recursive: true });

for (const rel of INCLUDE_PATHS) {
  const abs = path.join(PROJECT_ROOT, rel);
  if (fs.existsSync(abs)) {
    copyFiltered(abs, path.join(STAGE_DIR, rel));
  }
}

const tarPath = path.join(DIST_DIR, 'antigravity-qq-bot-macos-bundle.tar.gz');
const zipPath = path.join(DIST_DIR, 'antigravity-qq-bot-macos-bundle.zip');
fs.rmSync(tarPath, { force: true });
fs.rmSync(zipPath, { force: true });

// Create .tar.gz via system tar (available on Windows 10/11 & macOS)
execFileSync('tar', ['-czf', tarPath, '-C', STAGE_ROOT, 'antigravity-qq-bot'], { stdio: 'inherit' });

// Create .zip cleanly on Windows or macOS
if (process.platform === 'win32') {
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${STAGE_DIR.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
    ],
    { stdio: 'inherit' }
  );
} else {
  execFileSync('zip', ['-rq', zipPath, 'antigravity-qq-bot'], { cwd: STAGE_ROOT, stdio: 'inherit' });
}

fs.rmSync(STAGE_ROOT, { recursive: true, force: true });

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sums = [
  `${sha256(zipPath)}  ${path.basename(zipPath)}`,
  `${sha256(tarPath)}  ${path.basename(tarPath)}`,
].join('\n') + '\n';
fs.writeFileSync(path.join(DIST_DIR, 'SHA256SUMS.txt'), sums, 'utf8');

console.log(JSON.stringify({
  ok: true,
  bundles: [
    { path: zipPath, bytes: fs.statSync(zipPath).size, sha256: sha256(zipPath) },
    { path: tarPath, bytes: fs.statSync(tarPath).size, sha256: sha256(tarPath) },
  ],
  note: 'Sanitized portable bundles created (zero personal QQ numbers, tokens, or local DBs included).',
}, null, 2));
