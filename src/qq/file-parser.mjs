// Zero-dependency common document parser for QQ attachments:
// Supports TXT, MD, CSV, JSON, HTML/code, XLSX/XLSM (Python stdlib zipfile+XML),
// PDF (pypdf with macOS native PDFKit fallback), and DOCX/DOC/RTF (textutil/zipfile).

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { truncateText } from './text-utils.mjs';

const MAX_FILE_BYTES = 25 * 1024 * 1024;

export const GEMINI_NATIVE_AUDIO_EXTS = new Set([
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac',
]);

export const ALL_SUPPORTED_AUDIO_EXTS = new Set([
  ...GEMINI_NATIVE_AUDIO_EXTS,
  '.amr', '.silk', '.slk', '.ptt', '.wma', '.caf', '.aiff', '.aif', '.webm', '.m4r',
]);

export function isAudioFileName(fileName = '') {
  const ext = path.extname(String(fileName || '').trim()).toLowerCase();
  return ALL_SUPPORTED_AUDIO_EXTS.has(ext);
}

const PLAIN_TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml',
  '.xml', '.log', '.ini', '.conf', '.cfg', '.env', '.sql', '.sh', '.bash',
  '.zsh', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.swift',
  '.go', '.rs', '.java', '.c', '.cpp', '.h', '.css', '.scss', '.html', '.htm',
]);

export function buildCleanSubprocessEnv(baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (k.startsWith('DYLD_') || k === 'NATIVE_NTQQ_CONFIG') continue;
    clean[k] = v;
  }
  return clean;
}

let cachedPythonBin = null;

function resolvePythonBin() {
  if (cachedPythonBin) return cachedPythonBin;
  const candidates = [
    '/opt/homebrew/bin/python3',
    '/opt/homebrew/bin/python3.12',
    '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
    '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3',
    '/opt/anaconda3/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
    path.join(os.homedir(), '.pyenv', 'shims', 'python3'),
    'python3',
  ];
  const env = buildCleanSubprocessEnv();
  for (const bin of candidates) {
    if (bin !== 'python3' && !fs.existsSync(bin)) continue;
    try {
      execFileSync(bin, ['-c', 'import sys; assert sys.version_info >= (3, 7)'], {
        timeout: 3000,
        stdio: 'ignore',
        env,
      });
      cachedPythonBin = bin;
      return bin;
    } catch {}
  }
  return 'python3';
}

function decodeTextBuffer(buf) {
  let utf8 = buf.toString('utf8');
  // Strip UTF-8 BOM
  if (utf8.charCodeAt(0) === 0xfeff) utf8 = utf8.slice(1);
  // If replacement characters appear, try GB18030 (common for Windows Chinese TXT/CSV)
  const replCount = (utf8.match(/\uFFFD/g) || []).length;
  if (replCount >= 3 || (utf8.length > 0 && replCount / utf8.length > 0.02)) {
    try {
      const dec = new TextDecoder('gb18030', { fatal: false });
      const gb = dec.decode(buf);
      const gbRepl = (gb.match(/\uFFFD/g) || []).length;
      if (gbRepl < replCount) return gb;
    } catch {}
  }
  return utf8;
}

