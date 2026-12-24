import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHIM_SOURCE = path.join(__dirname, 'qq_magic_shim.c');

export function ensureMagicShimDylib(outDir = __dirname, { sourcePath = DEFAULT_SHIM_SOURCE } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const dylibPath = path.join(outDir, 'libqq_magic.dylib');

  let needsBuild = !fs.existsSync(dylibPath);
  if (!needsBuild && fs.existsSync(sourcePath)) {
    const srcMtime = fs.statSync(sourcePath).mtimeMs;
    const dstMtime = fs.statSync(dylibPath).mtimeMs;
    if (srcMtime > dstMtime) needsBuild = true;
  }

  if (needsBuild) {
    const arch = process.arch === 'x64' ? 'x86_64' : 'arm64';
    execFileSync('/usr/bin/clang', [
      '-dynamiclib',
      '-arch',
      arch,
      '-O2',
      sourcePath,
      '-o',
      dylibPath,
    ], { stdio: 'pipe' });
  }

  return dylibPath;
}

export function detectInstalledMacQQ(qqAppPath = '/Applications/QQ.app') {
  const appDir = path.join(qqAppPath, 'Contents', 'Resources', 'app');
  const wrapperPath = path.join(appDir, 'wrapper.node');
  const majorPath = path.join(appDir, 'major.node');
  const pkgPath = path.join(appDir, 'package.json');
  const sharpLibDir = path.join(appDir, 'sharp-lib');

  if (!fs.existsSync(wrapperPath)) {
    return {
      available: false,
      qqAppPath,
      appDir,
      wrapperPath,
      error: `未找到 ${wrapperPath}，请先安装 macOS 版 QQ.app。`,
    };
  }

  let version = '6.9.71-34958';
  let buildVersion = '34958';
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.version) version = String(pkg.version);
    if (pkg.buildVersion) buildVersion = String(pkg.buildVersion);
    else if (version.includes('-')) buildVersion = version.split('-').pop();
  } catch {}

  let qua = `V1_MAC_NQ_${version.replace(/-/g, '_')}_GW_B`;
  let appid = '537290767';

  if (fs.existsSync(majorPath)) {
    try {
      const buf = fs.readFileSync(majorPath);
      const latin = buf.toString('latin1');
      const quaMatch = /V1_MAC_NQ_[A-Za-z0-9._-]+/.exec(latin);
      if (quaMatch) qua = quaMatch[0];

      // Match null-delimited (or printable string) 9-digit Tencent SubAppIds starting with 537
      const subIds = latin.match(/(?:^|[\x00-\x1f])(537\d{6})(?=[\x00-\x1f]|$)/g) || [];
      if (subIds.length > 0) {
        const numeric = [...new Set(subIds.map((s) => s.replace(/[^\d]/g, '')))]
          .map((s) => Number(s))
          .filter((n) => Number.isFinite(n));
        if (numeric.length > 0) {
          numeric.sort((a, b) => b - a);
          appid = String(numeric[0]);
        }
      }
    } catch {}
  }

  return {
    available: true,
    qqAppPath,
    appDir,
    wrapperPath,
    majorPath,
    sharpLibDir,
    version,
    buildVersion,
    qua,
    appid,
  };
}
