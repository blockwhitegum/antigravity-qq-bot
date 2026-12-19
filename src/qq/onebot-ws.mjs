import { EventEmitter } from 'node:events';
import { parseOneBotMessage } from './text-utils.mjs';

export function buildWsUrlWithToken(baseUrl, accessToken) {
  const url = new URL(baseUrl);
  if (accessToken) url.searchParams.set('access_token', String(accessToken));
  return url.toString();
}

/**
 * Zero-dependency OneBot v11 WebSocket client using Node's native WebSocket.
 * Supports automatic exponential-backoff reconnect, heartbeat tracking, and
 * clean normalized message/poke events.
 */
export class OneBotWebSocketClient extends EventEmitter {
  constructor({
    wsUrl = 'ws://127.0.0.1:3001',
    accessToken = '',
    WebSocketImpl = globalThis.WebSocket,
    minReconnectMs = 1500,
    maxReconnectMs = 30_000,
  } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.accessToken = accessToken;
    this.WebSocketImpl = WebSocketImpl;
    this.minReconnectMs = minReconnectMs;
    this.maxReconnectMs = maxReconnectMs;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.selfId = '';
    this.lastHeartbeatMs = 0;
    this.lastEventMs = 0;
  }

  updateEndpoint({ wsUrl, accessToken } = {}) {
    if (wsUrl) this.wsUrl = wsUrl;
    if (accessToken !== undefined) this.accessToken = String(accessToken || '');
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(1000, 'shutdown'); } catch {}
      this.ws = null;
    }
    this.connected = false;
  }

  _connect() {
    if (this.stopped) return;
    const url = buildWsUrlWithToken(this.wsUrl, this.accessToken);
    let ws;
    try {
      ws = new this.WebSocketImpl(url);
    } catch (err) {
      this.emit('error_log', `WS construct failed: ${err?.message ?? err}`);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.emit('connected', { url: this.wsUrl });
    });

    ws.addEventListener('message', (evt) => {
      this.lastEventMs = Date.now();
      let packet;
      try {
        packet = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
      } catch {
        return;
      }
      this._handlePacket(packet);
    });

    ws.addEventListener('close', (evt) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.ws = null;
      if (wasConnected) {
        this.emit('disconnected', { code: evt.code, reason: evt.reason });
      }
      if (!this.stopped) this._scheduleReconnect();
    });

    ws.addEventListener('error', (evt) => {
      this.emit('error_log', `WS error: ${evt?.message ?? 'connection error'}`);
    });
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(this.maxReconnectMs, Math.round(this.minReconnectMs * Math.pow(1.6, this.reconnectAttempts)));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  _handlePacket(packet) {
    if (!packet || typeof packet !== 'object') return;
    if (packet.self_id) this.selfId = String(packet.self_id);

    const postType = packet.post_type;
    if (postType === 'meta_event') {
      if (packet.meta_event_type === 'heartbeat') {
        this.lastHeartbeatMs = Date.now();
        this.emit('heartbeat', packet);
      }
      return;
    }

    if (postType === 'message' || postType === 'message_sent') {
      const msgType = packet.message_type;
      const chatKey = msgType === 'group'
        ? `group:${packet.group_id}`
        : (msgType === 'private' ? `private:${packet.user_id}` : null);
      if (!chatKey) return;

      const parsed = parseOneBotMessage(packet, this.selfId);
      const sender = packet.sender ?? {};
      const senderName = String(sender.card || sender.nickname || packet.user_id || '');
      const userId = String(packet.user_id ?? '');
      const isSelf = postType === 'message_sent' || (Boolean(this.selfId) && userId === this.selfId);

      this.emit('message', {
        chatKey,
        messageType: msgType,
        msgId: packet.message_id != null ? String(packet.message_id) : null,
        userId,
        senderName,
        isSelf,
        content: parsed.content,
        atUserIds: parsed.atUserIds,
        atSelf: parsed.atSelf,
        replyToMsgId: parsed.replyToMsgId,
        media: parsed.media,
        forwardIds: parsed.forwardIds,
        tsMs: packet.time ? Number(packet.time) * 1000 : Date.now(),
        raw: packet,
      });
      return;
    }

    if (postType === 'notice' && packet.notice_type === 'notify' && packet.sub_type === 'poke') {
      const chatKey = packet.group_id ? `group:${packet.group_id}` : `private:${packet.user_id}`;
      this.emit('poke', {
        chatKey,
        userId: String(packet.user_id ?? ''),
        targetId: String(packet.target_id ?? ''),
        targetIsSelf: Boolean(this.selfId) && String(packet.target_id ?? '') === this.selfId,
        tsMs: packet.time ? Number(packet.time) * 1000 : Date.now(),
      });
    }
  }
}
