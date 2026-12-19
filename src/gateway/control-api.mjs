import http from 'node:http';
import {
  listPersonaBackups,
  loadPersonaRaw,
  loadPersonaText,
  readPersonaBackup,
  savePersonaWithBackup,
} from '../config.mjs';
import { buildEpisodeFrame } from '../memory/prompt-packer.mjs';
import { parsePromptSections } from '../runtime/transcript-reader.mjs';
import { renderManagementWebUi } from './webui.mjs';

function readBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

export class ControlApiServer {
  constructor({ config, token, gateway }) {
    this.config = config;
    this.token = token;
    this.gateway = gateway;
    this.server = null;
    this.sseClients = new Set();
    this.recentEvents = [];
  }

  publishEvent(type, summary, data = {}) {
    const evt = { type, summary, data, tsMs: Date.now() };
    this.recentEvents.push(evt);
    if (this.recentEvents.length > 60) this.recentEvents.shift();
    const frame = `data: ${JSON.stringify(evt)}\n\n`;
    for (const res of this.sseClients) {
      try { res.write(frame); } catch { this.sseClients.delete(res); }
    }
  }

  _isAuthorized(req, url) {
    const headerTok = String(req.headers['x-qq-control-token'] ?? '').trim();
    const queryTok = String(url.searchParams.get('token') ?? '').trim();
    return Boolean(this.token) && (headerTok === this.token || queryTok === this.token);
  }