function stripHtmlBasic(html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const XLSX_PY_SCRIPT = `
import sys, zipfile, xml.etree.ElementTree as ET, re, json

path = sys.argv[1]
max_rows = int(sys.argv[2]) if len(sys.argv) > 2 else 150
max_chars = int(sys.argv[3]) if len(sys.argv) > 3 else 12000
query = sys.argv[4].strip() if len(sys.argv) > 4 else ''
terms = [t.lower() for t in re.split(r'[\\s,，、;；/|]+', query) if t.strip()] if query else []

def col_idx(cell_ref):
    m = re.match(r'^([A-Z]+)', cell_ref or '')
    if not m: return 0
    idx = 0
    for ch in m.group(1):
        idx = idx * 26 + (ord(ch) - 64)
    return max(0, idx - 1)

def local(tag):
    return tag.split('}', 1)[-1] if '}' in tag else tag

out_sheets = []
total_chars = 0
total_rows_all = 0
matched_rows_all = 0
any_truncated = False
with zipfile.ZipFile(path, 'r') as z:
    names = set(z.namelist())
    shared = []
    if 'xl/sharedStrings.xml' in names:
        root = ET.fromstring(z.read('xl/sharedStrings.xml'))
        for si in root:
            if local(si.tag) != 'si': continue
            parts = []
            for elem in si.iter():
                if local(elem.tag) == 't' and elem.text:
                    parts.append(elem.text)
            shared.append(''.join(parts))

    rels = {}
    if 'xl/_rels/workbook.xml.rels' in names:
        rroot = ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))
        for rel in rroot:
            rid = rel.attrib.get('Id', '')
            target = rel.attrib.get('Target', '').lstrip('/')
            if target and not target.startswith('xl/'):
                target = 'xl/' + target
            rels[rid] = target

    sheets_meta = []
    if 'xl/workbook.xml' in names:
        wroot = ET.fromstring(z.read('xl/workbook.xml'))
        for elem in wroot.iter():
            if local(elem.tag) == 'sheet':
                sname = elem.attrib.get('name', 'Sheet')
                rid = ''
                for k, v in elem.attrib.items():
                    if k.endswith('}id') or k == 'r:id':
                        rid = v
                        break
                target = rels.get(rid, '')
                if target in names:
                    sheets_meta.append((sname, target))
    if not sheets_meta:
        for n in sorted(names):
            if n.startswith('xl/worksheets/sheet') and n.endswith('.xml'):
                sheets_meta.append((n.split('/')[-1], n))

    for sname, spath in sheets_meta:
        if total_chars >= max_chars:
            any_truncated = True
            break
        sroot = ET.fromstring(z.read(spath))
        rows_out = []
        row_count = 0
        matched_count = 0
        header_line = ''
        for elem in sroot.iter():
            if local(elem.tag) != 'row':
                continue
            row_vals = {}
            max_c = -1
            for c in elem:
                if local(c.tag) != 'c':
                    continue
                ref = c.attrib.get('r', '')
                ci = col_idx(ref) if ref else (max_c + 1)
                ctype = c.attrib.get('t', '')
                val = ''
                if ctype == 'inlineStr':
                    parts = [t.text for t in c.iter() if local(t.tag) == 't' and t.text]
                    val = ''.join(parts)
                else:
                    v_el = None
                    for ch in c:
                        if local(ch.tag) == 'v':
                            v_el = ch
                            break
                    raw = v_el.text if (v_el is not None and v_el.text is not None) else ''
                    if ctype == 's':
                        try:
                            val = shared[int(raw)]
                        except Exception:
                            val = raw
                    elif ctype == 'b':
                        val = 'TRUE' if raw == '1' else 'FALSE'
                    else:
                        val = raw
                val = str(val).replace('\\r', ' ').replace('\\n', ' ').strip()
                if val != '':
                    row_vals[ci] = val
                    if ci > max_c:
                        max_c = ci
            if max_c >= 0:
                row_count += 1
                total_rows_all += 1
                line = ' | '.join(row_vals.get(i, '') for i in range(min(max_c + 1, 30)))
                if row_count == 1:
                    header_line = line
                if terms:
                    low = line.lower()
                    if any(t in low for t in terms):
                        matched_count += 1
                        matched_rows_all += 1
                        if total_chars < max_chars:
                            if not rows_out and header_line and row_count > 1:
                                rows_out.append(header_line)
                                total_chars += len(header_line) + 1
                            rows_out.append(f"[R{row_count}] {line}")
                            total_chars += len(line) + 10
                        else:
                            any_truncated = True
                else:
                    if row_count <= max_rows and total_chars < max_chars:
                        rows_out.append(line)
                        total_chars += len(line) + 1
                    else:
                        any_truncated = True
        if terms:
            header = f"=== Sheet: {sname} (共 {row_count} 行, 关键词匹配 {matched_count} 行) ==="
            body = "\\n".join(rows_out) if rows_out else "(该工作表无匹配行)"
            out_sheets.append(header + "\\n" + body)
        else:
            header = f"=== Sheet: {sname} (共 {row_count} 行, 显示前 {len(rows_out)} 行) ==="
            out_sheets.append(header + "\\n" + "\\n".join(rows_out))

print(json.dumps({
    "ok": True,
    "sheets": len(sheets_meta),
    "totalRows": total_rows_all,
    "matchedRows": matched_rows_all,
    "truncated": any_truncated,
    "text": "\\n\\n".join(out_sheets)
}, ensure_ascii=False))
`;

const PDF_PY_SCRIPT = `
import sys, json
path = sys.argv[1]
max_chars = int(sys.argv[2]) if len(sys.argv) > 2 else 12000
try:
    from pypdf import PdfReader
except Exception as e:
    print(json.dumps({"ok": False, "error": "NO_PYPDF:" + str(e)}))
    sys.exit(0)
reader = PdfReader(path)
parts = []
total = 0
for idx, page in enumerate(reader.pages):
    txt = (page.extract_text() or "").strip()
    if txt:
        chunk = f"--- Page {idx + 1} ---\\n" + txt
        parts.append(chunk)
        total += len(chunk)
        if total >= max_chars:
            break
print(json.dumps({"ok": True, "pages": len(reader.pages), "text": "\\n\\n".join(parts)}, ensure_ascii=False))
`;

const PDF_SWIFT_SCRIPT = `
import Foundation
import PDFKit
let args = CommandLine.arguments
guard args.count >= 2 else { exit(1) }
let url = URL(fileURLWithPath: args[1])
guard let doc = PDFDocument(url: url) else { fputs("OPEN_FAILED\\n", stderr); exit(2) }
var out = ""
for i in 0..<doc.pageCount {
    if let s = doc.page(at: i)?.string, !s.isEmpty {
        out += "--- Page \\(i + 1) ---\\n" + s + "\\n\\n"
        if out.count > 16000 { break }
    }
}
print(out)
`;

const DOCX_PY_SCRIPT = `
import sys, zipfile, xml.etree.ElementTree as ET
path = sys.argv[1]
with zipfile.ZipFile(path, 'r') as z:
    xml_data = z.read('word/document.xml')
root = ET.fromstring(xml_data)
paras = []
for p in root.iter():
    if p.tag.endswith('}p') or p.tag == 'p':
        texts = [t.text for t in p.iter() if (t.tag.endswith('}t') or t.tag == 't') and t.text]
        line = ''.join(texts).strip()
        if line:
            paras.append(line)
print('\\n'.join(paras))
`;

function parseXlsx(filePath, maxChars, query = '') {
  const py = resolvePythonBin();
  const args = ['-c', XLSX_PY_SCRIPT, filePath, '150', String(maxChars + 2000)];
  if (query) args.push(String(query));
  const stdout = execFileSync(py, args, {
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
    env: buildCleanSubprocessEnv(),
  });
  const parsed = JSON.parse(stdout.trim());
  if (!parsed.ok) throw new Error(parsed.error || 'XLSX parse failed');
  return {
    text: parsed.text || '',
    meta: {
      sheets: parsed.sheets || 0,
      totalRows: parsed.totalRows || 0,
      ...(query ? { matchedRows: parsed.matchedRows || 0 } : {}),
    },
    truncatedByParser: Boolean(parsed.truncated),
  };
}

function filterTextByQuery(text, query, { isDelimited = false, maxChars = 12_000 } = {}) {
  const terms = String(query || '')
    .split(/[\s,，、;；/|]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return { text, matched: 0, applied: false };

  const lines = String(text || '').split('\n');
  const hitIndices = new Set();
  let matched = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const low = lines[i].toLowerCase();
    if (terms.some((t) => low.includes(t))) {
      matched += 1;
      hitIndices.add(i);
      if (!isDelimited) {
        if (i > 0) hitIndices.add(i - 1);
        if (i + 1 < lines.length) hitIndices.add(i + 1);
      }
    }
  }
  const out = [`[筛选关键词: ${terms.join(' / ')}] 命中 ${matched} 行（全文共 ${lines.length} 行）`];
  if (isDelimited && lines.length > 0 && !hitIndices.has(0)) {
    out.push(lines[0]);
  }
  const sorted = [...hitIndices].sort((a, b) => a - b);
  let used = out.join('\n').length;
  for (const idx of sorted) {
    const line = `[L${idx + 1}] ${lines[idx]}`;
    if (used + line.length + 1 > maxChars) break;
    out.push(line);
    used += line.length + 1;
  }
  return { text: out.join('\n'), matched, applied: true };
}

function parsePdf(filePath, maxChars) {
  const py = resolvePythonBin();
  const cleanEnv = buildCleanSubprocessEnv();
  try {
    const stdout = execFileSync(py, ['-c', PDF_PY_SCRIPT, filePath, String(maxChars + 2000)], {
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env: cleanEnv,
    });
    const parsed = JSON.parse(stdout.trim());
    if (parsed.ok) {
      return { text: parsed.text || '', meta: { pages: parsed.pages || 0, engine: 'pypdf' } };
    }
  } catch {}

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/swift')) {
    const text = execFileSync('/usr/bin/swift', ['-e', PDF_SWIFT_SCRIPT, filePath], {
      timeout: 25_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env: cleanEnv,
    });
    return { text: text.trim(), meta: { engine: 'pdfkit' } };
  }

  throw new Error('No PDF text extractor available (pypdf / PDFKit)');
}

