/**
 * The agent bridge's HTTP endpoint (DESIGN §6, "Agent bridge"; RTM F-48h): MCP's Streamable
 * HTTP transport at `http://127.0.0.1:<port>/mcp`, for programs on THIS computer only.
 *
 * What stands between a request and the user's terminals, in order:
 *   1. It listens on 127.0.0.1 and nothing else, so no other machine can reach it.
 *   2. The Host header must name 127.0.0.1 or localhost at this port. A web page that points
 *      a hostname of its own at 127.0.0.1 (DNS rebinding) sends its own name and is refused.
 *   3. Any request carrying an Origin header is refused: browsers send one, MCP clients on
 *      this computer do not, so no web page can talk to it even from this machine.
 *   4. A bearer token, compared in constant time. It is made by main, given out only by the
 *      Copy buttons, and changed by "New token".
 *   5. A session id issued at `initialize`, and the user's yes, asked once per session, before
 *      any tool reads anything (mcp.ts).
 * Bodies are capped, and nothing a request says is logged.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { clientName, handle, initializeResult, parseMessage, type BridgeSession, type McpContext } from './mcp.js';

/** Far more than any MCP request this server understands. */
export const MAX_BODY_BYTES = 64 * 1024;
/** Sessions alive at once. An agent that keeps initializing is not given an endless supply. */
export const MAX_SESSIONS = 16;

export interface BridgeServer {
  port: number;
  /** Ends every session; the next request from any agent starts again with `initialize`. */
  forgetSessions(): void;
  /** Sessions the user allowed. */
  allowedCount(): number;
  close(): Promise<void>;
}

export interface BridgeServerOptions {
  port: number;
  token: () => string;
  context: McpContext;
}

/** Constant-time: how many characters of a guess were right must not show in the timing. */
export function tokenMatches(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return false;
  }
  const given = Buffer.from(header.slice('Bearer '.length));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function hostAllowed(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${String(port)}` || host === `localhost:${String(port)}`;
}

function send(response: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  response.writeHead(status, {
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(text);
}

const plainError = (message: string): Record<string, unknown> => ({ jsonrpc: '2.0', id: null, error: { code: -32600, message } });

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        request.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!over) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    request.on('error', () => resolve(null));
  });
}

export function startBridgeServer(options: BridgeServerOptions): Promise<BridgeServer> {
  const sessions = new Map<string, BridgeSession>();
  let server: Server | null = null;
  let port = options.port;

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!hostAllowed(request.headers.host, port)) {
      send(response, 403, plainError('Wrong host.'));
      return;
    }
    if (request.headers.origin !== undefined) {
      send(response, 403, plainError('Web pages may not use the belayterm agent bridge.'));
      return;
    }
    const path = (request.url ?? '').split('?')[0];
    if (path !== '/mcp') {
      send(response, 404, plainError('Not found. The MCP endpoint is /mcp.'));
      return;
    }
    if (!tokenMatches(request.headers.authorization, options.token())) {
      send(response, 401, plainError('Missing or wrong token. Copy the command again from belayterm Settings.'), { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    const sessionHeader = request.headers['mcp-session-id'];
    const sessionId = typeof sessionHeader === 'string' ? sessionHeader : null;
    if (request.method === 'DELETE') {
      if (sessionId !== null) {
        sessions.delete(sessionId);
      }
      send(response, 204);
      return;
    }
    if (request.method !== 'POST') {
      // No server-to-client stream: every answer is in the reply to its request.
      send(response, 405, plainError('Only POST and DELETE.'), { Allow: 'POST, DELETE' });
      return;
    }
    if (!(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      send(response, 415, plainError('Send application/json.'));
      return;
    }
    const raw = await readBody(request);
    if (raw === null) {
      send(response, 413, plainError('Too large.'));
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      send(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Not JSON.' } });
      return;
    }
    if (Array.isArray(message)) {
      send(response, 400, plainError('One message per request.'));
      return;
    }
    const parsed = parseMessage(message);
    if (parsed.ok && parsed.method === 'initialize' && parsed.id !== null) {
      if (sessions.size >= MAX_SESSIONS) {
        send(response, 503, plainError('Too many agents at once. Restart one, or press New token in belayterm.'));
        return;
      }
      const session: BridgeSession = { id: randomBytes(16).toString('hex'), client: clientName(parsed.params), allowed: null };
      sessions.set(session.id, session);
      const reply = initializeResult(parsed.id, parsed.params, options.context.version);
      send(response, 200, reply.kind === 'response' ? reply.body : undefined, { 'Mcp-Session-Id': session.id });
      return;
    }
    const session = sessionId === null ? undefined : sessions.get(sessionId);
    if (session === undefined) {
      // The spec's answer to an unknown or ended session: start again with initialize.
      send(response, sessionId === null ? 400 : 404, plainError(sessionId === null ? 'Initialize first.' : 'Session ended. Initialize again.'));
      return;
    }
    const reply = await handle(session, message, options.context);
    if (reply.kind === 'accepted') {
      send(response, 202);
    } else {
      send(response, 200, reply.body);
    }
  }

  return new Promise((resolve, reject) => {
    const created = createServer((request, response) => {
      serve(request, response).catch(() => {
        if (!response.headersSent) {
          send(response, 500, plainError('belayterm could not answer.'));
        } else {
          response.end();
        }
      });
    });
    created.headersTimeout = 10_000;
    created.requestTimeout = 60_000;
    created.maxHeadersCount = 50;
    created.once('error', reject);
    // 127.0.0.1, never 0.0.0.0 or ::: reachable from this computer only.
    created.listen(options.port, '127.0.0.1', () => {
      created.off('error', reject);
      server = created;
      const address = created.address();
      port = typeof address === 'object' && address !== null ? address.port : options.port;
      resolve({
        port,
        forgetSessions: () => sessions.clear(),
        allowedCount: () => [...sessions.values()].filter((session) => session.allowed === true).length,
        close: () =>
          new Promise<void>((done) => {
            sessions.clear();
            server?.closeAllConnections();
            server?.close(() => done());
          }),
      });
    });
  });
}