  async start() {
    const host = this.config.control?.host || '127.0.0.1';
    const port = Number(this.config.control?.port ?? 3190);
    const defaultGroup = this.config.allow?.groups?.[0] ? `group:${this.config.allow.groups[0]}` : 'group:123456789';

    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${host}:${port}`);

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'antigravity-qq-gateway' });
      }

      if (!this._isAuthorized(req, url)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid x-qq-control-token' });
      }

      try {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderManagementWebUi(defaultGroup));
          return;
        }

        // Live Server-Sent Events feed for WebUI
        if (req.method === 'GET' && url.pathname === '/api/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          this.sseClients.add(res);
          for (const evt of this.recentEvents.slice(-20)) {
            res.write(`data: ${JSON.stringify(evt)}\n\n`);
          }
          req.on('close', () => this.sseClients.delete(res));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/status') {
          const chatKey = url.searchParams.get('chatKey') || null;
          return sendJson(res, 200, this.gateway.getStatusSnapshot(chatKey));
        }

        // Turn traces (Thinking Process + Exact Prompt Context + Tool Calls)
        if (req.method === 'GET' && url.pathname === '/api/traces') {
          const chatKey = url.searchParams.get('chatKey') || null;
          const kind = url.searchParams.get('kind') || null;
          const limit = Number(url.searchParams.get('limit')) || 40;
          const traces = this.gateway.memory.listTurnTraces({ chatKey, kind, limit });
          return sendJson(res, 200, { ok: true, traces });
        }

        if (req.method === 'GET' && url.pathname.startsWith('/api/traces/')) {
          const traceId = decodeURIComponent(url.pathname.slice('/api/traces/'.length));
          const trace = this.gateway.memory.getTurnTrace(traceId);
          return trace
            ? sendJson(res, 200, { ok: true, trace })
            : sendJson(res, 404, { ok: false, error: 'Trace not found' });
        }

        // Full Memory Inspector overview
        if (req.method === 'GET' && url.pathname === '/api/memory/overview') {
          const chatKey = url.searchParams.get('chatKey') || defaultGroup;
          const includeHistorical = url.searchParams.get('includeHistorical') !== '0';
          return sendJson(res, 200, {
            ok: true,
            chatKey,
            coreBlocks: {
              group_core: this.gateway.memory.getCoreBlock(chatKey, 'group_core'),
              working_notes: this.gateway.memory.getCoreBlock(chatKey, 'working_notes'),
            },
            facts: this.gateway.memory.listMemories({ scope: chatKey, includeHistorical, limit: 120 }),
            members: this.gateway.memory.listMemberCards(chatKey, 80),
            slang: this.gateway.memory.listSlang(chatKey, 80),
          });
        }

        // Persona Studio (read, hot-save with automatic version backup, restore backup)
        if (req.method === 'GET' && url.pathname === '/api/persona') {
          return sendJson(res, 200, {
            ok: true,
            path: this.gateway.config._meta.personaPath,
            content: loadPersonaText(this.gateway.config._meta.personaPath),
            rawContent: loadPersonaRaw(this.gateway.config._meta.personaPath),
            backups: listPersonaBackups(this.gateway.config._meta.dataDir),
          });
        }

        if (req.method === 'GET' && url.pathname === '/api/persona/backup') {
          const name = url.searchParams.get('name') || '';
          const content = readPersonaBackup(this.gateway.config._meta.dataDir, name);
          return content != null
            ? sendJson(res, 200, { ok: true, name, content })
            : sendJson(res, 404, { ok: false, error: 'Backup not found' });
        }

        if (req.method === 'POST' && url.pathname === '/api/persona') {
          const body = JSON.parse((await readBody(req)) || '{}');
          savePersonaWithBackup(
            this.gateway.config._meta.personaPath,
            this.gateway.config._meta.dataDir,
            String(body.content ?? '')
          );
          this.publishEvent('persona_updated', '人设已更新并将在下一轮自动热生效');
          return sendJson(res, 200, { ok: true, path: this.gateway.config._meta.personaPath });
        }

        // Live Config Center (sanitized read + atomic hot-reload save)
        if (req.method === 'GET' && url.pathname === '/api/config') {
          const c = structuredClone(this.gateway.config);
          delete c._meta;
          if (c.control) c.control.token = '***';
          if (c.onebot?.reverseWs) c.onebot.reverseWs.accessToken = c.onebot.reverseWs.accessToken ? '***' : '';
          if (c.onebot?.forward) {
            c.onebot.forward.httpToken = c.onebot.forward.httpToken ? '***' : '';
            c.onebot.forward.wsToken = c.onebot.forward.wsToken ? '***' : '';
          }
          return sendJson(res, 200, { ok: true, config: c });
        }

        if (req.method === 'POST' && url.pathname === '/api/config') {
          const patch = JSON.parse((await readBody(req)) || '{}');
          const updated = this.gateway.applyConfigPatch(patch);
          this.publishEvent('config_updated', `配置已更新 (model=${updated.runtime.model})`);
          return sendJson(res, 200, { ok: true, runtime: updated.runtime, allow: updated.allow });
        }

        // Dry-run Context Assembly Simulator (0 LLM tokens!)
        if (req.method === 'POST' && url.pathname === '/api/simulator/preview') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const chatKey = String(body.chatKey || defaultGroup);
          const nowMs = Date.now();
          const mockMsg = {
            seq: 999999,
            msgId: `sim_${nowMs}`,
            userId: String(body.userId || '10001'),
            senderName: String(body.senderName || '测试群友'),
            isSelf: false,
            content: String(body.content || ''),
            tsMs: nowMs,
          };
          if (body.persist && mockMsg.content) {
            const ing = this.gateway.memory.ingestMessage({ ...mockMsg, chatKey });
            mockMsg.seq = ing.seq;
          }
          const recent = this.gateway.memory.getRecentMessages(chatKey, {
            limit: Number(this.gateway.config.memory?.workingWindowMessages) || 14,
          });
          if (!body.persist && mockMsg.content) recent.push(mockMsg);
          const activeSpeakers = [...new Set(recent.filter((m) => !m.isSelf).map((m) => m.userId))];
          const autoRecalls = this.gateway.memory.autoRecallForWindow(chatKey, recent, { nowMs });
          const frame = buildEpisodeFrame({
            chatKey,
            botSelfId: this.gateway.selfInfo.userId || 'bot',
            personaText: loadPersonaText(this.gateway.config._meta.personaPath),
            groupCore: this.gateway.memory.getCoreBlock(chatKey, 'group_core').content,
            workingNotes: this.gateway.memory.getCoreBlock(chatKey, 'working_notes').content,
            speakerCards: this.gateway.memory.getActiveSpeakerCards(chatKey, activeSpeakers),
            autoRecalls,
            slangMatches: this.gateway.memory.matchSlangInText(chatKey, recent.map((m) => m.content).join(' '), 4),
            recentMessages: recent,
            triggerSummary: 'Dry-Run Simulator Preview',
            nowMs,
          });
          return sendJson(res, 200, {
            ok: true,
            frame,
            toolSchemaTokensEst: this.gateway.mcpBundle.schemaTokensEst,
            autoRecalls,
            sections: parsePromptSections(frame.text),
          });
        }

        if (req.method === 'POST' && url.pathname === '/api/memory/recall') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const resData = this.gateway.memory.recall({
            chatKey: body.chat_key || body.chatKey || defaultGroup,
            query: body.query || '',
            userId: body.user_id || body.userId || null,
            kinds: body.kinds || null,
            includeRawMessages: Boolean(body.include_raw_messages ?? body.includeRawMessages),
            includeHistorical: Boolean(body.include_historical ?? body.includeHistorical),
            limit: body.limit || 6,
          });
          return sendJson(res, 200, { ok: true, ...resData });
        }

        if (req.method === 'POST' && url.pathname === '/api/memory/mutate') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMemoryMutate(body);
          return sendJson(res, 200, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/memory/consolidate') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.triggerConsolidation(body.chatKey || null, { force: true });
          return sendJson(res, 200, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/send') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMcpSend(body);
          return sendJson(res, out.ok ? 200 : 400, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/sleep-hint') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = this.gateway.router.setSleepHint(body.chat_key, {
            mode: body.mode,
            muteMinutes: body.mute_minutes,
            watchUserIds: body.watch_user_ids,
          });
          return sendJson(res, 200, out);
        }

        return sendJson(res, 404, { ok: false, error: 'Not found' });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });

    const addr = this.server.address();
    return { host, port: typeof addr === 'object' && addr ? addr.port : port };
  }

  async stop() {
    for (const res of this.sseClients) {
      try { res.end(); } catch {}
    }
    this.sseClients.clear();
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }
}