function parseWordDoc(filePath, ext) {
  const cleanEnv = buildCleanSubprocessEnv();
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/textutil')) {
    try {
      const text = execFileSync('/usr/bin/textutil', ['-convert', 'txt', '-stdout', filePath], {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: cleanEnv,
      });
      if (text && text.trim()) return { text: text.trim(), meta: { engine: 'textutil' } };
    } catch {}
  }
  if (ext === '.docx') {
    const py = resolvePythonBin();
    const text = execFileSync(py, ['-c', DOCX_PY_SCRIPT, filePath], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env: cleanEnv,
    });
    return { text: text.trim(), meta: { engine: 'python-zipxml' } };
  }
  throw new Error(`Unsupported document format: ${ext}`);
}

export function extractFileContent(filePath, { fileName = '', maxChars = 12_000, query = '' } = {}) {
  const resolved = String(filePath || '').trim();
  if (!resolved || !fs.existsSync(resolved)) {
    return { ok: false, error: 'File does not exist on disk' };
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) return { ok: false, error: 'Path is not a file' };
  if (stat.size <= 0) return { ok: false, error: 'File is empty' };
  if (stat.size > MAX_FILE_BYTES) {
    return { ok: false, error: `File too large (${Math.round(stat.size / (1024 * 1024))}MB > 25MB limit)` };
  }

  const displayName = String(fileName || path.basename(resolved)).trim();
  const ext = (path.extname(displayName) || path.extname(resolved)).toLowerCase();
  const cleanQuery = String(query || '').trim();

  try {
    let rawText = '';
    let meta = {};
    let truncatedByParser = false;

    if (PLAIN_TEXT_EXTS.has(ext) || !ext) {
      const buf = fs.readFileSync(resolved);
      rawText = decodeTextBuffer(buf);
      if (ext === '.html' || ext === '.htm') {
        rawText = stripHtmlBasic(rawText);
      }
      meta = { engine: 'text' };
    } else if (ext === '.xlsx' || ext === '.xlsm') {
      const r = parseXlsx(resolved, maxChars, cleanQuery);
      rawText = r.text;
      meta = r.meta;
      truncatedByParser = Boolean(r.truncatedByParser);
    } else if (ext === '.pdf') {
      const r = parsePdf(resolved, cleanQuery ? Math.max(maxChars * 4, 80_000) : maxChars);
      rawText = r.text;
      meta = r.meta;
    } else if (ext === '.docx' || ext === '.doc' || ext === '.rtf' || ext === '.odt') {
      const r = parseWordDoc(resolved, ext);
      rawText = r.text;
      meta = r.meta;
    } else {
      return {
        ok: false,
        error: `暂不支持直接解析 ${ext} 文件（已支持 XLSX/PDF/TXT/MD/CSV/JSON/DOCX/DOC/RTF/HTML 等）`,
      };
    }

    let cleaned = String(rawText || '').replace(/\r\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
    if (!cleaned) {
      return {
        ok: false,
        fileName: displayName,
        ext,
        sizeBytes: stat.size,
        error: ext === '.pdf'
          ? '该 PDF 未提取到可选文字（可能是纯图片扫描件）'
          : '文件内容为空或无可提取文本',
      };
    }

    if (cleanQuery && ext !== '.xlsx' && ext !== '.xlsm') {
      const filtered = filterTextByQuery(cleaned, cleanQuery, {
        isDelimited: ext === '.csv' || ext === '.tsv',
        maxChars,
      });
      if (filtered.applied) {
        cleaned = filtered.text;
        meta = { ...meta, matchedLines: filtered.matched };
      }
    }

    const truncated = truncatedByParser || cleaned.length > maxChars;
    const suffix = cleanQuery
      ? '\n...(已截断)'
      : "\n...(内容较长已截断，可传 query='关键词' 检索全文匹配内容)";
    const content = cleaned.length > maxChars
      ? truncateText(cleaned, maxChars) + suffix
      : (truncatedByParser ? cleaned + suffix : cleaned);

    return {
      ok: true,
      fileName: displayName,
      ext,
      sizeBytes: stat.size,
      totalChars: cleaned.length,
      truncated,
      ...(cleanQuery ? { query: cleanQuery } : {}),
      meta,
      content,
    };
  } catch (err) {
    return {
      ok: false,
      fileName: displayName,
      ext,
      sizeBytes: stat.size,
      error: `文件解析失败 (${displayName}): ${err?.message || err}`,
    };
  }
}

let cachedPysilkPythonBin = undefined;

export function resolvePythonBinWithPysilk() {
  if (cachedPysilkPythonBin !== undefined) return cachedPysilkPythonBin;
  const candidates = [
    resolvePythonBin(),
    '/opt/homebrew/bin/python3.12',
    '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
    '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3',
    '/opt/homebrew/bin/python3',
    '/opt/anaconda3/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
    path.join(os.homedir(), '.pyenv', 'shims', 'python3'),
    'python3',
  ];
  const seen = new Set();
  const env = buildCleanSubprocessEnv();
  for (const bin of candidates) {
    if (!bin || seen.has(bin)) continue;
    seen.add(bin);
    if (bin !== 'python3' && !fs.existsSync(bin)) continue;
    try {
      execFileSync(bin, ['-c', 'import pysilk'], {
        timeout: 3000,
        stdio: 'ignore',
        env,
      });
      cachedPysilkPythonBin = bin;
      return bin;
    } catch {}
  }
  cachedPysilkPythonBin = null;
  return null;
}

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
};

