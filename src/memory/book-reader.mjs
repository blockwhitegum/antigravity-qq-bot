import { fileURLToPath } from 'node:url';
import { runLocalDecoder } from './collection-python.mjs';

export const MAX_BOOK_BYTES = 64 * 1024 * 1024;
export const BOOK_FORMATS = ['txt', 'md', 'markdown', 'pdf', 'docx', 'epub'];
const MAX_CHARS = 6_000_000;
const CHUNK_SIZE = 800;
const ERRORS = {
  invalid: '无法解析文件，请检查内容和扩展名是否匹配',
  decoder: '本机缺少可用的解析器，可另存为 UTF-8 文本导入',
  locked: '请先在本机解锁文档，再导入可阅读的版本',
  unsafe: '文档引用了不支持的外部资源或路径',
  empty: '没有可检索的正文，请检查文件内容',
  scan: 'PDF 缺少可检索的文字层，扫描件请先做 OCR',
  large: '超过单本上限（64 MB、600 万字、4000 页 PDF 或 2 万个片段），请分册导入',
  format: '请选择 PDF、EPUB、DOCX、TXT 或 Markdown 文件',
};

export class BookError extends Error {}

export function describeBook(name) {
  const file = String(name ?? '').trim().normalize('NFC');
  const match = /^([^/\\\p{C}]{1,200})\.([a-zA-Z]+)$/u.exec(file);
  const format = match?.[2]?.toLowerCase();
  if (!BOOK_FORMATS.includes(format)) throw new BookError(ERRORS.format);
  const title = match[1].replace(/\s+/gu, ' ').trim();
  if (!title || title.length > 120) throw new BookError('书名请用 1 到 120 个字符');
  return { title, format };
}

function decodeText(bytes) {
  const bom = bytes.subarray(0, 2).toString('hex');
  if (!['fffe', 'feff'].includes(bom) && bytes.includes(0)) throw new BookError(ERRORS.invalid);
  const encoding = bom === 'fffe' ? 'utf-16le' : bom === 'feff' ? 'utf-16be' : 'utf-8';
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch {
    try { return new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
    catch { throw new BookError(ERRORS.invalid); }
  }
}

async function decodeArchive(bytes, format) {
  const native = format === 'pdf' && process.platform === 'darwin';
  const options = { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 };
  const script = (file) => fileURLToPath(new URL(file, import.meta.url));
  if (native) {
    try {
      const out = await runLocalDecoder([script('./read-pdf.swift')], bytes, { ...options, swift: true });
      return JSON.parse(out);
    } catch { /* pypdf fallback for machines without a Swift toolchain. */ }
  }
  try {
    const out = await runLocalDecoder([script('./read-book.py'), format], bytes, options);
    return JSON.parse(out);
  } catch { throw new BookError(ERRORS.decoder); }
}

const HEADING = /^(?:#{1,6}\s+\S|第[零〇一二三四五六七八九十百千万两0-9]+[章篇卷节部]|(?:part|chapter)\s+\w+)/i;

function chunksFor(sections, format) {
  let total = 0;
  let paragraph = 0;
  const chunks = [];
  const paged = format === 'pdf';
  for (const [section, raw] of sections) {
    let heading = section.replace(/\s+/g, ' ').trim().slice(0, 80);
    let bucket = '';
    let first;
    let last;
    const flush = () => {
      if (!bucket) return;
      const span = first === last ? first : first + '–' + last;
      const locator = paged ? heading : [heading, '第 ' + span + ' 段'].filter(Boolean).join(' · ');
      chunks.push({ locator, text: bucket });
      bucket = '';
      if (chunks.length > 20_000) throw new BookError(ERRORS.large);
    };
    // Iterate lines without creating millions of empty strings on malformed inputs.
    for (const match of raw.matchAll(/[^\r\n]+/g)) {
      const line = match[0].normalize('NFC').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
      if (!line) continue;
      total += line.length;
      if (total > MAX_CHARS) throw new BookError(ERRORS.large);
      paragraph++;
      if (!section && line.length <= 90 && HEADING.test(line)) {
        flush();
        heading = line.replace(/^#+\s*/, '');
      }
      if (bucket && bucket.length + line.length + 1 > CHUNK_SIZE) flush();
      if (!bucket) first = paragraph;
      last = paragraph;
      if (line.length <= CHUNK_SIZE) {
        bucket += (bucket ? '\n' : '') + line;
        continue;
      }
      // Overlap inside a single long paragraph; never cross a page or heading.
      let offset = 0;
      while (offset + CHUNK_SIZE < line.length) {
        let end = offset + CHUNK_SIZE;
        if (/[\ud800-\udbff]/.test(line[end - 1])) end--;
        bucket = line.slice(offset, end);
        flush();
        offset = end - 64;
        if (/[\udc00-\udfff]/.test(line[offset])) offset++;
      }
      bucket = line.slice(offset);
    }
    flush();
  }
  if (!chunks.length || !chunks.some((c) => /[\p{L}\p{N}]/u.test(c.text))) {
    throw new BookError(format === 'pdf' ? ERRORS.scan : ERRORS.empty);
  }
  return { chunks, chars: total };
}

export async function readBook(bytes, format) {
  if (!bytes.length) throw new BookError(ERRORS.empty);
  if (bytes.length > MAX_BOOK_BYTES) throw new BookError(ERRORS.large);
  const plain = ['txt', 'md', 'markdown'].includes(format);
  if (plain && bytes.length > MAX_CHARS * 4) throw new BookError(ERRORS.large);
  const result = plain ? { sections: [['', decodeText(bytes)]] } : await decodeArchive(bytes, format);
  if (result.error) throw new BookError(ERRORS[result.error] || ERRORS.invalid);
  return { ...chunksFor(result.sections, format), omitted: result.omitted || 0 };
}
