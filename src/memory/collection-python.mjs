import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Optional local decoders only. Don't pass bot credentials or inject paths
// from the current directory into Python's module search path.
export function collectionPython() {
  const candidates = [
    '/opt/homebrew/bin/python3.12', '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3', '/usr/bin/python3',
  ];
  return candidates.find((f) => fs.existsSync(f)) || 'python3';
}

export function runLocalDecoder(args, input, { timeout = 4000, maxBuffer = 512 * 1024, swift = false } = {}) {
  const env = { HOME: os.homedir(), PATH: process.env.PATH };
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const proc = execFile(swift ? '/usr/bin/swift' : collectionPython(), swift ? args : ['-E', '-B', ...args], {
      env, cwd: path.parse(os.homedir()).root, timeout, maxBuffer, encoding: 'buffer',
      killSignal: 'SIGKILL', windowsHide: true,
    }, (err, out) => err ? reject(Error('Local decoder unavailable')) : resolve(out));
    proc.stdin.on('error', () => {});
    proc.stdin.end(input);
  });
}

// Bound both the number of decoded GIF frames and output pixels. A small
// contact sheet lets the model see the motion even in still-image mode.
const SHEET = String.raw`
import io, sys
from PIL import Image
Image.MAX_IMAGE_PIXELS = 1024 * 1024
im = Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=["GIF"])
frames = []
for i in range(96):
    try:
        im.seek(i)
    except EOFError:
        break
    if im.width > 1024 or im.height > 1024:
        raise ValueError()
    frame = im.convert("RGBA")
    frame.thumbnail((240,240))
    frames.append(frame)
n = min(len(frames),4)
sheet = Image.new("RGB", (240*n,240), "white")
for j in range(n):
    fr = frames[round(j*(len(frames)-1)/max(n-1,1))]
    sheet.paste(fr, (j*240+(240-fr.width)//2,(240-fr.height)//2), fr)
sheet.save(sys.stdout.buffer, format="JPEG", quality=86)
`;

export async function stickerSheet(bytes) {
  const out = await runLocalDecoder(['-c', SHEET], bytes);
  if (out[0] !== 255 || out[1] !== 216) throw Error('No preview');
  return { mimeType: 'image/jpeg', base64: out.toString('base64'), bytes: out.length };
}
