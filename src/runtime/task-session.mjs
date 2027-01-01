import { extractTurnTranscript } from './transcript-reader.mjs';

export const TASK_MODELS = Object.freeze([
  'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-carbon-low', 'gemini-4-carbon-medium',
]);

// One conversation per job. No responder profile, chat cursor, model retries
// or borrowed human conversation. Revoke before archiving even on timeouts.
export async function runTaskSession(client, {
  prompt, model, title, timeoutMs = 90_000, bind, appDataDir,
}) {
  if (!TASK_MODELS.includes(model)) throw new Error('Unsupported task model');
  const start = Date.now();
  const deadline = start + timeoutMs;
  let revoke;
  const out = { model, actualModel: '', ok: false, state: 'CREATE_FAILED', archived: false };
  try {
    const { conversationId } = await client._createConversation({ prompt, model, title, deadline });
    if (!/^[a-z0-9_-]{8,128}$/i.test(conversationId)) return out;
    out.conversationId = conversationId;
    out.state = 'BIND_FAILED';
    revoke = bind?.(conversationId, deadline);
    out.state = 'WAIT_FAILED';
    const wait = await client.waitForIdle(conversationId, {
      timeoutMs: Math.max(1, deadline - Date.now()), turnIndex: 1, appDataDir,
    });
    out.state = wait.state;
    const t = extractTurnTranscript(conversationId, 1, { appDataDir });
    out.transcript = t;
    out.actualModel = t.model;
    if (!wait.completed || wait.state !== 'RUN_STATE_IDLE') return out;
    if (!t.finalText || t.terminalError) out.state = 'NO_FINAL_ANSWER';
    else if (t.models.length !== 1 || t.model !== model) out.state = 'MODEL_MISMATCH';
    else out.ok = true;
    return out;
  } catch {
    return out;
  } finally {
    try { revoke?.(); } catch { out.ok = false; out.state = 'REVOKE_FAILED'; }
    if (out.conversationId) {
      try { out.archived = (await client.archiveConversation(out.conversationId, { force: true })).archived === true; }
      catch {}
    }
    out.elapsedMs = Date.now() - start;
  }
}

export class ModelChecks {
  busy = false;
  last = new Map();

  async check(client, body) {
    const model = body?.model;
    if (!TASK_MODELS.includes(model) || Object.keys(body).length !== 1) {
      return { ok: false, state: 'INVALID_CHECK' };
    }
    if (!client?.lsAddress || !client.csrfToken) return { ok: false, state: 'NO_SIDECAR' };
    const recent = this.last.get(model);
    if (recent && Date.now() - recent.tsMs < 600_000) return { ...recent, cached: true };
    if (this.busy) return { ok: false, state: 'BUSY' };
    this.busy = true;
    try {
      const search = model === TASK_MODELS[0] && client.config.runtime.allowWebSearch === true;
      const prompt = search
        ? '[QQ_TASK_CHECK search]\nUse search_web once for "IANA example domains", then answer with only the example domain ending in .com. No other tools.'
        : '[QQ_TASK_CHECK math]\nCompute 13 times 7. Reply with the digits only. Do not use tools.';
      const r = await runTaskSession(client, { prompt, model, title: 'QQ model check' });
      const tools = r.transcript?.toolCalls || [];
      const searched = tools.some(x => x.name === 'search_web' && x.status === 'DONE');
      const correct = search ? searched && /\bexample\.com\b/i.test(r.transcript?.finalText)
        : !tools.length && r.transcript?.finalText === '91';
      const check = {
        ok: r.ok && correct && r.archived, model, actualModel: r.actualModel,
        state: !r.ok ? r.state : !correct ? 'CHECK_FAILED' : !r.archived ? 'ARCHIVE_FAILED' : 'VERIFIED',
        search, searched, archived: r.archived, elapsedMs: r.elapsedMs, tsMs: Date.now(),
      };
      this.last.set(model, check);
      return check;
    } finally {
      this.busy = false;
    }
  }
}
