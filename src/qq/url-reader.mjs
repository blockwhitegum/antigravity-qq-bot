// SSRF-safe direct URL reader for QQ chat links (HTML articles, plain text,
// Markdown, JSON, and online PDF documents).

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { processAttachment } from './media-tasks.mjs';
import { truncateText } from './text-utils.mjs';

export function isPrivateIp(ip) {
  const addr = String(ip || '').trim().toLowerCase();
  if (!addr) return true;
  if (addr.startsWith('::ffff:')) return isPrivateIp(addr.slice(7));

  if (net.isIPv4(addr)) {
    const parts = addr.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(addr)) {
    if (addr === '::' || addr === '::1') return true;
    if (addr.startsWith('fc') || addr.startsWith('fd')) return true; // ULA fc00::/7
    if (addr.startsWith('fe8') || addr.startsWith('fe9') || addr.startsWith('fea') || addr.startsWith('feb')) return true; // link-local
    return false;
  }

  return true;
}

export async function validatePublicUrl(rawUrl, { lookupImpl = null } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `Unsupported URL protocol: ${u.protocol}` };
  }
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: `Blocked local/private hostname: ${host}` };
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) return { ok: false, error: `Blocked private IP: ${host}` };
    return { ok: true, url: u.toString() };
  }

  try {
    const lookupFn = lookupImpl || ((h) => dns.lookup(h, { all: true }));
    const records = await lookupFn(host);
    const list = Array.isArray(records) ? records : [records];
    if (list.length === 0) return { ok: false, error: `DNS lookup returned no addresses for ${host}` };
    for (const rec of list) {
      const ip = typeof rec === 'string' ? rec : rec?.address;
      if (!ip || isPrivateIp(ip)) {
        return { ok: false, error: `Blocked private/loopback resolved IP for ${host}` };
      }
    }
  } catch (err) {
    return { ok: false, error: `DNS lookup failed for ${host}: ${err?.message || err}` };
  }

  return { ok: true, url: u.toString() };
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

export function extractHtmlReadableText(html) {
  const src = String(html || '');
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  const descMatch = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i.exec(src)
    || /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i.exec(src);
  const description = descMatch ? decodeHtmlEntities(descMatch[1]).replace(/\s+/g, ' ').trim() : '';

  const cleaned = src
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|main|blockquote|pre)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, description, text };
}

export async function fetchReadableUrl(rawUrl, {
  maxChars = 8_000,
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch,
  lookupImpl = null,
} = {}) {
  const check = await validatePublicUrl(rawUrl, { lookupImpl });
  if (!check.ok) return { ok: false, error: check.error };

  try {
    const res = await fetchImpl(check.url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'accept': 'text/html,application/xhtml+xml,text/plain,text/markdown,application/json,application/pdf;q=0.8,*/*;q=0.5',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return { ok: false, url: check.url, status: res.status, error: `HTTP ${res.status} fetching URL` };
    }

    const finalUrl = res.url || check.url;
    if (finalUrl !== check.url) {
      const redirCheck = await validatePublicUrl(finalUrl, { lookupImpl });
      if (!redirCheck.ok) return { ok: false, error: `Redirect blocked: ${redirCheck.error}` };
    }

    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 15 * 1024 * 1024) {
      return { ok: false, url: finalUrl, error: 'Remote content exceeds 15MB limit' };
    }

    if (ct.includes('application/pdf') || /\.pdf(?:$|\?)/i.test(finalUrl)) {
      const tmpPdf = path.join(os.tmpdir(), `qq-url-${crypto.randomBytes(6).toString('hex')}.pdf`);
      try {
        await fs.promises.writeFile(tmpPdf, buf, { mode: 0o600, flag: 'wx' });
        const extracted = await processAttachment('document', tmpPdf, { fileName: 'remote.pdf', maxChars });
        if (!extracted.ok) return { ok: false, url: finalUrl, error: extracted.error };
        return {
          ok: true,
          url: check.url,
          finalUrl,
          contentType: 'application/pdf',
          title: path.basename(new URL(finalUrl).pathname) || 'PDF Document',
          content: extracted.content,
          truncated: extracted.truncated,
        };
      } finally {
        try { fs.unlinkSync(tmpPdf); } catch {}
      }
    }

    const rawStr = buf.toString('utf8');
    if (ct.includes('text/html') || ct.includes('application/xhtml') || /<!doctype html|<html\b/i.test(rawStr.slice(0, 512))) {
      const { title, description, text } = extractHtmlReadableText(rawStr);
      const combined = [
        title ? `标题: ${title}` : '',
        description ? `摘要: ${description}` : '',
        text,
      ].filter(Boolean).join('\n\n');
      const truncated = combined.length > maxChars;
      return {
        ok: true,
        url: check.url,
        finalUrl,
        contentType: 'text/html',
        title,
        content: truncated ? truncateText(combined, maxChars) + '\n...(已截断)' : combined,
        truncated,
      };
    }

    const cleaned = rawStr.replace(/\r\n/g, '\n').trim();
    const truncated = cleaned.length > maxChars;
    return {
      ok: true,
      url: check.url,
      finalUrl,
      contentType: ct || 'text/plain',
      title: '',
      content: truncated ? truncateText(cleaned, maxChars) + '\n...(已截断)' : cleaned,
      truncated,
    };
  } catch (err) {
    return { ok: false, url: check.url, error: `读取链接失败: ${err?.message || err}` };
  }
}
