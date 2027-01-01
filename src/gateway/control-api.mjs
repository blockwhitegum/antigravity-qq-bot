import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listPersonaBackups,
  loadPersonaRaw,
  loadPersonaText,
  readPersonaBackup,
  savePersonaWithBackup,
} from '../config.mjs';
import { resolveChatFrame, packChatTurn, sharedGroupsForChat } from '../memory/chat-context.mjs';
import { parsePromptSections } from '../runtime/transcript-reader.mjs';
import { renderManagementWebUi } from './webui.mjs';
import { serveCollections } from './collections-api.mjs';
import { ModelChecks } from '../runtime/task-session.mjs';
import { describePlan } from '../tasks/routing.mjs';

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
  constructor({ config, token, gateway, onShutdown = null }) {
    this.config = config;
    this.token = token;
    this.gateway = gateway;
    this.onShutdown = onShutdown;
    this.server = null;
    this.sseClients = new Set();
    this.recentEvents = [];
    this.modelChecks = new ModelChecks();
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

  _isHeaderAuthorized(req) {
    const headerTok = String(req.headers['x-qq-control-token'] ?? '').trim();
    return Boolean(this.token) && headerTok === this.token;
  }

  _isLoopbackRequest(req) {
    const addr = String(req.socket?.remoteAddress || '');
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === '';
  }

  _defaultChatKey() {
    const cfg = this.gateway?.config || this.config || {};
    const knownFromDb = this.gateway?.memory?.listKnownChats?.() || [];
    if (knownFromDb.length > 0) return knownFromDb[0];
    if (cfg.allow?.groups?.[0]) return `group:${cfg.allow.groups[0]}`;
    const ownerId = String(cfg.ownerQQ || '').trim();
    const denyPrivate = cfg.deny?.private || [];
    const denyUsers = cfg.deny?.users || [];
    if (ownerId && !denyPrivate.includes(ownerId) && !denyUsers.includes(ownerId)) {
      return `private:${ownerId}`;
    }
    if (cfg.allow?.private?.[0]) return `private:${cfg.allow.private[0]}`;
    return 'group:123456789';
  }

  _isPlaceholderChatKey(ck) {
    if (ck !== 'group:123456789') return false;
    const cfg = this.gateway?.config || this.config || {};
    if ((cfg.allow?.groups || []).includes('123456789')) return false;
    const knownFromDb = this.gateway?.memory?.listKnownChats?.() || [];
    return !knownFromDb.includes('group:123456789');
  }

  _resolveEffectiveChatKey(rawChatKey, { nullWhenUnset = false } = {}) {
    const trimmed = String(rawChatKey || '').trim();
    if (!trimmed) return nullWhenUnset ? null : this._defaultChatKey();
    if (this._isPlaceholderChatKey(trimmed)) {
      const def = this._defaultChatKey();
      if (def !== 'group:123456789') return def;
      return nullWhenUnset ? null : trimmed;
    }
    return trimmed;
  }

  async start() {
    const host = this.config.control?.host || '127.0.0.1';
    const port = Number(this.config.control?.port ?? 3190);

    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${host}:${port}`);

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          service: 'antigravity-qq-gateway',
          sidecar: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
          pid: process.pid,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/shutdown') {
        if (!this._isLoopbackRequest(req) || !this._isHeaderAuthorized(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized: loopback POST with x-qq-control-token header required' });
        }
        sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid });
        setTimeout(() => {
          if (typeof this.onShutdown === 'function') {
            Promise.resolve(this.onShutdown()).catch(() => process.exit(0));
          } else {
            this.gateway.stop()
              .then(() => process.exit(0))
              .catch(() => process.exit(0));
          }
        }, 80).unref?.();
        return;
      }

      if (!this._isAuthorized(req, url)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid x-qq-control-token' });
      }

      try {
        if (url.pathname.startsWith('/api/tasks/') || url.pathname === '/api/mcp/app') {
          if (!this._isLoopbackRequest(req) || !this._isHeaderAuthorized(req)) {
            return sendJson(res, 401, { ok: false, error: 'Local control header required.' });
          }
          if (req.method === 'GET' && url.pathname === '/api/tasks/reviews') {
            return sendJson(res, 200, { ok: true, pending: this.gateway.tasks.reviews.list() });
          }
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req, url.pathname === '/api/tasks/reviews' ? 8192 : 512)) || '{}');
            if (url.pathname === '/api/tasks/probe') return sendJson(res, 200, await this.modelChecks.check(this.gateway.runtime, body));
            if (url.pathname === '/api/tasks/reviews') {
              const result = await this.gateway.tasks.reviews.decide(body);
              this.publishEvent('task_review', result.ok ? '已处理本机确认请求' : '确认未完成，请核对请求');
              return sendJson(res, 200, result);
            }
            if (url.pathname === '/api/mcp/app') return sendJson(res, 200, await this.gateway.tasks.appRequest(body));
          }
          return sendJson(res, 404, { ok: false });
        }
        if (url.pathname.startsWith('/api/collections/')) {
          if (!this._isLoopbackRequest(req) || !this._isHeaderAuthorized(req)) {
            return sendJson(res, 401, { ok: false, error: 'Local control header required.' });
          }
          try {
            return await serveCollections({ memory: this.gateway.memory, req, res, url, sendJson, readBody });
          } catch {
            return sendJson(res, 400, { ok: false, error: '本机资料操作失败，请检查文件和可用空间' });
          }
        }
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderManagementWebUi(this._defaultChatKey()));
          return;
        }

        // Live Server-Sent Events feed for WebUI (or JSON snapshot with ?format=json)
        if (req.method === 'GET' && url.pathname === '/api/events') {
          if (url.searchParams.get('format') === 'json') {
            return sendJson(res, 200, { ok: true, events: this.recentEvents.slice(-50) });
          }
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
          const rawCk = url.searchParams.get('chatKey');
          const chatKey = rawCk ? this._resolveEffectiveChatKey(rawCk) : null;
          return sendJson(res, 200, this.gateway.getStatusSnapshot(chatKey));
        }

        if (req.method === 'GET' && url.pathname === '/api/selfcheck') {
          const report = this.gateway.lastSelfCheck
            || await this.gateway.runSelfCheck({ autoHeal: false, trigger: 'poll' });
          return sendJson(res, 200, report);
        }

        if (req.method === 'POST' && url.pathname === '/api/selfcheck') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const report = await this.gateway.runSelfCheck({
            autoHeal: body.autoHeal !== false,
            trigger: 'manual',
          });
          return sendJson(res, 200, report);
        }

        // Proxy Native macOS Headless NTQQ Engine Daemon (auto-starts if unreachable)
        if (url.pathname.startsWith('/api/ntqq/')) {
          const ntqqCfg = this.gateway.config.onebot?.nativeNtqq || {};
          const ntqqBase = `http://${ntqqCfg.controlHost || '127.0.0.1'}:${Number(ntqqCfg.controlPort) || 3191}`;
          const targetUrl = `${ntqqBase}${url.pathname}${url.search}`;
          const bodyStr = req.method === 'POST' ? await readBody(req) : undefined;

          const callDaemon = async () => fetch(targetUrl, {
            method: req.method,
            headers: {
              'x-qq-control-token': this.token,
              ...(bodyStr ? { 'content-type': 'application/json' } : {}),
            },
            body: bodyStr,
            signal: AbortSignal.timeout(30_000),
          });

          let proxyRes;
          try {
            proxyRes = await callDaemon();
          } catch (err) {
            if (process.platform === 'darwin' && err?.cause?.code === 'ECONNREFUSED') {
              const daemonScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'qq', 'native-ntqq', 'daemon.mjs');
              if (fs.existsSync(daemonScript)) {
                const nodeBin = fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath;
                const child = spawn(nodeBin, [daemonScript], {
                  detached: true,
                  stdio: 'ignore',
                  env: { ...process.env, QQ_BOT_CONFIG: this.gateway.config._meta.configPath },
                });
                child.on('error', () => this.gateway.logger('[NTQQ] Daemon spawn failed'));
                child.unref();
                for (let i = 0; i < 12; i += 1) {
                  await new Promise((r) => setTimeout(r, 250));
                  try {
                    proxyRes = await callDaemon();
                    break;
                  } catch {}
                }
              }
            }
          }

          if (!proxyRes) {
            return sendJson(res, 503, { ok: false, error: 'Native NTQQ Daemon 未响应（127.0.0.1:3191）' });
          }

          const ct = proxyRes.headers.get('content-type') || 'application/json; charset=utf-8';
          res.writeHead(proxyRes.status, { 'content-type': ct, 'cache-control': 'no-store' });
          if (ct.includes('text/event-stream') && proxyRes.body) {
            const reader = proxyRes.body.getReader();
            req.on('close', () => { try { reader.cancel(); } catch {} });
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(Buffer.from(value));
            }
            res.end();
            return;
          }
          const respBuf = Buffer.from(await proxyRes.arrayBuffer());
          res.end(respBuf);
          return;
        }

        // Turn traces (Thinking Process + Exact Prompt Context + Tool Calls)
        if (req.method === 'GET' && url.pathname === '/api/traces') {
          const chatKey = this._resolveEffectiveChatKey(url.searchParams.get('chatKey'), { nullWhenUnset: true });
          const kind = url.searchParams.get('kind') || null;
          const limit = Number(url.searchParams.get('limit')) || 40;
          const traces = this.gateway.memory.listTurnTraces({ chatKey, kind, limit });
          return sendJson(res, 200, { ok: true, chatKey, traces });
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
          const chatKey = this._resolveEffectiveChatKey(url.searchParams.get('chatKey'));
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
            affinities: this.gateway.memory.listAffinities(50),
            affinityEvents: this.gateway.memory.listAffinityEvents(null, 20),
            recentMessages: this.gateway.memory.getRecentMessages(chatKey, { limit: 20 }),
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
          const profile = this.gateway.reloadPersonaProfile({ retireActiveEpisodes: true });
          const summary = profile
            ? `人设已更新并热生效（活跃度:${profile.level}${profile.extractedNames?.length ? ' 称呼:' + profile.extractedNames.join('/') : ''}）`
            : '人设已更新并将在下一轮自动热生效';
          this.publishEvent('persona_updated', summary, { personaProfile: profile });
          return sendJson(res, 200, { ok: true, path: this.gateway.config._meta.personaPath, personaProfile: profile });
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
          const rawPatch = JSON.parse((await readBody(req)) || '{}');
          const configPatch = { ...rawPatch };
          delete configPatch.lagrange;
          const updated = this.gateway.applyConfigPatch(configPatch);
          this.publishEvent('config_updated', `配置已更新 (model=${updated.runtime.model})`);
          return sendJson(res, 200, {
            ok: true,
            runtime: updated.runtime,
            allow: updated.allow,
            deny: updated.deny,
          });
        }

        // Dry-run Context Assembly Simulator (0 LLM tokens!)
        if (req.method === 'POST' && url.pathname === '/api/simulator/preview') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const chatKey = this._resolveEffectiveChatKey(body.chatKey);
          const nowMs = Date.now();
          const mockMsg = {
            seq: 999999,
            msgId: `sim_${nowMs}`,
            userId: String(body.userId || '10001'),
            senderName: String(body.senderName || '测试群友'),
            isSelf: false,
            atSelf: body.atSelf === true,
            wakeReason: body.replyToBot === true ? 'reply_to_bot' : undefined,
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
          const { memory, config } = this.gateway;
          const info = resolveChatFrame(memory, config, {
            chatKey,
            botSelfId: this.gateway.selfInfo.userId || 'bot',
            personaText: loadPersonaText(config._meta.personaPath),
          });
          const { text, chars, tokensEst, autoRecalls } = packChatTurn(memory, config, info, {
            recentMessages: recent, triggerSummary: 'Dry-Run Simulator Preview', nowMs,
            incomingSeqs: mockMsg.content ? [mockMsg.seq] : null, preview: true,
          });
          const frame = { text, chars, tokensEst };
          return sendJson(res, 200, {
            ok: true,
            frame,
            task: describePlan(this.gateway.tasks?.plan(chatKey, [mockMsg], [])),
            toolSchemaTokensEst: this.gateway.mcpBundle.schemaTokensEst,
            autoRecalls,
            sections: parsePromptSections(frame.text),
          });
        }

        if (req.method === 'POST' && url.pathname === '/api/memory/recall') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const ck = this._resolveEffectiveChatKey(body.chat_key || body.chatKey);
          const extraScopes = sharedGroupsForChat(this.gateway.memory, this.gateway.config, ck);
          const resData = this.gateway.memory.recall({
            chatKey: ck,
            extraScopes,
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
          if (body.chat_key) body.chat_key = this._resolveEffectiveChatKey(body.chat_key);
          if (body.chatKey) body.chatKey = this._resolveEffectiveChatKey(body.chatKey);
          if (body.action === 'set_core_block' && body.block && !body.block_name) {
            body.block_name = body.block;
          }
          const out = await this.gateway.handleMemoryMutate(body);
          return sendJson(res, 200, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/memory/consolidate') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const targetCk = this._resolveEffectiveChatKey(body.chatKey, { nullWhenUnset: true });
          const out = await this.gateway.triggerConsolidation(targetCk, { force: true });
          return sendJson(res, 200, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/book') {
          const body = JSON.parse((await readBody(req, 8192)) || '{}');
          const out = this.gateway.memory.books?.lookup(String(body.chat_key), body.query, body.limit);
          return sendJson(res, 200, out || { ok: false, error: 'Book library unavailable.' });
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/sticker') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = this.gateway.memory.stickers?.learn(String(body.chat_key), body.term, body.meaning);
          return sendJson(res, 200, out || { ok: false, error: 'Sticker album unavailable.' });
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/send') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMcpSend(body);
          return sendJson(res, out.ok ? 200 : 400, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/image') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMcpImage(body);
          return sendJson(res, out.ok ? 200 : 400, out);
        }

        if (req.method === 'GET' && url.pathname === '/api/cua/status') {
          const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
          const out = await this.gateway.getCuaStatus({ force });
          return sendJson(res, 200, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/cua/keep-awake') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const enabled = Boolean(body.enabled);
          this.gateway.applyConfigPatch({ runtime: { keepDisplayAwake: enabled } });
          this.publishEvent('keep_awake_updated', enabled ? '已开启防息屏保活 (caffeinate)' : '已关闭防息屏保活');
          const status = await this.gateway.getCuaStatus({ force: true });
          return sendJson(res, 200, status);
        }

        if (req.method === 'POST' && url.pathname === '/api/router/global-mute') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const muteMinutes = Number(body.muteMinutes ?? body.minutes ?? 0) || 0;
          const out = this.gateway.router.setGlobalMute({ muteMinutes });
          this.publishEvent(
            'global_mute_updated',
            out.globalMuted ? `已开启全局静音 (${muteMinutes} 分钟)` : '已恢复全局聊天响应'
          );
          return sendJson(res, 200, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/file') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMcpFile(body);
          return sendJson(res, out.ok ? 200 : 400, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/audio') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMcpAudio(body);
          return sendJson(res, out.ok ? 200 : 400, out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/open-file') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMcpOpenFile(body);
          return sendJson(res, out.ok ? 200 : (out.blockedBySecurity ? 403 : 400), out);
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/url') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const out = await this.gateway.handleMcpUrl(body);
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