function detectRawAudioFormat(head, filePath = '') {
  if (Buffer.isBuffer(head) && head.length >= 10) {
    const ascii12 = head.subarray(0, Math.min(12, head.length)).toString('latin1');
    if (ascii12.startsWith('\x02#!SILK_V3') || ascii12.startsWith('#!SILK_V3')) {
      return { kind: 'silk', ext: '.silk' };
    }
    if (ascii12.startsWith('#!AMR-WB\n') || ascii12.startsWith('#!AMR\n')) {
      return { kind: 'amr', ext: '.amr' };
    }
    if (ascii12.startsWith('RIFF') && head.subarray(8, 12).toString('latin1') === 'WAVE') {
      return { kind: 'native', ext: '.wav' };
    }
    if (ascii12.startsWith('OggS')) {
      const low = String(filePath || '').toLowerCase();
      return { kind: 'native', ext: low.endsWith('.opus') ? '.opus' : '.ogg' };
    }
    if (ascii12.startsWith('fLaC')) {
      return { kind: 'native', ext: '.flac' };
    }
    if (ascii12.startsWith('ID3') || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) {
      const low = String(filePath || '').toLowerCase();
      return { kind: 'native', ext: low.endsWith('.aac') ? '.aac' : '.mp3' };
    }
    if (head.subarray(4, 8).toString('latin1') === 'ftyp') {
      return { kind: 'native', ext: '.m4a' };
    }
  }
  const ext = path.extname(String(filePath || '').trim()).toLowerCase();
  if (GEMINI_NATIVE_AUDIO_EXTS.has(ext)) {
    return { kind: 'native', ext };
  }
  if (ext === '.silk' || ext === '.slk' || ext === '.ptt') {
    return { kind: 'silk', ext };
  }
  return { kind: 'transcode', ext: ext || '.bin' };
}

