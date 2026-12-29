// Zero-dependency RFC 6455 OneBot v11 Reverse WebSocket Server.
// Ideal for native macOS QQ backends like Lagrange.OneBot (pure .NET arm64/x64,
// zero Docker Desktop, zero QQ.app) as well as NapCat & LLBot.
// Supports BOTH real-time event reception AND bidirectional OneBot v11 Action RPC
// (send_group_msg, get_login_info, etc.) over a single WebSocket connection.

import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { parseOneBotMessage } from './text-utils.mjs';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

export class OneBotReverseWsServer extends EventEmitter {
  constructor({
    host = '127.0.0.1',
    port = 3001,
    path = '/onebot/v11/ws',
    accessToken = '',
  } = {}) {
    super();
    this.host = host;
    const parsedPort = Number(port);
    this.port = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 3001;
    this.wsPath = path || '/onebot/v11/ws';
    this.accessToken = String(accessToken || '');
    this.server = null;
    this.activeSocket = null;
    this.connected = false;
    this.selfId = '';
    this.clientRole = '';
    this.lastHeartbeatMs = 0;
    this.lastEventMs = 0;
    this.pendingRpc = new Map();
    this.boundPort = null;
  }

  _checkAuth(req, url) {
    if (!this.accessToken) return true;
    const authHeader = String(req.headers.authorization ?? '').trim();
    const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() || '';
    const queryTok = String(url.searchParams.get('access_token') ?? '').trim();
    return bearer === this.accessToken || queryTok === this.accessToken;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('OneBot v11 Reverse WebSocket endpoint. Upgrade required.');
    });

    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${this.host}:${this.port}`);
      const reqPath = url.pathname.replace(/\/+$/, '') || '/';
      const expectedPath = this.wsPath.replace(/\/+$/, '') || '/';

      // Accept both configured path and root '/' for maximal Lagrange/NapCat compatibility
      if (reqPath !== expectedPath && reqPath !== '/') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      if (!this._checkAuth(req, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const key = String(req.headers['sec-websocket-key'] ?? '').trim();
      if (!key) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      this._attachClient(socket, req, head);
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });

    const addr = this.server.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
    return { host: this.host, port: this.boundPort, path: this.wsPath };
  }

  _rejectPendingRpc() {
    for (const entry of this.pendingRpc.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('OneBot Reverse WS disconnected before action completed'));
    }
    this.pendingRpc.clear();
  }

  _attachClient(socket, req, head) {
    // Replace any stale socket
    if (this.activeSocket && this.activeSocket !== socket) {
      this._rejectPendingRpc();
      try { this.activeSocket.destroy(); } catch {}
    }

    this.activeSocket = socket;
    this.connected = true;
    this.lastHeartbeatMs = 0;
    this.lastEventMs = Date.now();
    this.selfId = String(req.headers['x-self-id'] ?? this.selfId ?? '');
    this.clientRole = String(req.headers['x-client-role'] ?? 'Universal');
    this.emit('connected', {
      selfId: this.selfId,
      role: this.clientRole,
      url: `ws://${this.host}:${this.boundPort}${this.wsPath}`,
    });

    let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];

    const processFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          const big = buf.readBigUInt64BE(2);
          if (big > 16n * 1024n * 1024n) {
            socket.destroy();
            return;
          }
          payloadLen = Number(big);
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;

        let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            unmasked[i] = payload[i] ^ mask[i & 3];
          }
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }

        buf = buf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x08) {
          // Close frame
          try { socket.write(encodeWsFrame(0x08, Buffer.alloc(0))); } catch {}
          socket.end();
          return;
        }
        if (opcode === 0x09) {
          // Ping -> Pong
          try { socket.write(encodeWsFrame(0x0a, payload)); } catch {}
          continue;
        }
        if (opcode === 0x0a) {
          // Pong
          this.lastHeartbeatMs = Date.now();
          continue;
        }

        if (opcode === 0x00) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            const op = fragOpcode;
            fragOpcode = 0;
            fragChunks = [];
            if (op === 0x01) this._onTextMessage(full.toString('utf8'));
          }
        } else if (opcode === 0x01 || opcode === 0x02) {
          if (fin) {
            if (opcode === 0x01) this._onTextMessage(payload.toString('utf8'));
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
        }
      }
    };

    socket.on('data', (chunk) => {
      if (this.activeSocket !== socket) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      processFrames();
    });

    const onDisconnect = () => {
      if (this.activeSocket === socket) {
        this.activeSocket = null;
        this.connected = false;
        this._rejectPendingRpc();
        this.emit('disconnected', { code: 1006, reason: 'client_closed' });
      }
    };

    socket.on('close', onDisconnect);
    socket.on('error', (err) => {
      this.emit('error_log', `Reverse WS socket error: ${err?.message ?? err}`);
      onDisconnect();
    });

    if (buf.length > 0) processFrames();
  }

  _onTextMessage(rawText) {
    this.lastEventMs = Date.now();
    let packet;
    try {
      packet = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!packet || typeof packet !== 'object') return;

    // 1) Action RPC response correlation
    if (packet.echo && this.pendingRpc.has(String(packet.echo))) {
      const echo = String(packet.echo);
      const entry = this.pendingRpc.get(echo);
      this.pendingRpc.delete(echo);
      clearTimeout(entry.timer);
      if (packet.status === 'ok' && Number(packet.retcode) === 0) {
        entry.resolve(packet.data);
      } else {
        entry.reject(new Error(`OneBot WS action failed: retcode=${packet.retcode} ${packet.wording || packet.message || ''}`));
      }
      return;
    }

    // 2) Standard OneBot v11 events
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

  /**
   * Calls any OneBot v11 action directly over the active Reverse WebSocket connection.
   */
  callAction(action, params = {}, { timeoutMs = 15_000 } = {}) {
    if (!this.connected || !this.activeSocket) {
      return Promise.reject(new Error('No OneBot Reverse WS client is currently connected.'));
    }
    const echo = `rpc_${crypto.randomBytes(8).toString('hex')}`;
    const payload = JSON.stringify({ action, params, echo });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(echo);
        reject(new Error(`OneBot WS action '${action}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(echo, { resolve, reject, timer });
      try {
        this.activeSocket.write(encodeWsFrame(0x01, Buffer.from(payload, 'utf8')));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(echo);
        reject(err);
      }
    });
  }

  async stop() {
    this._rejectPendingRpc();
    if (this.activeSocket) {
      try { this.activeSocket.destroy(); } catch {}
      this.activeSocket = null;
    }
    this.connected = false;
    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise((r) => this.server.close(r));
      this.server = null;
    }
  }
}
