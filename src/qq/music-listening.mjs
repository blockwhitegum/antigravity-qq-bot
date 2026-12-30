// Local cues for the listener. These are energy measurements, never a
// substitute for hearing notes, timbre, phrasing or intentional tension.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildCleanSubprocessEnv, isAudioFileName } from './file-parser.mjs';

const run = promisify(execFile);
const MAX_SECONDS = 15 * 60;
const MAX_PCM = MAX_SECONDS * 22050 * 4;
const CLOCK = (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

export function listeningCue(human, runtimeMode) {
  const attachment = human.some((m) => m.media?.some?.((f) =>
    f.type === 'file' && isAudioFileName(f.name || f.file)));
  const question = human.some((m) =>
    /听感|乐评|编曲|混音|听.{0,4}[歌曲]|走音|跑调|音准|和弦|副歌|这首[歌曲]|这段歌|唱得|唱的咋|节奏感|音乐.{0,6}demo\b/i.test(m.content));
  if (!attachment && !question) return '';
  if (runtimeMode !== 'antigravity') return '没有实际音频输入时，只能讨论文字或测量，别假装听过。';
  return '评音乐先听原音，没听到就说。按自己的口味说出具体听感，能不同意，不必硬夸或硬挑错。';
}

export function listeningGuide(durationSec, cues, { voice = false, direct = false } = {}) {
  if (direct) return '此运行方式未向模型传音频。只能解释测量或转写，不要臆测声音、曲风、歌词或演奏。';
  const parts = ['先 read_file(Path=inspectPath) 听原音。不能只凭文件名或转写。勿外发路径。'];
  if (voice) parts.push('一般语音按内容聊天。遇到演唱或演奏，按自己的喜好说具体听感与氛围。听到节奏、音准或和声有冲突时可以直说，分清刻意的张力和失误。');
  else {
    if (durationSec > 300) {
      const end = Math.round(durationSec * 1000);
      parts.push('默认仅前 5 分钟。按需用 read_file 的 AudioOptions 复听指定区间（毫秒），尾段可用 ' +
        JSON.stringify({ StartTime: Math.max(300000, end - 45000), EndTime: end }) +
        '。只评价听到的范围，勿声称听全曲。');
    }
    if (cues?.length) parts.push('复听线索（秒级 RMS 变化，不能证明跑调或失真）' + cues.join('、') + '。');
    parts.push('若要乐评，先独立听，再回应对方的判断。挑一处说音色、和声或节奏怎样托起或打破氛围。说自己的偏好和理由，允许不同意。留意音准、节奏落点和声部打架，区分刻意张力与失误。有把握再给时间点，要改进建议就挑最值得改的一处。别套评语或强凑优缺点。');
  }
  return parts.join('');
}

// Parse chunk offsets instead of assuming that PCM always starts at byte 44.
// Accept only the little-endian, interleaved 16-bit PCM used below.
async function wavLayout(file) {
  const { size } = await file.stat();
  const header = Buffer.alloc(Math.min(size, 64 * 1024));
  await file.read(header, 0, header.length, 0);
  if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') return null;
  let bytesPerSecond = 0;
  for (let off = 12; off + 8 <= header.length;) {
    const tag = header.toString('ascii', off, off + 4);
    const n = header.readUInt32LE(off + 4);
    const start = off + 8;
    if (start + n > size) return null;
    if (tag === 'fmt ' && n >= 16 && start + 16 <= header.length) {
      const fmt = header.readUInt16LE(start);
      const channels = header.readUInt16LE(start + 2);
      const rate = header.readUInt32LE(start + 4);
      const bits = header.readUInt16LE(start + 14);
      // afconvert often emits WAVE_FORMAT_EXTENSIBLE with the PCM subtype.
      const pcm = fmt === 1 || (fmt === 0xfffe && n >= 40 && start + 40 <= header.length &&
        header.readUInt32LE(start + 24) === 1);
      if (!pcm || bits !== 16 || ![1, 2].includes(channels) || rate < 8000 || rate > 192000) return null;
      bytesPerSecond = rate * channels * 2;
    }
    if (tag === 'data' && bytesPerSecond && n > 0) return { start, n, bytesPerSecond };
    off = start + n + (n % 2);
  }
  return null;
}

export async function measureWav(filePath) {
  const file = await fs.open(filePath, 'r');
  try {
    const layout = await wavLayout(file);
    if (!layout) return null;
    const { start, n, bytesPerSecond } = layout;
    const durationSec = Math.round(100 * n / bytesPerSecond) / 100;
    if (durationSec > MAX_SECONDS || n > MAX_PCM || durationSec < 5) return { durationSec };
    const levels = [];
    const buf = Buffer.allocUnsafe(bytesPerSecond);
    for (let i = 0; i < Math.floor(n / bytesPerSecond); i++) {
      const { bytesRead } = await file.read(buf, 0, bytesPerSecond, start + i * bytesPerSecond);
      if (bytesRead !== bytesPerSecond) return { durationSec };
      let squares = 0;
      for (let j = 0; j < bytesRead; j += 2) squares += buf.readInt16LE(j) ** 2;
      const mean = squares / (bytesRead / 2) / (32768 ** 2);
      levels.push(Math.max(-80, 10 * Math.log10(mean)));
    }
    const jumps = [];
    for (let i = 2; i < levels.length - 1; i++) {
      const left = (levels[i - 2] + levels[i - 1]) / 2;
      const right = (levels[i] + levels[i + 1]) / 2;
      if (Math.max(left, right) < -48 || Math.abs(left - right) < 6) continue;
      jumps.push({ second: i, delta: Math.round(right - left) });
    }
    const picks = [];
    for (const jump of jumps.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))) {
      if (picks.every((x) => Math.abs(x.second - jump.second) >= 12)) picks.push(jump);
      if (picks.length >= 3) break;
    }
    const cues = picks.sort((a, b) => a.second - b.second).map((p) =>
      CLOCK(p.second) + (p.delta > 0 ? ' 变强' : ' 变弱'));
    return { durationSec, cues };
  } finally {
    await file.close();
  }
}

let running = 0;
export async function inspectTrack(stagedPath) {
  if (running >= 2) return {};
  running++;
  let dir;
  let durationSec;
  try {
    if (path.extname(stagedPath) === '.wav') {
      const result = await measureWav(stagedPath);
      if (result) return result;
    }
    if (process.platform !== 'darwin') return {};
    const opts = { env: { ...buildCleanSubprocessEnv(), LC_ALL: 'C' }, timeout: 2500, maxBuffer: 64 * 1024 };
    const { stdout } = await run('/usr/bin/afinfo', [stagedPath], opts);
    const seconds = Number(/estimated duration:\s*([\d.]+)/i.exec(stdout)?.[1]);
    if (!Number.isFinite(seconds) || seconds <= 0) return {};
    durationSec = Math.round(seconds * 100) / 100;
    if (seconds > MAX_SECONDS || seconds < 5 || !/Data format:\s*[12] ch,/i.test(stdout)) return { durationSec };
    // Keep the original for Gemini. A disposable PCM file is only for the
    // optional listening cues, outside the permitted read_file name pattern.
    dir = await fs.mkdtemp(path.join(path.dirname(stagedPath), '.meter-'));
    const pcm = path.join(dir, 'levels.wav');
    await run('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@22050', stagedPath, pcm], { ...opts, timeout: 5000 });
    const measured = await measureWav(pcm);
    return { durationSec, cues: measured?.cues };
  } catch {
    return { durationSec };
  } finally {
    running--;
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