function estimateWavDurationSec(wavPath) {
  try {
    const fd = fs.openSync(wavPath, 'r');
    const hdr = Buffer.alloc(64);
    const readBytes = fs.readSync(fd, hdr, 0, 64, 0);
    const totalSize = fs.fstatSync(fd).size;
    fs.closeSync(fd);
    if (readBytes >= 44 && hdr.subarray(0, 4).toString('ascii') === 'RIFF' && hdr.subarray(8, 12).toString('ascii') === 'WAVE') {
      const byteRate = hdr.readUInt32LE(28);
      if (byteRate > 0 && totalSize > 44) {
        return Math.round(((totalSize - 44) / byteRate) * 10) / 10;
      }
    }
  } catch {}
  return 0;
}

const PY_SILK_DECODE_SCRIPT = [
  'import os, sys, pysilk',
  'src = os.environ["QQ_SILK_IN"]',
  'dst = os.environ["QQ_WAV_OUT"]',
  'wav_bytes = pysilk.decode_file(src, to_wav=True, sample_rate=24000)',
  'with open(dst, "wb") as f:',
  '    f.write(wav_bytes)',
].join('\n');

export function sweepStagedAudioDir(stageDir, { maxAgeMs = 45 * 60 * 1000, nowMs = Date.now() } = {}) {
  try {
    if (!stageDir || !fs.existsSync(stageDir)) return;
    for (const entry of fs.readdirSync(stageDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^aud_[0-9a-f]{16,64}\./i.test(entry.name)) continue;
      const full = path.join(stageDir, entry.name);
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs > maxAgeMs) fs.unlinkSync(full);
      } catch {}
    }
  } catch {}
}

