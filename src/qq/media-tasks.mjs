import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { extractFileContent, stageAudioForInspection } from './file-parser.mjs';

// The shared file parser uses synchronous Python, textutil, FFmpeg and
// afconvert calls. Keep that work off the Gateway heartbeat and WS loop.
const pending = [];
const MAX_RUNNING = 2;
const MAX_WAITING = 6;
const timeoutResult = { ok: false, error: '附件处理超时，请稍后重试' };
let running = 0;

function pump() {
  while (pending.length && running < MAX_RUNNING) {
    const job = pending.shift();
    clearTimeout(job.timer);
    const remaining = job.deadline - Date.now();
    if (remaining <= 0) {
      job.resolve(timeoutResult);
      continue;
    }
    let worker;
    const failed = { ok: false, error: '无法处理附件' };
    try {
      worker = new Worker(new URL(import.meta.url), {
        workerData: job.payload, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 },
      });
    } catch {
      job.resolve(failed);
      continue;
    }
    running++;
    const timer = setTimeout(() => {
      job.resolve(timeoutResult);
      // A native subprocess can take longer to exit. Its slot remains
      // occupied until the worker really stops.
      void worker.terminate().catch(() => {});
    }, remaining);
    worker.once('message', (answer) => { clearTimeout(timer); job.resolve(answer); });
    worker.once('error', () => job.resolve(failed));
    worker.once('exit', () => {
      clearTimeout(timer);
      job.resolve(failed);
      running--;
      pump();
    });
  }
}

export function processAttachment(kind, file, options, { timeoutMs = 30_000 } = {}) {
  if (pending.length >= MAX_WAITING) return Promise.resolve({ ok: false, error: '正在处理其他附件，请稍后重试' });
  return new Promise((resolve) => {
    const payload = { type: 'qq-attachment', kind, file, options };
    const job = { payload, resolve, deadline: Date.now() + timeoutMs };
    pending.push(job);
    job.timer = setTimeout(() => {
      const index = pending.indexOf(job);
      if (index >= 0) pending.splice(index, 1);
      resolve(timeoutResult);
    }, timeoutMs);
    pump();
  });
}

if (!isMainThread && workerData?.type === 'qq-attachment') {
  const { file, options, kind } = workerData;
  try {
    const result = kind === 'audio' ? stageAudioForInspection(file, options) : extractFileContent(file, options);
    // Subprocess failure details may contain the host path or the command.
    if (!result.ok && (String(result.error).includes(file) || /Command failed|Traceback|spawnSync/i.test(result.error))) {
      result.error = '文件解码失败，请检查格式后重试';
    }
    parentPort.postMessage(result);
  } catch { parentPort.postMessage({ ok: false, error: '无法读取附件' }); }
}
