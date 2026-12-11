// Streamable-HTTP mount for the MCP server (stateless mode).
//
// Each POST /mcp request gets a fresh McpServer + transport — all real state
// lives in the app's database, so no session bookkeeping is needed, and
// progress notifications still stream on the POST response's SSE leg.
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isLoopbackAddress } from '../localAccess.js';
import { buildMcpServer } from './index.js';

export function mountMcp(app, { baseUrl, getSettings, notifyMutation }) {
  const handler = async (req, res) => {
    try {
      const settings = await getSettings().catch(() => null);
      const mcpSettings = settings?.mcp || {};

      if (mcpSettings.enabled === false) {
        return res.status(404).json({ error: 'MCP server is disabled in Settings' });
      }

      // Callers on this machine only, with no token that opens it to others
      // (docs/adr/0001-local-install-is-loopback-only.md). The backend already
      // listens on loopback alone; this keeps /mcp shut if that ever changes.
      // A remote client tunnels to localhost instead.
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        return res.status(403).json({
          jsonrpc: '2.0',
          error: { code: -32002, message: 'Forbidden: the MCP endpoint only accepts clients on this machine' },
          id: null
        });
      }

      if (req.method !== 'POST') {
        // Stateless mode: no server-initiated GET stream, no DELETE sessions.
        res.setHeader('Allow', 'POST');
        return res.status(405).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed (stateless MCP endpoint — use POST)' },
          id: null
        });
      }

      // ?tools=graph,workflows (or ?tools=-mesh) lets a client load only the
      // groups it needs, so it does not pay ~23k tokens of schema per request
      // for a catalog it will not use. Falls back to settings.mcp.tools, then
      // the MCP_TOOLS env var, then every group.
      const groups = req.query?.tools ?? mcpSettings.tools ?? undefined;
      const agentRunId = typeof req.headers['x-genstudio-agent-run'] === 'string' ? req.headers['x-genstudio-agent-run'] : undefined;
      const server = buildMcpServer({ baseUrl, notifyMutation, groups, agentRunId });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close();
        server.close();
      });

      await server.connect(transport);
      // The app's global express.json() already parsed the body — pass it in.
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP request failed:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        });
      }
    }
  };

  app.post('/mcp', handler);
  app.get('/mcp', handler);
  app.delete('/mcp', handler);
}