/**
 * Converts or stages a QQ voice bubble (Tencent SILK_V3 / AMR) or audio attachment
 * (MP3/WAV/M4A/AAC/OGG/OPUS/FLAC/WMA/CAF/AIFF) into a strictly sandboxed capability path
 * `aud_<32hex>.<ext>` ready for Antigravity's multimodal `read_file` audio hearing.
 */
export function stageAudioForInspection(
  srcPath,
  {
    stageDir,
    tokenHex = '',
    originalName = '',
    maxBytes = MAX_FILE_BYTES,
  } = {}
) {
  if (!srcPath || !fs.existsSync(srcPath)) {
    return { ok: false, error: 'Audio source file not found on disk' };
  }
  const stat = fs.statSync(srcPath);
  if (!stat.isFile() || stat.size <= 0) {
    return { ok: false, error: 'Audio source file is empty' };
  }
  if (stat.size > maxBytes) {
    return { ok: false, error: `Audio file exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit` };
  }
  if (!stageDir) {
    return { ok: false, error: 'stageDir is required' };
  }

  fs.mkdirSync(stageDir, { recursive: true });
  sweepStagedAudioDir(stageDir);

  const hex = /^[0-9a-f]{24,64}$/i.test(String(tokenHex || ''))
    ? String(tokenHex).toLowerCase()
    : crypto.randomBytes(16).toString('hex');

  const head = Buffer.alloc(16);
  const fd = fs.openSync(srcPath, 'r');
  try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }

  const fmt = detectRawAudioFormat(head, originalName || srcPath);
  const cleanEnv = buildCleanSubprocessEnv();

  // 1. Already Gemini-native audio (.mp3, .wav, .m4a, .aac, .ogg, .opus, .flac) -> 0-loss direct copy
  if (fmt.kind === 'native' && GEMINI_NATIVE_AUDIO_EXTS.has(fmt.ext)) {
    const outPath = path.join(stageDir, `aud_${hex}${fmt.ext}`);
    fs.copyFileSync(srcPath, outPath);
    const durationSec = fmt.ext === '.wav' ? estimateWavDurationSec(outPath) : 0;
    return {
      ok: true,
      stagedPath: outPath,
      ext: fmt.ext,
      mimeType: AUDIO_MIME_BY_EXT[fmt.ext] || 'audio/mpeg',
      bytes: stat.size,
      durationSec,
      transcoded: false,
      sourceFormat: fmt.ext.slice(1),
    };
  }

  const outWav = path.join(stageDir, `aud_${hex}.wav`);

  // 2. Tencent QQ Voice Bubble SILK_V3 -> 24kHz 16-bit mono WAV via Python pysilk
  if (fmt.kind === 'silk') {
    const pyBin = resolvePythonBinWithPysilk();
    if (pyBin) {
      try {
        execFileSync(pyBin, ['-c', PY_SILK_DECODE_SCRIPT], {
          timeout: 10_000,
          stdio: 'ignore',
          env: {
            ...cleanEnv,
            QQ_SILK_IN: srcPath,
            QQ_WAV_OUT: outWav,
          },
        });
        if (fs.existsSync(outWav)) {
          const outStat = fs.statSync(outWav);
          if (outStat.size > 44) {
            return {
              ok: true,
              stagedPath: outWav,
              ext: '.wav',
              mimeType: 'audio/wav',
              bytes: outStat.size,
              durationSec: estimateWavDurationSec(outWav),
              transcoded: true,
              sourceFormat: 'silk_v3',
            };
          }
        }
      } catch {}
    }
    try { fs.unlinkSync(outWav); } catch {}
    return {
      ok: false,
      sourceFormat: 'silk_v3',
      error: 'SILK_V3 voice decoder (pysilk-mod) is not available for waveform conversion',
    };
  }

  // 3. AMR-NB / AMR-WB / WMA / CAF / AIFF / WEBM -> 24kHz 16-bit mono WAV via FFmpeg (or macOS afconvert)
  let converted = false;
  try {
    execFileSync(
      'ffmpeg',
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', srcPath, '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', outWav],
      {
        timeout: 15_000,
        stdio: 'ignore',
        env: cleanEnv,
      }
    );
    converted = true;
  } catch {
    try { fs.unlinkSync(outWav); } catch {}
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/afconvert')) {
      try {
        execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@24000', srcPath, outWav], {
          timeout: 12_000,
          stdio: 'ignore',
          env: cleanEnv,
        });
        converted = true;
      } catch {}
    }
  }

  if (converted && fs.existsSync(outWav)) {
    const outStat = fs.statSync(outWav);
    if (outStat.size > 44) {
      return {
        ok: true,
        stagedPath: outWav,
        ext: '.wav',
        mimeType: 'audio/wav',
        bytes: outStat.size,
        durationSec: estimateWavDurationSec(outWav),
        transcoded: true,
        sourceFormat: fmt.ext.replace(/^\./, '') || 'audio',
      };
    }
  }

  try { fs.unlinkSync(outWav); } catch {}
  return {
    ok: false,
    sourceFormat: fmt.ext.replace(/^\./, '') || 'unknown',
    error: `Unable to transcode ${fmt.ext || 'audio'} into WAV for inspection`,
  };
}
