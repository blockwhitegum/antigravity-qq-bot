// Zero-dependency MCP JSON-RPC 2.0 stdio transport (compatible with MCP 2024-11-05 & 2025-03-26).

export const SUPPORTED_PROTOCOL_VERSION = '2025-03-26';

export class LeanMcpServer {
  constructor({ name, version = '1.0.0', instructions = '' }) {
    this.name = name;
    this.version = version;
    this.instructions = instructions;
    this.tools = new Map();
  }

  registerTool({ name, description, inputSchema, handler }) {
    this.tools.set(name, { name, description, inputSchema, handler });
  }

  listToolsPayload() {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  async callToolDirect(name, args = {}) {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Unknown tool: ${name}` }) }],
      };
    }
    try {
      const result = await tool.handler(args ?? {});
      if (result && typeof result === 'object' && Array.isArray(result._mcpContent)) {
        return {
          isError: Boolean(result.isError),
          content: result._mcpContent,
        };
      }
      const text = typeof result === 'string' ? result : JSON.stringify(result);
      return {
        isError: Boolean(result && typeof result === 'object' && result.ok === false),
        content: [{ type: 'text', text }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message ?? String(err) }) }],
      };
    }
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    // Notifications have no id and require no response
    if (id === undefined || id === null) {
      return null;
    }

    try {
      if (method === 'initialize') {
        const clientProto = typeof params?.protocolVersion === 'string' ? params.protocolVersion : SUPPORTED_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProto || SUPPORTED_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: this.name, version: this.version },
            ...(this.instructions ? { instructions: this.instructions } : {}),
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.listToolsPayload() },
        };
      }

      if (method === 'tools/call') {
        const toolName = String(params?.name ?? '');
        const toolArgs = params?.arguments ?? {};
        const toolRes = await this.callToolDirect(toolName, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: toolRes,
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message ?? String(err) },
      };
    }
  }

  startStdio({ input = process.stdin, output = process.stdout } = {}) {
    let buffer = '';

    const writeResponse = (resp) => {
      if (!resp) return;
      output.write(JSON.stringify(resp) + '\n');
    };

    const processLine = async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const resp = await this.handleMessage(msg);
      writeResponse(resp);
    };

    input.setEncoding('utf8');
    input.on('data', (chunk) => {
      buffer += chunk;
      while (true) {
        // Support optional Content-Length framing as well as standard NDJSON
        if (buffer.startsWith('Content-Length:')) {
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd < 0) break;
          const m = /Content-Length:\s*(\d+)/i.exec(buffer.slice(0, headerEnd));
          if (!m) {
            buffer = buffer.slice(headerEnd + 4);
            continue;
          }
          const byteLen = Number(m[1]);
          const bodyStart = headerEnd + 4;
          const restBuf = Buffer.from(buffer.slice(bodyStart), 'utf8');
          if (restBuf.length < byteLen) break;
          const bodyStr = restBuf.subarray(0, byteLen).toString('utf8');
          buffer = restBuf.subarray(byteLen).toString('utf8');
          void processLine(bodyStr);
          continue;
        }

        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        void processLine(line);
      }
    });
  }
}
